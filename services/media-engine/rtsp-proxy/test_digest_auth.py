"""Unit tests for the RTSP/RTSPS proxy URI rewriting, credential parsing, and Digest auth."""

import hashlib
import os
import socket
import sys
from unittest.mock import MagicMock, patch

import pytest

sys.path.insert(0, os.path.dirname(__file__))

from proxy import (
    MAX_RTSP_BODY_BYTES,
    MAX_RTSP_HEADER_BYTES,
    build_digest_authorization,
    connect_upstream_socket,
    drain_framed_stream,
    evict_url_cache,
    extract_content_base,
    extract_digest_challenge,
    inject_authorization,
    is_blocked_hostname,
    is_blocked_ip_address,
    mask_sensitive,
    parse_digest_challenge,
    parse_rtsp_target_url,
    rewrite_client_rtsp_message,
    rewrite_rtsp_request_uri,
    validate_content_base,
    validate_setup_transport,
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


@pytest.mark.parametrize(
    "blocked_ip",
    [
        "127.0.0.1",
        "::1",
        "::ffff:127.0.0.1",
        "169.254.169.254",
        "100.100.100.200",
        "fd00:ec2::254",
        "0.0.0.0",
        "fe80::1",
        "224.0.0.1",
    ],
)
def test_outbound_guard_rejects_blocked_ips(blocked_ip: str):
    assert is_blocked_ip_address(blocked_ip) is True
    with patch("proxy.socket.socket") as mock_socket:
        with pytest.raises(ValueError):
            connect_upstream_socket("rtsp", blocked_ip, 554)
        mock_socket.assert_not_called()


@pytest.mark.parametrize(
    "blocked_host",
    [
        "localhost",
        "redis",
        "mysql",
        "api-server",
        "host.docker.internal",
        "metadata.google.internal",
        "foo.internal",
        "bar.localhost",
        "2130706433",
        "0x7f000001",
    ],
)
def test_outbound_guard_rejects_internal_hostnames(blocked_host: str):
    assert is_blocked_hostname(blocked_host) is True
    with (
        patch("proxy.socket.getaddrinfo") as mock_getaddrinfo,
        patch("proxy.socket.socket") as mock_socket,
    ):
        with pytest.raises(ValueError):
            connect_upstream_socket("rtsp", blocked_host, 554)
        mock_getaddrinfo.assert_not_called()
        mock_socket.assert_not_called()


def test_outbound_guard_rejects_dns_rebinding_before_connect():
    rebind_records = [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.100", 554)),
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 554)),
    ]
    with (
        patch("proxy.socket.getaddrinfo", return_value=rebind_records) as mock_getaddrinfo,
        patch("proxy.socket.socket") as mock_socket,
    ):
        with pytest.raises(ValueError, match="blocked"):
            connect_upstream_socket("rtsp", "cam.example.lan", 554)
        mock_getaddrinfo.assert_called_once_with("cam.example.lan", 554, type=socket.SOCK_STREAM)
        mock_socket.assert_not_called()


def test_outbound_guard_allows_valid_lan_ip_and_preserves_rtsps_sni():
    lan_records = [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.100", 322)),
    ]
    fake_raw_sock = MagicMock()
    fake_tls_sock = MagicMock()
    fake_ctx = MagicMock()
    fake_ctx.wrap_socket.return_value = fake_tls_sock

    with (
        patch("proxy.socket.getaddrinfo", return_value=lan_records) as mock_getaddrinfo,
        patch("proxy.socket.socket", return_value=fake_raw_sock) as mock_socket,
        patch("proxy.ssl.create_default_context", return_value=fake_ctx),
    ):
        result = connect_upstream_socket("rtsps", "cam.example.lan", 322, timeout=3.0, tls_verify=True)

    assert result is fake_tls_sock
    mock_getaddrinfo.assert_called_once_with("cam.example.lan", 322, type=socket.SOCK_STREAM)
    mock_socket.assert_called_once_with(socket.AF_INET, socket.SOCK_STREAM, 6)
    fake_raw_sock.settimeout.assert_called_once_with(3.0)
    fake_raw_sock.connect.assert_called_once_with(("192.168.1.100", 322))
    fake_ctx.wrap_socket.assert_called_once_with(fake_raw_sock, server_hostname="cam.example.lan")


