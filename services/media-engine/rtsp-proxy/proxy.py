"""Universal RTSP/RTSPS Upstream Authentication & Rewriting Proxy (Spec §6.3)."""

import base64
import hashlib
import ipaddress
import json
import os
import re
import socket
import ssl
import struct
import sys
import threading
import time
from urllib.parse import quote, unquote, urlsplit

try:
    from cryptography.exceptions import InvalidTag
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
except ImportError:
    InvalidTag = ValueError  # type: ignore[assignment,misc]
    AESGCM = None  # type: ignore[assignment]

try:
    import redis as redis_py
except ImportError:  # pragma: no cover
    redis_py = None  # type: ignore[assignment]

LISTEN_HOST = os.getenv("RTSP_PROXY_LISTEN_HOST", "0.0.0.0")
LISTEN_PORT = int(os.getenv("RTSP_PROXY_PORT", "8555"))
REDIS_HOST = os.getenv("REDIS_HOST", "redis")
REDIS_PORT = int(os.getenv("REDIS_PORT", "6379"))
REDIS_PASSWORD = os.getenv("REDIS_PASSWORD", "")
CREDENTIAL_KEY_RAW = os.getenv("CREDENTIAL_KEY", "")
REDIS_ENC_PREFIX = "enc:v1:"
MAX_RTSP_HEADER_BYTES = 16384
MAX_RTSP_BODY_BYTES = 524288
CONNECT_TIMEOUT_SEC = float(os.getenv("RTSP_PROXY_CONNECT_TIMEOUT_SEC", "5.0"))
IDLE_TIMEOUT_SEC = float(os.getenv("RTSP_PROXY_IDLE_TIMEOUT_SEC", "300"))
MAX_CONNECTIONS = int(os.getenv("RTSP_PROXY_MAX_CONNECTIONS", "50"))

INTERNAL_SERVICE_HOSTS = frozenset(
    {
        "localhost",
        "mysql",
        "vms-mysql",
        "redis",
        "vms-redis",
        "mediamtx",
        "vms-mediamtx",
        "api-server",
        "vms-api-server",
        "rtsp-proxy",
        "vms-rtsp-proxy",
        "recorder",
        "vms-recorder",
        "transcode-worker",
        "vms-transcode-worker",
        "ai-vision-worker",
        "vms-ai-vision-worker",
        "web-dashboard",
        "vms-web-dashboard",
        "metadata",
        "metadata.google.internal",
        "host.docker.internal",
    }
)
_IPV4_THIS_NETWORK = ipaddress.IPv4Network("0.0.0.0/8")
_BLOCKED_EXACT_IPS = frozenset(
    {
        ipaddress.ip_address("100.100.100.200"),
        ipaddress.ip_address("fd00:ec2::254"),
    }
)


def is_blocked_ip_address(raw_ip: str) -> bool:
    """Return True if raw_ip belongs to loopback, link-local, unspecified, multicast, or cloud metadata ranges."""
    cleaned = (raw_ip or "").strip().lower().strip("[]")
    if not cleaned:
        return True
    cleaned = cleaned.split("%", 1)[0]
    try:
        ip = ipaddress.ip_address(cleaned)
    except ValueError:
        return True
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast:
        return True
    if isinstance(ip, ipaddress.IPv4Address) and ip in _IPV4_THIS_NETWORK:
        return True
    return ip in _BLOCKED_EXACT_IPS


def is_blocked_hostname(raw_host: str) -> bool:
    """Return True if raw_host is an internal service name, obfuscated IPv4 form, or blocked IP literal."""
    host = (raw_host or "").strip().lower().strip("[]").rstrip(".")
    if not host:
        return True
    if host in INTERNAL_SERVICE_HOSTS or host.endswith((".internal", ".localhost")):
        return True
    try:
        ipaddress.ip_address(host.split("%", 1)[0])
        return is_blocked_ip_address(host)
    except ValueError:
        pass
    if re.fullmatch(r"(?:0x[0-9a-f]+|\d+)", host):
        return True
    return bool(re.fullmatch(r"(?:\d+|0x[0-9a-f]+)(?:\.(?:\d+|0x[0-9a-f]+)){1,3}", host))


def resolve_and_validate_host(host: str, port: int) -> list[tuple[socket.AddressFamily, socket.SocketKind, int, str, tuple]]:
    """Resolve host via getaddrinfo and ensure every returned IP passes the outbound network guard."""
    clean_host = (host or "").strip().strip("[]")
    if is_blocked_hostname(clean_host):
        raise ValueError(f"Blocked outbound host: {clean_host or '<empty>'}")
    records = socket.getaddrinfo(clean_host, port, type=socket.SOCK_STREAM)
    if not records:
        raise ValueError(f"Unable to resolve host: {clean_host}")
    for entry in records:
        ip_str = str(entry[4][0])
        if is_blocked_ip_address(ip_str):
            raise ValueError(f"Outbound target resolves to blocked address: {ip_str}")
    return records


def validate_content_base(content_base: str) -> str:
    """Validate an upstream Content-Base / Content-Location URI against the outbound host/IP policy."""
    parsed = parse_rtsp_target_url(content_base)
    if not parsed:
        raise ValueError(f"Invalid or unsupported Content-Base URI: {mask_sensitive(content_base)}")
    resolve_and_validate_host(str(parsed["host"]), int(parsed["port"]))  # type: ignore[arg-type]
    return content_base.strip()


