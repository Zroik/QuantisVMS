"""Unit tests for the RTSP/RTSPS proxy URI rewriting, credential parsing, and Digest auth."""

import hashlib
import os
import sys

sys.path.insert(0, os.path.dirname(__file__))

from proxy import (
    MAX_RTSP_BODY_BYTES,
    MAX_RTSP_HEADER_BYTES,
    build_digest_authorization,
    drain_framed_stream,
    evict_url_cache,
    extract_content_base,
    extract_digest_challenge,
    inject_authorization,
    mask_sensitive,
    parse_digest_challenge,
    parse_rtsp_target_url,
    rewrite_client_rtsp_message,
    rewrite_rtsp_request_uri,
)


def _md5(text: str) -> str:
    return hashlib.md5(text.encode()).hexdigest()


def test_parse_digest_challenge():
    challenge = parse_digest_challenge('realm="Cam", nonce="abc123", qop="auth", opaque="op"')
    assert challenge["realm"] == "Cam"
    assert challenge["nonce"] == "abc123"
    assert challenge["qop"] == "auth"
    assert challenge["opaque"] == "op"


def test_build_digest_authorization_md5():
    challenge = {"realm": "Cam", "nonce": "abc123", "qop": "auth"}
    auth = build_digest_authorization(
        "DESCRIBE", "rtsp://camera/cam1", "admin", "secret", challenge, 1, cnonce="deadbeef"
    )
    ha1 = _md5("admin:Cam:secret")
    ha2 = _md5("DESCRIBE:rtsp://camera/cam1")
    expected = _md5(f"{ha1}:abc123:00000001:deadbeef:auth:{ha2}")
    assert f'response="{expected}"' in auth
    assert "nc=00000001" in auth
    assert "qop=auth" in auth
    assert 'username="admin"' in auth


def test_build_digest_authorization_qop_token_split():
    # qop="auth-int" must NOT match "auth"
    challenge = {"realm": "Cam", "nonce": "n", "qop": "auth-int"}
    auth = build_digest_authorization("OPTIONS", "rtsp://c/cam1", "u", "p", challenge, 1)
    assert "qop=auth" not in auth
    ha1 = _md5("u:Cam:p")
    ha2 = _md5("OPTIONS:rtsp://c/cam1")
    expected = _md5(f"{ha1}:n:{ha2}")
    assert f'response="{expected}"' in auth


def test_extract_digest_challenge_from_401():
    response = (
        b"RTSP/1.0 401 Unauthorized\r\n"
        b"CSeq: 1\r\n"
        b'WWW-Authenticate: Digest realm="Cam", nonce="n1", qop="auth"\r\n\r\n'
    )
    challenge = extract_digest_challenge(response)
    assert challenge is not None
    assert challenge["nonce"] == "n1"


def test_inject_authorization_replaces_existing():
    message = b"DESCRIBE rtsp://c/cam1 RTSP/1.0\r\nCSeq: 1\r\nAuthorization: Basic old\r\n\r\n"
    out = inject_authorization(message, "Digest new")
    assert b"Authorization: Basic old" not in out
    assert b"Authorization: Digest new" in out
    assert out.endswith(b"\r\n\r\n")


def test_rewrite_preserves_query_and_content_base():
    # CRIT-06: Dahua URL with query params ?channel=1&subtype=0
    desc_uri = rewrite_rtsp_request_uri(
        method="DESCRIBE",
        client_uri="rtsp://rtsp-proxy:8555/cam1",
        target_scheme="rtsp",
        target_host="192.168.1.108",
        target_port=554,
        target_path="/cam/realmonitor",
        target_query="channel=1&subtype=0",
    )
    assert desc_uri == "rtsp://192.168.1.108:554/cam/realmonitor?channel=1&subtype=0"

    # Extract Content-Base from DESCRIBE response and rewrite SETUP trackID=0
    describe_200 = (
        b"RTSP/1.0 200 OK\r\n"
        b"CSeq: 2\r\n"
        b"Content-Base: rtsp://192.168.1.108:554/cam/realmonitor?channel=1&subtype=0/\r\n"
        b"Content-Length: 0\r\n\r\n"
    )
    cb = extract_content_base(describe_200)
    assert cb == "rtsp://192.168.1.108:554/cam/realmonitor?channel=1&subtype=0/"

    setup_msg = b"SETUP rtsp://rtsp-proxy:8555/cam1/trackID=0 RTSP/1.0\r\nCSeq: 3\r\n\r\n"
    rewritten_setup = rewrite_client_rtsp_message(
        setup_msg,
        "192.168.1.108",
        554,
        "/cam/realmonitor",
        None,
        target_scheme="rtsp",
        target_query="channel=1&subtype=0",
        content_base=cb,
    )
    assert (
        b"SETUP rtsp://192.168.1.108:554/cam/realmonitor/trackID=0?channel=1&subtype=0 RTSP/1.0"
        in rewritten_setup
    )


def test_parse_rtsps_and_special_passwords():
    parsed = parse_rtsp_target_url("rtsps://admin:pa@ss#1?v=2@192.168.1.50/Streaming/Channels/101?transportmode=unicast")
    assert parsed is not None
    assert parsed["scheme"] == "rtsps"
    assert parsed["port"] == 322
    assert parsed["host"] == "192.168.1.50"
    assert parsed["username"] == "admin"
    assert parsed["password"] == "pa@ss#1?v=2"
    assert parsed["query"] == "transportmode=unicast"

    empty_pw = parse_rtsp_target_url("rtsp://admin:@192.168.1.60:554/live")
    assert empty_pw is not None
    assert empty_pw["has_user"] is True
    assert empty_pw["username"] == "admin"
    assert empty_pw["password"] == ""

    masked = mask_sensitive("DESCRIBE rtsp://admin:1234#secret@192.168.1.50:554/live RTSP/1.0")
    assert "1234" not in masked
    assert "secret" not in masked
    assert "rtsp://***:***@192.168.1.50:554/live" in masked
    evict_url_cache("1")


def test_drain_framed_stream_rejects_oversized_headers_and_bodies():
    rtp_forwarded = []
    rtsp_forwarded = []

    # 1. Unterminated RTSP header > MAX_RTSP_HEADER_BYTES must raise ValueError, never smuggle via on_rtp_frame
    huge_header_buf = bytearray(b"DESCRIBE rtsp://cam/1 RTSP/1.0\r\nX-Pad: " + (b"A" * MAX_RTSP_HEADER_BYTES))
    try:
        drain_framed_stream(huge_header_buf, rtsp_forwarded.append, rtp_forwarded.append)
        raise AssertionError("Expected ValueError for oversized RTSP header")
    except ValueError as exc:
        assert "RTSP header exceeded" in str(exc)
    assert rtp_forwarded == []
    assert rtsp_forwarded == []

    # 2. Content-Length > MAX_RTSP_BODY_BYTES (512 KiB) must raise ValueError immediately
    huge_body_hdr = bytearray(
        f"ANNOUNCE rtsp://cam/1 RTSP/1.0\r\nCSeq: 2\r\nContent-Length: {MAX_RTSP_BODY_BYTES + 1024}\r\n\r\n".encode()
    )
    try:
        drain_framed_stream(huge_body_hdr, rtsp_forwarded.append, rtp_forwarded.append)
        raise AssertionError("Expected ValueError for oversized RTSP Content-Length")
    except ValueError as exc:
        assert "Content-Length" in str(exc)
    assert rtp_forwarded == []
    assert rtsp_forwarded == []
