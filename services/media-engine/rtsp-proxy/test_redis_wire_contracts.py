"""Cross-service Redis wire contract tests for rtsp-proxy (Task 4.2 / Q-15)."""

import json
import os
import sys
from pathlib import Path
from typing import Any
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))

import proxy

FIXTURES_PATH = Path(__file__).resolve().parents[3] / "docs" / "contracts" / "redis-wire-fixtures.json"


class _StopListener(BaseException):
    """Sentinel BaseException to exit _listen_camera_changes loop cleanly after fixture batch."""


def _load_fixtures() -> dict[str, Any]:
    return json.loads(FIXTURES_PATH.read_text(encoding="utf-8"))


class _FakePubSub:
    def __init__(self, messages: list[dict[str, Any]]) -> None:
        self._messages = list(messages)
        self.subscribed_channels: tuple[str, ...] = ()
        self.closed = False

    def subscribe(self, *channels: str) -> None:
        self.subscribed_channels = channels

    def listen(self):
        yield from self._messages

    def close(self) -> None:
        self.closed = True


def _run_proxy_listener_once(messages: list[dict[str, Any]]) -> _FakePubSub:
    pubsub_holder: list[_FakePubSub] = []
    calls = {"n": 0}

    class _FakeRedisClient:
        def __init__(self, **_kwargs: Any) -> None:
            calls["n"] += 1
            if calls["n"] > 1:
                raise _StopListener()

        def pubsub(self, ignore_subscribe_messages: bool = True) -> _FakePubSub:
            assert ignore_subscribe_messages is True
            ps = _FakePubSub(messages)
            pubsub_holder.append(ps)
            return ps

    with patch.object(proxy.redis_py, "Redis", _FakeRedisClient):
        try:
            proxy._listen_camera_changes()
        except _StopListener:
            pass

    assert len(pubsub_holder) == 1
    return pubsub_holder[0]


def test_camera_changed_fixtures_evict_proxy_url_cache():
    """All camera:changed fixture variants trigger cache eviction via proxy._listen_camera_changes."""
    fixtures = _load_fixtures()
    cam_variants = fixtures["channels"]["camera:changed"]

    try:
        for variant_name, payload in cam_variants.items():
            cam_id = str(payload["camera_id"])
            with proxy.URL_CACHE_LOCK:
                proxy.URL_CACHE[cam_id] = (f"rtsp://192.168.1.100:554/cam{cam_id}", 9999999999.0)
                proxy.URL_CACHE["999"] = ("rtsp://192.168.1.199:554/cam999", 9999999999.0)

            ps = _run_proxy_listener_once(
                [{"type": "message", "channel": "camera:changed", "data": json.dumps(payload)}]
            )
            assert ps.subscribed_channels == ("camera:changed", "system:config_changed")
            assert ps.closed is True

            with proxy.URL_CACHE_LOCK:
                assert cam_id not in proxy.URL_CACHE, f"{variant_name} failed to evict cam {cam_id}"
                assert "999" in proxy.URL_CACHE
    finally:
        proxy.evict_url_cache()


def test_system_config_changed_fixtures_update_proxy_timeouts():
    """system:config_changed partial_update and factory_reset fixtures update CONNECT/IDLE timeouts."""
    fixtures = _load_fixtures()
    cfg_variants = fixtures["channels"]["system:config_changed"]
    orig_connect = proxy.CONNECT_TIMEOUT_SEC
    orig_idle = proxy.IDLE_TIMEOUT_SEC

    try:
        # 1) partial_update sets rtspConnectTimeoutMs=5000, rtspReadTimeoutMs=12000
        _run_proxy_listener_once(
            [
                {
                    "type": "message",
                    "channel": "system:config_changed",
                    "data": json.dumps(cfg_variants["partial_update"]),
                }
            ]
        )
        assert proxy.CONNECT_TIMEOUT_SEC == 5.0
        assert proxy.IDLE_TIMEOUT_SEC == 12.0

        # 2) factory_reset carries network settings under nested config.network (10000ms read timeout)
        _run_proxy_listener_once(
            [
                {
                    "type": "message",
                    "channel": "system:config_changed",
                    "data": json.dumps(cfg_variants["factory_reset"]),
                }
            ]
        )
        assert proxy.CONNECT_TIMEOUT_SEC == 5.0
        assert proxy.IDLE_TIMEOUT_SEC == 10.0
    finally:
        proxy.CONNECT_TIMEOUT_SEC = orig_connect
        proxy.IDLE_TIMEOUT_SEC = orig_idle