def mask_sensitive(text: str) -> str:
    """Mask credentials in RTSP/RTSPS URLs and Authorization headers safely (handles @, #, ?)."""
    if not text:
        return ""

    def _mask_url(match: re.Match[str]) -> str:
        scheme = match.group(1)
        rest = match.group(2)
        slash_idx = rest.find("/")
        authority = rest if slash_idx == -1 else rest[:slash_idx]
        suffix = "" if slash_idx == -1 else rest[slash_idx:]
        at_idx = authority.rfind("@")
        if at_idx == -1:
            return f"{scheme}{rest}"
        return f"{scheme}***:***@{authority[at_idx + 1:]}{suffix}"

    masked = re.sub(r"(rtsps?://)([^\s\r\n]+)", _mask_url, text, flags=re.IGNORECASE)
    masked = re.sub(
        r"(Authorization:\s*(?:Basic|Digest)\s+)[^\r\n]+",
        r"\1***",
        masked,
        flags=re.IGNORECASE,
    )
    return masked


def parse_rtsp_target_url(raw_url: str) -> dict[str, object] | None:
    """
    Safely parse an rtsp:// or rtsps:// URL even when password contains '@', '#', or '?'.
    Returns dict with scheme, host, port, path, query, username, password.
    """
    if not raw_url:
        return None
    m = re.match(r"^(rtsps?)://(.*)$", raw_url.strip(), flags=re.IGNORECASE)
    if not m:
        return None
    scheme = m.group(1).lower()
    remainder = m.group(2)
    slash_idx = remainder.find("/")
    authority = remainder if slash_idx == -1 else remainder[:slash_idx]
    path_and_query = "" if slash_idx == -1 else remainder[slash_idx:]

    username = ""
    password = ""
    has_user = False
    hostport = authority
    at_idx = authority.rfind("@")
    if at_idx != -1:
        has_user = True
        userinfo = authority[:at_idx]
        hostport = authority[at_idx + 1 :]
        colon_idx = userinfo.find(":")
        if colon_idx == -1:
            username = unquote(userinfo)
        else:
            username = unquote(userinfo[:colon_idx])
            password = unquote(userinfo[colon_idx + 1 :])

    # Normalize via safe authority so urlsplit parses IPv6/port/path/query accurately
    safe_user = f"{quote(username, safe='')}:{quote(password, safe='')}@" if has_user else ""
    parsed = urlsplit(f"{scheme}://{safe_user}{hostport}{path_and_query}")
    host = parsed.hostname
    if not host:
        return None
    default_port = 322 if scheme == "rtsps" else 554
    try:
        port = parsed.port or default_port
    except ValueError:
        return None

    return {
        "scheme": scheme,
        "host": host,
        "port": port,
        "path": (parsed.path or "").rstrip("/"),
        "query": parsed.query or "",
        "username": username,
        "password": password,
        "has_user": has_user,
    }


def derive_credential_key(raw_key: str | None = None) -> bytes | None:
    key_b64 = raw_key if raw_key is not None else (os.getenv("CREDENTIAL_KEY") or CREDENTIAL_KEY_RAW)
    if not key_b64:
        return None
    try:
        key_bytes = base64.b64decode(key_b64)
        if len(key_bytes) != 32 or all(b == 0 for b in key_bytes):
            print("[RTSP-Proxy] Invalid CREDENTIAL_KEY length or all-zero key", file=sys.stderr, flush=True)
            return None
        return key_bytes
    except (ValueError, TypeError) as exc:
        print(f"[RTSP-Proxy] Failed to decode CREDENTIAL_KEY: {exc}", file=sys.stderr, flush=True)
        return None


def decrypt_redis_rtsp_url(stored_value: str, raw_key: str | None = None) -> str | None:
    """
    Decrypts an AES-256-GCM envelope ('enc:v1:<base64([12B IV][16B Tag][Ciphertext])>')
    stored in Redis back into a plaintext RTSP/RTSPS URL in memory.
    """
    if not stored_value:
        return None
    if stored_value.startswith(REDIS_ENC_PREFIX):
        if AESGCM is None:
            print("[RTSP-Proxy] cryptography package is required to decrypt RTSP URLs", file=sys.stderr, flush=True)
            return None
        key = derive_credential_key(raw_key)
        if not key:
            print("[RTSP-Proxy] CREDENTIAL_KEY is missing; cannot decrypt camera RTSP URL", file=sys.stderr, flush=True)
            return None
        try:
            raw = base64.b64decode(stored_value[len(REDIS_ENC_PREFIX) :])
            if len(raw) < 28:
                print("[RTSP-Proxy] Encrypted RTSP payload truncated (< 28 bytes)", file=sys.stderr, flush=True)
                return None
            iv = raw[:12]
            tag = raw[12:28]
            ciphertext = raw[28:]
            plaintext = AESGCM(key).decrypt(iv, ciphertext + tag, None)
            return plaintext.decode("utf-8")
        except (InvalidTag, ValueError, TypeError, UnicodeDecodeError) as exc:
            print(f"[RTSP-Proxy] AES-GCM decryption failed for RTSP URL: {exc}", file=sys.stderr, flush=True)
            return None

    if os.getenv("NODE_ENV", "production") != "production" and re.match(r"^rtsps?://", stored_value, re.IGNORECASE):
        print("[RTSP-Proxy] WARNING: Using unencrypted RTSP URL from Redis in non-production mode", file=sys.stderr, flush=True)
        return stored_value

    print("[RTSP-Proxy] Refusing unencrypted or unrecognized RTSP payload in Redis", file=sys.stderr, flush=True)
    return None