def test_outbound_guard_allows_direct_rfc1918_rtsp():
    lan_records = [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("192.168.1.100", 554)),
    ]
    fake_raw_sock = MagicMock()
    with (
        patch("proxy.socket.getaddrinfo", return_value=lan_records),
        patch("proxy.socket.socket", return_value=fake_raw_sock) as mock_socket,
    ):
        result = connect_upstream_socket("rtsp", "192.168.1.100", 554, timeout=4.0)

    assert result is fake_raw_sock
    mock_socket.assert_called_once_with(socket.AF_INET, socket.SOCK_STREAM, 6)
    fake_raw_sock.connect.assert_called_once_with(("192.168.1.100", 554))


def test_outbound_guard_allows_valid_ipv6_and_passes_server_hostname():
    v6_records = [
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", ("2001:db8::10", 322, 0, 0)),
    ]
    fake_raw_sock = MagicMock()
    fake_tls_sock = MagicMock()
    fake_ctx = MagicMock()
    fake_ctx.wrap_socket.return_value = fake_tls_sock

    with (
        patch("proxy.socket.getaddrinfo", return_value=v6_records),
        patch("proxy.socket.socket", return_value=fake_raw_sock) as mock_socket,
        patch("proxy.ssl.create_default_context", return_value=fake_ctx),
    ):
        result = connect_upstream_socket("rtsps", "cam6.example.lan", 322, tls_verify=False)

    assert result is fake_tls_sock
    mock_socket.assert_called_once_with(socket.AF_INET6, socket.SOCK_STREAM, 6)
    fake_raw_sock.connect.assert_called_once_with(("2001:db8::10", 322, 0, 0))
    fake_ctx.wrap_socket.assert_called_once_with(fake_raw_sock, server_hostname="cam6.example.lan")


@pytest.mark.parametrize(
    "evil_cb",
    [
        "rtsp://127.0.0.1:554/stream",
        "rtsp://[::1]:554/stream",
        "rtsp://redis:6379/stream",
        "rtsp://169.254.169.254/latest/meta-data/",
        "rtsp://foo.internal:554/stream",
        "http://192.168.1.100/not-rtsp",
    ],
)
def test_content_base_rejects_internal_or_unsafe_targets(evil_cb: str):
    with pytest.raises(ValueError):
        validate_content_base(evil_cb)

    with pytest.raises(ValueError):
        rewrite_rtsp_request_uri(
            method="SETUP",
            client_uri="rtsp://rtsp-proxy:8555/cam1/trackID=0",
            target_scheme="rtsp",
            target_host="192.168.1.100",
            target_port=554,
            target_path="/live",
            content_base=evil_cb,
        )

    setup_msg = b"SETUP rtsp://rtsp-proxy:8555/cam1/trackID=0 RTSP/1.0\r\nCSeq: 3\r\n\r\n"
    with pytest.raises(ValueError):
        rewrite_client_rtsp_message(
            setup_msg,
            "192.168.1.100",
            554,
            "/live",
            None,
            content_base=evil_cb,
        )


def test_content_base_rejects_dns_rebinding():
    rebind_records = [
        (socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 554)),
    ]
    with (
        patch("proxy.socket.getaddrinfo", return_value=rebind_records),
        pytest.raises(ValueError, match="blocked"),
    ):
        validate_content_base("rtsp://rebind.example.lan:554/stream")


@pytest.mark.parametrize(
    "transport",
    [
        "RTP/AVP;unicast;client_port=8000-8001",
        "RTP/AVP/UDP;unicast;client_port=8000-8001",
        "RTP/AVP;multicast;destination=224.2.0.1;port=3456-3457",
        "RTP/AVP;unicast",
        "RTP/AVP/TCP;unicast;client_port=8000-8001",
        "RTP/AVP;unicast;client_port=8000-8001, RTP/AVP/TCP;unicast;interleaved=0-1",
    ],
)
def test_validate_setup_transport_rejects_non_interleaved_udp(transport: str):
    setup_msg = (
        f"SETUP rtsp://rtsp-proxy:8555/cam1/trackID=0 RTSP/1.0\r\n"
        f"CSeq: 7\r\n"
        f"Transport: {transport}\r\n\r\n"
    ).encode("latin-1")

    resp = validate_setup_transport(setup_msg)
    assert resp == (
        b"RTSP/1.0 461 Unsupported Transport\r\n"
        b"CSeq: 7\r\n"
        b"Content-Length: 0\r\n\r\n"
    )