URL_CACHE: dict[str, tuple[str, float]] = {}
URL_CACHE_LOCK = threading.Lock()
CACHE_TTL = 15.0
DEFAULT_CAMERA_URL = os.getenv("RTSP_DEFAULT_CAMERA_URL", "")

_redis_client = None
_redis_lock = threading.Lock()


def evict_url_cache(cam_id: str | None = None) -> None:
    with URL_CACHE_LOCK:
        if cam_id is None:
            URL_CACHE.clear()
        else:
            URL_CACHE.pop(str(cam_id), None)


def get_redis_client():
    """Lazily create a shared redis-py client."""
    global _redis_client
    if redis_py is None:
        return None
    with _redis_lock:
        if _redis_client is None:
            _redis_client = redis_py.Redis(
                host=REDIS_HOST,
                port=REDIS_PORT,
                password=REDIS_PASSWORD or None,
                socket_connect_timeout=2.0,
                socket_timeout=2.0,
                decode_responses=True,
                health_check_interval=30,
            )
        return _redis_client


def _listen_camera_changes() -> None:
    """Subscribe to Redis 'camera:changed' so URL cache evicts immediately on camera edits/deletes."""
    if redis_py is None:
        return
    while True:
        pubsub = None
        try:
            sub_client = redis_py.Redis(
                host=REDIS_HOST,
                port=REDIS_PORT,
                password=REDIS_PASSWORD or None,
                socket_connect_timeout=2.0,
                decode_responses=True,
            )
            pubsub = sub_client.pubsub(ignore_subscribe_messages=True)
            pubsub.subscribe("camera:changed", "system:config_changed")
            for msg in pubsub.listen():
                if not msg or msg.get("type") != "message":
                    continue
                try:
                    channel = msg.get("channel")
                    payload = json.loads(msg.get("data") or "{}")
                    if channel == "camera:changed":
                        cid = payload.get("camera_id")
                        if cid is not None:
                            evict_url_cache(str(cid))
                    elif channel == "system:config_changed":
                        net_cfg = payload.get("network") or (payload.get("config") or {}).get("network")
                        if isinstance(net_cfg, dict):
                            global CONNECT_TIMEOUT_SEC, IDLE_TIMEOUT_SEC
                            conn_ms = net_cfg.get("rtspConnectTimeoutMs")
                            if isinstance(conn_ms, (int, float)) and 1000 <= conn_ms <= 30000:
                                CONNECT_TIMEOUT_SEC = float(conn_ms) / 1000.0
                            read_ms = net_cfg.get("rtspReadTimeoutMs")
                            if isinstance(read_ms, (int, float)) and 2000 <= read_ms <= 60000:
                                IDLE_TIMEOUT_SEC = max(5.0, float(read_ms) / 1000.0)
                except (json.JSONDecodeError, TypeError, AttributeError):
                    continue
        except OSError:
            time.sleep(2.0)
        except (redis_py.RedisError, ValueError, TypeError) as exc:
            print(f"[RTSP-Proxy] Pubsub listener reconnecting: {exc}", file=sys.stderr, flush=True)
            time.sleep(2.0)
        finally:
            if pubsub is not None:
                try:
                    pubsub.close()
                except OSError:
                    pass


def query_redis_rtsp_url(cam_id: str) -> str | None:
    now = time.time()
    with URL_CACHE_LOCK:
        cached = URL_CACHE.get(cam_id)
        if cached and now < cached[1]:
            return cached[0]
        if len(URL_CACHE) > 256:
            for k, (_, exp) in list(URL_CACHE.items()):
                if now >= exp:
                    URL_CACHE.pop(k, None)

    url = None
    client = get_redis_client()
    if client is not None:
        try:
            raw_val = client.get(f"cam:{cam_id}:rtsp_url")
            if raw_val:
                url = decrypt_redis_rtsp_url(raw_val)
        except (redis_py.RedisError, OSError, ValueError, TypeError) as exc:
            print(f"[RTSP-Proxy] redis-py lookup error for cam {cam_id}: {exc}", file=sys.stderr, flush=True)

    if url:
        with URL_CACHE_LOCK:
            URL_CACHE[cam_id] = (url, now + CACHE_TTL)
    return url


def resolve_target(request_text: str) -> tuple[str | None, str | None, str]:
    """
    Parses request line (e.g. DESCRIBE rtsp://.../cam1... RTSP/1.0).
    Returns (cam_id, target_url, subpath).
    """
    m = re.search(r"^[A-Z_]+\s+([^\s]+)\s+RTSP/1\.[0-9]", request_text, flags=re.MULTILINE)
    if not m:
        return None, None, ""

    url_str = m.group(1)
    p = urlsplit(url_str)
    req_path = p.path or ""

    cam_match = re.search(r"/cam(\d+)", req_path)
    if cam_match:
        cam_id = cam_match.group(1)
        subpath = req_path[cam_match.end() :]
        target_url = query_redis_rtsp_url(cam_id)
        if not target_url and cam_id == "1" and DEFAULT_CAMERA_URL:
            target_url = DEFAULT_CAMERA_URL
        return cam_id, target_url, subpath

    return None, None, req_path


def parse_content_length(header_bytes: bytes) -> int:
    m = re.search(rb"Content-Length:\s*(\d+)", header_bytes, flags=re.IGNORECASE)
    if not m:
        return 0
    try:
        return max(0, int(m.group(1)))
    except ValueError:
        return 0


def format_host_port(host: str, port: int) -> str:
    if ":" in host and not host.startswith("["):
        return f"[{host}]:{port}"
    return f"{host}:{port}"


def extract_content_base(rtsp_response: bytes) -> str | None:
    """Extract Content-Base or Content-Location from a DESCRIBE 200 OK response."""
    header_end = rtsp_response.find(b"\r\n\r\n")
    headers = rtsp_response[: header_end if header_end != -1 else len(rtsp_response)]
    for line in headers.split(b"\r\n"):
        lower = line.lower()
        if lower.startswith((b"content-base:", b"content-location:")):
            val = line.split(b":", 1)[1].decode("latin-1", errors="ignore").strip()
            if val:
                return val
    return None


def rewrite_rtsp_request_uri(
    method: str,
    client_uri: str,
    target_scheme: str,
    target_host: str,
    target_port: int,
    target_path: str,
    target_query: str = "",
    content_base: str | None = None,
) -> str:
    """
    Rewrites a proxy client RTSP URI into the upstream camera URI while preserving
    query parameters (Dahua/Hikvision/Uniview) and resolving SETUP track subpaths
    against Content-Base when present (CRIT-06).
    """
    if client_uri == "*":
        return "*"

    p = urlsplit(client_uri)
    req_path = p.path or ""
    client_query = p.query or ""

    sub = ""
    cm = re.search(r"/cam\d+", req_path)
    if cm:
        sub = req_path[cm.end() :]
    elif target_path and req_path.startswith(target_path):
        sub = req_path[len(target_path) :]

    host_port = format_host_port(target_host, target_port)
    merged_query = client_query or target_query

    if content_base:
        content_base = validate_content_base(content_base)

    if not sub or sub == "/":
        if content_base and method.upper() in ("PLAY", "PAUSE", "TEARDOWN", "GET_PARAMETER", "SET_PARAMETER"):
            return content_base
        base_uri = f"{target_scheme}://{host_port}{target_path or '/'}"
        return f"{base_uri}?{merged_query}" if merged_query else base_uri

    track_rel = sub.lstrip("/")
    if content_base:
        cb_parts = urlsplit(content_base)
        cb_scheme = cb_parts.scheme or target_scheme
        cb_netloc = cb_parts.netloc or host_port
        cb_path = (cb_parts.path or "").rstrip("/")
        cb_query = client_query or (cb_parts.query or "").rstrip("/") or target_query
        joined_path = f"{cb_path}/{track_rel}" if cb_path else f"/{track_rel}"
        return f"{cb_scheme}://{cb_netloc}{joined_path}" + (f"?{cb_query}" if cb_query else "")

    joined_path = f"{target_path.rstrip('/')}/{track_rel}" if target_path else f"/{track_rel}"
    return f"{target_scheme}://{host_port}{joined_path}" + (f"?{merged_query}" if merged_query else "")


def rewrite_client_rtsp_message(
    msg_bytes: bytes,
    target_host: str,
    target_port: int,
    target_path: str,
    auth_header: bytes | None,
    target_scheme: str = "rtsp",
    target_query: str = "",
    content_base: str | None = None,
) -> bytes:
    header_end = msg_bytes.find(b"\r\n\r\n")
    if header_end == -1:
        return msg_bytes
    headers_part = msg_bytes[: header_end + 4]
    body_part = msg_bytes[header_end + 4 :]

    def rewrite_req(match: re.Match[bytes]) -> bytes:
        method = match.group(1).decode("latin-1")
        full_url = match.group(2).decode("utf-8", errors="ignore")
        proto = match.group(3).decode("latin-1")
        new_url = rewrite_rtsp_request_uri(
            method=method,
            client_uri=full_url,
            target_scheme=target_scheme,
            target_host=target_host,
            target_port=target_port,
            target_path=target_path,
            target_query=target_query,
            content_base=content_base,
        )
        return f"{method} {new_url} {proto}".encode("latin-1")

    new_headers = re.sub(
        rb"^([A-Z_]+)\s+([^\s]+)\s+(RTSP/1\.[0-9])",
        rewrite_req,
        headers_part,
        count=1,
        flags=re.MULTILINE,
    )
    if auth_header and not new_headers.startswith(b"OPTIONS") and b"Authorization:" not in new_headers:
        lines = new_headers.split(b"\r\n", 1)
        if len(lines) == 2:
            new_headers = lines[0] + b"\r\n" + auth_header + lines[1]

    return new_headers + body_part


def _is_tcp_interleaved_transport_spec(spec: str) -> bool:
    parts = [p.strip().lower() for p in spec.split(";") if p.strip()]
    if not parts:
        return False
    proto = parts[0]
    params = parts[1:]
    if "/udp" in proto:
        return False
    if any(p.startswith(("client_port=", "server_port=", "port=")) for p in params):
        return False
    has_interleaved = any(
        re.fullmatch(r"interleaved=\d+(?:-\d+)?", p) or p == "interleaved" for p in params
    )
    if proto.endswith("/tcp"):
        return True
    return proto in ("rtp/avp", "rtp/savp") and has_interleaved