@pytest.mark.parametrize(
    "transport",
    [
        "RTP/AVP/TCP;unicast;interleaved=0-1",
        "RTP/AVP/TCP;unicast;interleaved=2-3",
        "rtp/avp/tcp;unicast;mode=\"PLAY\";interleaved=0-1",
        "RTP/SAVP/TCP;unicast;interleaved=0-1",
    ],
)
def test_validate_setup_transport_allows_interleaved_tcp(transport: str):
    setup_msg = (
        f"SETUP rtsp://rtsp-proxy:8555/cam1/trackID=0 RTSP/1.0\r\n"
        f"CSeq: 4\r\n"
        f"Transport: {transport}\r\n\r\n"
    ).encode("latin-1")

    assert validate_setup_transport(setup_msg) is None


def test_validate_setup_transport_ignores_non_setup_methods():
    describe_msg = b"DESCRIBE rtsp://rtsp-proxy:8555/cam1 RTSP/1.0\r\nCSeq: 2\r\nAccept: application/sdp\r\n\r\n"
    assert validate_setup_transport(describe_msg) is None


def test_handle_client_rejects_udp_setup_and_forwards_tcp_interleaved():
    from proxy import handle_client

    client_peer, proxy_client_sock = socket.socketpair()
    proxy_upstream_sock, upstream_peer = socket.socketpair()
    client_peer.settimeout(3.0)
    upstream_peer.settimeout(3.0)

    try:
        with (
            patch("proxy.resolve_target", return_value=("1", "rtsp://192.168.1.100:554/live", "")),
            patch("proxy.connect_upstream_socket", return_value=proxy_upstream_sock),
        ):
            handle_client(proxy_client_sock, ("127.0.0.1", 50000))

            # 1. Initial DESCRIBE establishes upstream session
            client_peer.sendall(
                b"DESCRIBE rtsp://rtsp-proxy:8555/cam1 RTSP/1.0\r\nCSeq: 2\r\n\r\n"
            )
            upstream_describe = upstream_peer.recv(4096)
            assert b"DESCRIBE rtsp://192.168.1.100:554/live RTSP/1.0" in upstream_describe
            upstream_peer.sendall(b"RTSP/1.0 200 OK\r\nCSeq: 2\r\nContent-Length: 0\r\n\r\n")
            client_describe_resp = client_peer.recv(4096)
            assert b"RTSP/1.0 200 OK" in client_describe_resp

            # 2. Non-interleaved UDP SETUP must get 461 and NOT be forwarded upstream
            client_peer.sendall(
                b"SETUP rtsp://rtsp-proxy:8555/cam1/trackID=0 RTSP/1.0\r\n"
                b"CSeq: 3\r\n"
                b"Transport: RTP/AVP;unicast;client_port=8000-8001\r\n\r\n"
            )
            client_udp_resp = client_peer.recv(4096)
            assert b"RTSP/1.0 461 Unsupported Transport\r\n" in client_udp_resp
            assert b"CSeq: 3\r\n" in client_udp_resp
            assert b"Content-Length: 0\r\n" in client_udp_resp

            upstream_peer.settimeout(0.15)
            with pytest.raises((TimeoutError, socket.timeout)):
                upstream_peer.recv(4096)
            upstream_peer.settimeout(3.0)

            # 3. Interleaved TCP SETUP on same connection must be forwarded upstream
            client_peer.sendall(
                b"SETUP rtsp://rtsp-proxy:8555/cam1/trackID=0 RTSP/1.0\r\n"
                b"CSeq: 4\r\n"
                b"Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n\r\n"
            )
            upstream_setup = upstream_peer.recv(4096)
            assert b"SETUP rtsp://192.168.1.100:554/live/trackID=0 RTSP/1.0" in upstream_setup
            assert b"Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n" in upstream_setup
            upstream_peer.sendall(
                b"RTSP/1.0 200 OK\r\n"
                b"CSeq: 4\r\n"
                b"Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n"
                b"Session: 123456\r\n"
                b"Content-Length: 0\r\n\r\n"
            )
            client_tcp_resp = client_peer.recv(4096)
            assert b"RTSP/1.0 200 OK" in client_tcp_resp
            assert b"CSeq: 4\r\n" in client_tcp_resp
    finally:
        for sock in (client_peer, upstream_peer, proxy_client_sock, proxy_upstream_sock):
            try:
                sock.close()
            except OSError:
                pass