def validate_setup_transport(msg_bytes: bytes) -> bytes | None:
    """
    Reject non-interleaved UDP SETUP requests with deterministic 461 Unsupported Transport
    because this proxy only relays TCP-interleaved RTP frames (Q-06).
    """
    header_end = msg_bytes.find(b"\r\n\r\n")
    headers_bytes = msg_bytes[:header_end] if header_end != -1 else msg_bytes
    lines = headers_bytes.split(b"\r\n")
    if not lines:
        return None
    req_parts = lines[0].decode("latin-1", errors="ignore").strip().split()
    if not req_parts or req_parts[0].upper() != "SETUP":
        return None

    cseq = "1"
    specs: list[str] = []
    for line_bytes in lines[1:]:
        line = line_bytes.decode("latin-1", errors="ignore")
        lower = line.lower()
        if lower.startswith("cseq:"):
            cseq_val = line.split(":", 1)[1].strip()
            if cseq_val.isdigit():
                cseq = cseq_val
        elif lower.startswith("transport:"):
            raw_val = line.split(":", 1)[1].strip()
            for item in raw_val.split(","):
                item_clean = item.strip()
                if item_clean:
                    specs.append(item_clean)

    if specs and all(_is_tcp_interleaved_transport_spec(spec) for spec in specs):
        return None

    return (
        f"RTSP/1.0 461 Unsupported Transport\r\nCSeq: {cseq}\r\nContent-Length: 0\r\n\r\n"
    ).encode("latin-1")


def rewrite_server_rtsp_message(msg_bytes: bytes) -> bytes:
    header_end = msg_bytes.find(b"\r\n\r\n")
    if header_end == -1:
        return msg_bytes
    headers_part = msg_bytes[:header_end]
    body_part = msg_bytes[header_end + 4 :]

    # 1. Strip Digest header ONLY IF Basic is also offered
    if b"WWW-Authenticate: Digest" in headers_part and b"WWW-Authenticate: Basic" in headers_part:
        lines = headers_part.split(b"\r\n")
        filtered = [line for line in lines if not line.startswith(b"WWW-Authenticate: Digest")]
        headers_part = b"\r\n".join(filtered)

    # 2. Strip upstream Content-Base / Content-Location so downstream MediaMTX keeps sending /camN/trackID=...
    header_lines = headers_part.split(b"\r\n")
    header_lines = [
        line
        for line in header_lines
        if not line.lower().startswith((b"content-base:", b"content-location:"))
    ]
    headers_part = b"\r\n".join(header_lines)

    # 3. Fix empty AAC config in SDP body (fixes V380 Pro and macro-video cameras)
    if b"m=audio" in body_part and b"config=" in body_part:
        new_body = re.sub(rb"config=([;\r\n])", rb"config=1588\1", body_part)
        if new_body != body_part:
            body_part = new_body
            if re.search(rb"Content-Length:\s*\d+", headers_part, flags=re.IGNORECASE):
                headers_part = re.sub(
                    rb"Content-Length:\s*\d+",
                    f"Content-Length: {len(body_part)}".encode(),
                    headers_part,
                    count=1,
                    flags=re.IGNORECASE,
                )

    return headers_part + b"\r\n\r\n" + body_part


def drain_framed_stream(buf: bytearray, on_rtsp_msg, on_rtp_frame) -> bytearray:
    """
    Processes complete interleaved RTP/RTCP frames ($ + 1B chan + 2B len + payload)
    and complete RTSP text messages (headers + \\r\\n\\r\\n + Content-Length body) from buf.
    """
    while buf:
        if buf[0] == 0x24:  # '$' interleaved RTP/RTCP frame
            if len(buf) < 4:
                break
            _, _, payload_len = struct.unpack("!BBH", bytes(buf[:4]))
            total_frame_len = 4 + payload_len
            if len(buf) < total_frame_len:
                break
            frame = bytes(buf[:total_frame_len])
            del buf[:total_frame_len]
            on_rtp_frame(frame)
        else:
            header_end = buf.find(b"\r\n\r\n")
            if header_end == -1:
                if len(buf) > MAX_RTSP_HEADER_BYTES:
                    buf.clear()
                    raise ValueError(
                        f"RTSP header exceeded maximum {MAX_RTSP_HEADER_BYTES} bytes"
                    )
                break
            if header_end + 4 > MAX_RTSP_HEADER_BYTES:
                buf.clear()
                raise ValueError(
                    f"RTSP header exceeded maximum {MAX_RTSP_HEADER_BYTES} bytes"
                )
            headers_bytes = bytes(buf[: header_end + 4])
            body_len = parse_content_length(headers_bytes)
            if body_len > MAX_RTSP_BODY_BYTES:
                buf.clear()
                raise ValueError(
                    f"RTSP Content-Length {body_len} exceeded maximum {MAX_RTSP_BODY_BYTES} bytes"
                )
            total_msg_len = header_end + 4 + body_len
            if len(buf) < total_msg_len:
                break
            msg = bytes(buf[:total_msg_len])
            del buf[:total_msg_len]
            on_rtsp_msg(msg)
    return buf


def parse_digest_challenge(header_value: str) -> dict[str, str]:
    """Parse `realm="..." nonce="..." qop="auth" ...` into a dict."""
    params: dict[str, str] = {}
    for match in re.finditer(r'([A-Za-z0-9_-]+)=(?:"([^"]*)"|([^,]+))', header_value):
        params[match.group(1).lower()] = (
            match.group(2) if match.group(2) is not None else match.group(3).strip()
        )
    return params


def extract_digest_challenge(rtsp_message: bytes) -> dict[str, str] | None:
    """Return the Digest challenge from a 401 RTSP response, or None."""
    header_end = rtsp_message.find(b"\r\n\r\n")
    headers = rtsp_message[: header_end if header_end != -1 else len(rtsp_message)]
    for line in headers.split(b"\r\n"):
        if line.lower().startswith(b"www-authenticate:"):
            value = line.split(b":", 1)[1].decode("latin-1", errors="ignore").strip()
            if value.lower().startswith("digest "):
                return parse_digest_challenge(value[7:])
    return None


def _digest_hash(algorithm: str, text: str) -> str:
    if (algorithm or "MD5").upper().startswith("SHA-256"):
        return hashlib.sha256(text.encode("utf-8")).hexdigest()
    return hashlib.md5(text.encode("utf-8")).hexdigest()


def build_digest_authorization(
    method: str,
    uri: str,
    username: str,
    password: str,
    challenge: dict[str, str],
    nc: int,
    cnonce: str | None = None,
) -> str:
    """Build an RFC 2617/7616 Digest Authorization header value."""
    safe_user = username.replace('"', "").replace("\r", "").replace("\n", "")
    realm = challenge.get("realm", "")
    nonce = challenge.get("nonce", "")
    qop_raw = challenge.get("qop", "")
    qop_tokens = [tok.strip().lower() for tok in qop_raw.split(",") if tok.strip()]
    opaque = challenge.get("opaque")
    algorithm = challenge.get("algorithm", "MD5")
    cnonce = cnonce or os.urandom(8).hex()

    ha1 = _digest_hash(algorithm, f"{safe_user}:{realm}:{password}")
    ha2 = _digest_hash(algorithm, f"{method}:{uri}")

    if "auth" in qop_tokens:
        nc_str = f"{nc:08x}"
        response = _digest_hash(algorithm, f"{ha1}:{nonce}:{nc_str}:{cnonce}:auth:{ha2}")
        parts = [
            f'username="{safe_user}"',
            f'realm="{realm}"',
            f'nonce="{nonce}"',
            f'uri="{uri}"',
            f'response="{response}"',
            "qop=auth",
            f"nc={nc_str}",
            f'cnonce="{cnonce}"',
        ]
    else:
        response = _digest_hash(algorithm, f"{ha1}:{nonce}:{ha2}")
        parts = [
            f'username="{safe_user}"',
            f'realm="{realm}"',
            f'nonce="{nonce}"',
            f'uri="{uri}"',
            f'response="{response}"',
        ]
    if opaque:
        parts.append(f'opaque="{opaque}"')
    return "Digest " + ", ".join(parts)


def inject_authorization(msg_bytes: bytes, value: str) -> bytes:
    """Insert/replace the Authorization header, preserving the message body."""
    header_end = msg_bytes.find(b"\r\n\r\n")
    if header_end == -1:
        return msg_bytes
    clean_val = value.replace("\r", "").replace("\n", "")
    headers = msg_bytes[:header_end].split(b"\r\n")
    headers = [line for line in headers if not line.lower().startswith(b"authorization:")]
    if headers:
        headers.insert(1, f"Authorization: {clean_val}".encode("latin-1", errors="ignore"))
    return b"\r\n".join(headers) + b"\r\n\r\n" + msg_bytes[header_end + 4 :]


def connect_upstream_socket(
    scheme: str,
    host: str,
    port: int,
    timeout: float = 5.0,
    tls_verify: bool | None = None,
) -> socket.socket:
    """Connect TCP or TLS (rtsps://) socket directly to a validated resolved IP (Q-12 / MED-03)."""
    clean_host = (host or "").strip().strip("[]")
    addrinfo = resolve_and_validate_host(clean_host, port)
    last_err: OSError | None = None
    raw_sock: socket.socket | None = None
    for family, socktype, proto, _, sockaddr in addrinfo:
        sock: socket.socket | None = None
        try:
            sock = socket.socket(family, socktype or socket.SOCK_STREAM, proto)
            sock.settimeout(timeout)
            sock.connect(sockaddr)
            raw_sock = sock
            break
        except OSError as exc:
            last_err = exc
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
    if raw_sock is None:
        assert last_err is not None
        raise last_err

    if scheme.lower() == "rtsps":
        verify = (
            tls_verify
            if tls_verify is not None
            else os.getenv("RTSP_TLS_INSECURE", "false").lower() != "true"
        )
        ctx = ssl.create_default_context()
        if not verify:
            ctx.check_hostname = False
            ctx.verify_mode = ssl.CERT_NONE
        try:
            return ctx.wrap_socket(raw_sock, server_hostname=clean_host)
        except Exception:
            try:
                raw_sock.close()
            except OSError:
                pass
            raise
    return raw_sock


def handle_client(client: socket.socket, addr, release_slot=None) -> None:
    cam_socket: socket.socket | None = None
    target_scheme = "rtsp"
    target_host: str | None = None
    target_port = 554
    target_path = ""
    target_query = ""
    content_base: str | None = None
    cam_id: str | None = None
    camera_user = ""
    camera_pass = ""
    has_credentials = False
    basic_header: bytes | None = None
    digest_state: dict[str, object] = {"challenge": None, "nc": 0, "retries": 0}
    auth_lock = threading.Lock()
    cam_send_lock = threading.Lock()
    client_send_lock = threading.Lock()
    last_request: bytes | None = None

    def send_to_upstream(data: bytes) -> None:
        sock = cam_socket
        if sock is None:
            return
        with cam_send_lock:
            sock.sendall(data)

    def send_to_client(data: bytes) -> None:
        with client_send_lock:
            client.sendall(data)

    def prepare_upstream_request(msg_bytes: bytes) -> bytes:
        nonlocal last_request
        if not target_host:
            return msg_bytes
        rewritten = rewrite_client_rtsp_message(
            msg_bytes,
            target_host,
            target_port,
            target_path,
            None,
            target_scheme=target_scheme,
            target_query=target_query,
            content_base=content_base,
        )
        first = rewritten.split(b"\r\n", 1)[0].decode("latin-1", errors="ignore")
        parts = first.split(" ")
        method = parts[0] if len(parts) >= 1 else ""
        uri = parts[1] if len(parts) >= 2 else ""

        auth_value = None
        with auth_lock:
            challenge = digest_state["challenge"]
            if isinstance(challenge, dict) and has_credentials:
                next_nc = int(digest_state["nc"]) + 1  # type: ignore[arg-type]
                digest_state["nc"] = next_nc
                auth_value = build_digest_authorization(
                    method,
                    uri,
                    camera_user,
                    camera_pass,
                    challenge,
                    next_nc,
                )
            elif basic_header is not None:
                auth_value = basic_header.decode("latin-1").strip()
                if auth_value.lower().startswith("authorization:"):
                    auth_value = auth_value.split(":", 1)[1].strip()
            last_request = msg_bytes

        if auth_value:
            rewritten = inject_authorization(rewritten, auth_value)
        return rewritten

    def forward_client_rtsp(msg_bytes: bytes) -> None:
        rejection = validate_setup_transport(msg_bytes)
        if rejection is not None:
            send_to_client(rejection)
            return
        send_to_upstream(prepare_upstream_request(msg_bytes))

    def handle_server_message(msg_bytes: bytes) -> None:
        nonlocal content_base
        if cam_socket is None:
            return
        if b" 401 " in msg_bytes[:32] and has_credentials:
            challenge = extract_digest_challenge(msg_bytes)
            if challenge is not None:
                with auth_lock:
                    digest_state["challenge"] = challenge
                    retries = int(digest_state["retries"])  # type: ignore[arg-type]
                    request = last_request
                if request is not None and retries < 2:
                    with auth_lock:
                        digest_state["retries"] = retries + 1
                    try:
                        send_to_upstream(prepare_upstream_request(request))
                    except OSError:
                        pass
                    return

        discovered_cb = extract_content_base(msg_bytes)
        if discovered_cb:
            try:
                content_base = validate_content_base(discovered_cb)
            except (OSError, ValueError) as exc:
                print(
                    f"[RTSP-Proxy] Rejected unsafe Content-Base for cam{cam_id}: {exc}",
                    file=sys.stderr,
                    flush=True,
                )

        with auth_lock:
            digest_state["retries"] = 0
        send_to_client(rewrite_server_rtsp_message(msg_bytes))

    def c2s() -> None:
        nonlocal cam_socket, target_scheme, target_host, target_port, target_path, target_query
        nonlocal cam_id, camera_user, camera_pass, has_credentials, basic_header
        c2s_buf = bytearray()
        connected_upstream = False
        try:
            client.settimeout(10.0)
            while True:
                data = client.recv(8192)
                if not data:
                    break
                c2s_buf.extend(data)

                if not connected_upstream:
                    header_end = c2s_buf.find(b"\r\n\r\n")
                    if header_end == -1:
                        if len(c2s_buf) > MAX_RTSP_HEADER_BYTES:
                            print(
                                f"[RTSP-Proxy] Initial RTSP header exceeded {MAX_RTSP_HEADER_BYTES} bytes from {addr}",
                                file=sys.stderr,
                                flush=True,
                            )
                            client.close()
                            return
                        continue

                    first_req_txt = bytes(c2s_buf[: header_end + 4]).decode("utf-8", errors="ignore")
                    print(
                        f"[RTSP-Proxy] Received first request from client {addr}: {mask_sensitive(first_req_txt[:120])!r}",
                        flush=True,
                    )
                    cid, t_url, _ = resolve_target(first_req_txt)
                    if not t_url:
                        print(
                            f"[RTSP-Proxy] No target RTSP URL for camera {cid}, rejecting request",
                            file=sys.stderr,
                            flush=True,
                        )
                        cseq_m = re.search(r"CSeq:\s*(\d+)", first_req_txt, re.IGNORECASE)
                        cseq = cseq_m.group(1) if cseq_m else "1"
                        try:
                            send_to_client(f"RTSP/1.0 404 Stream Not Found\r\nCSeq: {cseq}\r\n\r\n".encode())
                        except OSError:
                            pass
                        client.close()
                        return

                    cam_id = cid or "1"
                    parsed_target = parse_rtsp_target_url(t_url)
                    if not parsed_target:
                        print(
                            f"[RTSP-Proxy] Invalid target URL {mask_sensitive(t_url)} for camera {cid}, rejecting",
                            file=sys.stderr,
                            flush=True,
                        )
                        client.close()
                        return

                    target_scheme = str(parsed_target["scheme"])
                    target_host = str(parsed_target["host"])
                    target_port = int(parsed_target["port"])  # type: ignore[arg-type]
                    target_path = str(parsed_target["path"])
                    target_query = str(parsed_target["query"])
                    camera_user = str(parsed_target["username"])
                    camera_pass = str(parsed_target["password"])
                    has_credentials = bool(parsed_target["has_user"] and camera_user != "")

                    if has_credentials:
                        cred = f"{camera_user}:{camera_pass}"
                        basic_header = b"Authorization: Basic " + base64.b64encode(cred.encode("utf-8")) + b"\r\n"
                    else:
                        basic_header = None

                    try:
                        cam_socket = connect_upstream_socket(
                            target_scheme, target_host, target_port, timeout=CONNECT_TIMEOUT_SEC
                        )
                        cam_socket.settimeout(IDLE_TIMEOUT_SEC)
                        client.settimeout(max(IDLE_TIMEOUT_SEC, 1800.0))
                        connected_upstream = True
                        print(
                            f"[RTSP-Proxy] Proxying client {addr} to cam{cam_id} -> {target_scheme}://{target_host}:{target_port}{target_path}",
                            flush=True,
                        )
                        threading.Thread(target=s2c, daemon=True).start()
                    except (OSError, ssl.SSLError, ValueError) as exc:
                        print(
                            f"[RTSP-Proxy] Connect failed to {target_scheme}://{target_host}:{target_port} for cam{cam_id}: {exc}",
                            file=sys.stderr,
                            flush=True,
                        )
                        cseq_m = re.search(r"CSeq:\s*(\d+)", first_req_txt, re.IGNORECASE)
                        cseq = cseq_m.group(1) if cseq_m else "1"
                        try:
                            send_to_client(f"RTSP/1.0 503 Service Unavailable\r\nCSeq: {cseq}\r\n\r\n".encode())
                        except OSError:
                            pass
                        client.close()
                        return

                if not cam_socket or not target_host:
                    break

                drain_framed_stream(
                    c2s_buf,
                    on_rtsp_msg=forward_client_rtsp,
                    on_rtp_frame=send_to_upstream,
                )
        except (ConnectionResetError, BrokenPipeError, TimeoutError):
            pass
        except OSError as exc:
            if exc.errno not in (9, 104, 32):
                print(f"[RTSP-Proxy] c2s socket error for cam{cam_id}: {exc}", file=sys.stderr, flush=True)
        except (ValueError, struct.error) as exc:
            print(f"[RTSP-Proxy] Unexpected c2s error for cam{cam_id}: {exc}", file=sys.stderr, flush=True)
        finally:
            try:
                client.close()
            except OSError:
                pass
            if cam_socket:
                try:
                    cam_socket.close()
                except OSError:
                    pass
            if release_slot is not None:
                release_slot.release()

    def s2c() -> None:
        s2c_buf = bytearray()
        try:
            while True:
                sock = cam_socket
                if not sock:
                    break
                data = sock.recv(8192)
                if not data:
                    break
                s2c_buf.extend(data)
                drain_framed_stream(
                    s2c_buf,
                    on_rtsp_msg=handle_server_message,
                    on_rtp_frame=send_to_client,
                )
        except (ConnectionResetError, BrokenPipeError, TimeoutError):
            pass
        except OSError as exc:
            if exc.errno not in (9, 104, 32):
                print(f"[RTSP-Proxy] s2c socket error for cam{cam_id}: {exc}", file=sys.stderr, flush=True)
        except (ValueError, struct.error) as exc:
            print(f"[RTSP-Proxy] Unexpected s2c error for cam{cam_id}: {exc}", file=sys.stderr, flush=True)
        finally:
            try:
                client.close()
            except OSError:
                pass
            if cam_socket:
                try:
                    cam_socket.close()
                except OSError:
                    pass

    threading.Thread(target=c2s, daemon=True).start()


def main() -> None:
    threading.Thread(target=_listen_camera_changes, daemon=True, name="rtsp-cache-evict").start()
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((LISTEN_HOST, LISTEN_PORT))
    s.listen(MAX_CONNECTIONS)
    connection_slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
    print(
        f"[Universal RTSP-Proxy] Listening on {LISTEN_HOST}:{LISTEN_PORT} -> dynamic routing via Redis "
        f"(AES-256-GCM, RTSP+RTSPS TLS, max {MAX_CONNECTIONS} sessions, idle {IDLE_TIMEOUT_SEC:.0f}s)",
        flush=True,
    )
    while True:
        try:
            client, addr = s.accept()
            if not connection_slots.acquire(blocking=False):
                print(
                    f"[RTSP-Proxy] Connection limit {MAX_CONNECTIONS} reached; rejecting {addr}",
                    file=sys.stderr,
                    flush=True,
                )
                try:
                    client.sendall(b"RTSP/1.0 503 Service Unavailable\r\n\r\n")
                except OSError:
                    pass
                client.close()
                continue
            handle_client(client, addr, connection_slots)
        except KeyboardInterrupt:
            break
        except OSError as exc:
            print(f"[RTSP-Proxy] Accept error: {exc}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    main()
