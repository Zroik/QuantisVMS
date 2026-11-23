"""Unit tests for StreamReader and frame sampling (Spec §8.2, Gate G2.5)."""

import threading

import av
import numpy as np
import pytest

from src import stream_reader
from src.stream_reader import (
    CameraStreamReader,
    FFmpegError,
    FrameQueue,
    calculate_reconnect_backoff,
    mask_rtsp_url,
)


def test_pyav_exception_alias_matches_installed_version():
    """PyAV 19 removed av.AVError; the reader must use av.FFmpegError."""
    assert hasattr(av, "FFmpegError")
    assert FFmpegError is av.FFmpegError


def test_run_reader_handles_open_error_without_dying(monkeypatch):
    """An open/decode failure must be caught and enter the reconnect path, not raise AttributeError."""
    reader = CameraStreamReader(camera_id=99, rtsp_url="rtsp://127.0.0.1:1/nope", target_fps=10.0)
    stop_event = threading.Event()
    attempts = {"n": 0}

    def fake_open(*_args, **_kwargs):
        attempts["n"] += 1
        if attempts["n"] >= 2:
            stop_event.set()
        raise av.FFmpegError(1, "simulated stream failure")

    monkeypatch.setattr(stream_reader._av, "open", fake_open)
    monkeypatch.setattr(stream_reader, "calculate_reconnect_backoff", lambda *_a, **_k: 0.0)

    reader.run_reader(FrameQueue(maxsize=1), stop_event)

    assert attempts["n"] >= 2
    assert reader.is_connected is False


def test_mask_rtsp_url_security():
    """RTSP credentials must be masked in logs (Spec §10 item 6)."""
    raw_url = "rtsp://admin:super_secret_password@192.168.1.100:554/live/ch0"
    masked = mask_rtsp_url(raw_url)
    assert "super_secret_password" not in masked
    assert "admin" not in masked
    assert masked == "rtsp://***:***@192.168.1.100:554/live/ch0"

    # A password containing '@' must not leak its tail into the log
    tricky = mask_rtsp_url("rtsp://admin:pa@ss@192.168.1.100:554/live")
    assert tricky == "rtsp://***:***@192.168.1.100:554/live"
    assert "pa@ss" not in tricky

    # URL without credentials remains unchanged
    plain_url = "rtsp://mediamtx:8554/cam1"
    assert mask_rtsp_url(plain_url) == "rtsp://mediamtx:8554/cam1"


def test_reconnect_backoff_gate_g2_5():
    """Gate G2.5: Reconnect backoff with exponential increase capped at max_backoff <= 30s."""
    # Attempt 0: 1.0s
    assert calculate_reconnect_backoff(0, base_sec=1.0, max_sec=30.0) == 1.0
    # Attempt 1: 2.0s
    assert calculate_reconnect_backoff(1, base_sec=1.0, max_sec=30.0) == 2.0
    # Attempt 2: 4.0s
    assert calculate_reconnect_backoff(2, base_sec=1.0, max_sec=30.0) == 4.0
    # Attempt 5: 30.0s (capped)
    assert calculate_reconnect_backoff(5, base_sec=1.0, max_sec=30.0) == 30.0
    # Attempt 10: 30.0s (capped)
    assert calculate_reconnect_backoff(10, base_sec=1.0, max_sec=30.0) == 30.0


def test_bounded_frame_queue_drops_lagging_frames():
    """Queue drops oldest frame when full to prevent unbounded buffering lag."""
    queue = FrameQueue(maxsize=2)

    f1 = (1.0, np.zeros((10, 10), dtype=np.uint8))
    f2 = (2.0, np.ones((10, 10), dtype=np.uint8))
    f3 = (3.0, np.full((10, 10), 2, dtype=np.uint8))

    queue.put(f1)
    queue.put(f2)
    assert queue.size() == 2

    # Pushing 3rd frame drops f1
    dropped = queue.put(f3)
    assert dropped is True
    assert queue.size() == 2

    # Oldest remaining should now be f2
    ts, _ = queue.get(timeout=0.1)
    assert ts == 2.0

    # Next should be f3
    ts2, _ = queue.get(timeout=0.1)
    assert ts2 == 3.0
    assert queue.empty()


def test_stream_reader_fps_sampling():
    """Stream reader samples at target AI_FPS (10 FPS = 0.1s interval)."""
    reader = CameraStreamReader(camera_id=1, rtsp_url="rtsp://localhost:8554/cam1", target_fps=10.0)
    assert reader.sample_interval_sec == 0.1

    # First frame at t=0.0 -> sampled
    assert reader.should_sample_frame(timestamp=0.0) is True

    # Frame at t=0.05 -> skipped (< 0.10s)
    assert reader.should_sample_frame(timestamp=0.05) is False

    # Frame at t=0.10 -> sampled
    assert reader.should_sample_frame(timestamp=0.10) is True


def test_mask_rtsp_text_redacts_embedded_pyav_exceptions():
    """Exception messages from PyAV/FFmpeg containing embedded RTSP URLs must redact credentials."""
    raw_err = (
        "[Errno 1094995529] Server returned 400 Bad Request: "
        "'rtsp://internal_reader:73d3a325fa9d7b084e32b16b9aa2caa4@mediamtx:8554/cam139'"
    )
    redacted = stream_reader.mask_rtsp_text(raw_err)
    assert "73d3a325fa9d7b084e32b16b9aa2caa4" not in redacted
    assert "internal_reader" not in redacted
    assert "rtsp://***:***@mediamtx:8554/cam139" in redacted


class _SpyFrame:
    """Minimal VideoFrame test double tracking to_ndarray invocations."""

    def __init__(self, index: int) -> None:
        self.index = index
        self.to_ndarray_calls = 0

    def to_ndarray(self, format: str = "bgr24") -> np.ndarray:
        self.to_ndarray_calls += 1
        return np.full((4, 4, 3), self.index, dtype=np.uint8)


class _SpyPacket:
    """Minimal PyAV Packet test double tracking decode() invocations."""

    def __init__(
        self,
        index: int,
        *,
        is_keyframe: bool = False,
        dts: int | None = 0,
        frames: list[_SpyFrame] | None = None,
    ) -> None:
        self.index = index
        self.is_keyframe = is_keyframe
        self.dts = index if dts == 0 else dts
        self.frames = [_SpyFrame(index)] if frames is None else frames
        self.decode_calls = 0

    def decode(self) -> list[_SpyFrame]:
        self.decode_calls += 1
        return list(self.frames)


class _FakeVideoStream:
    type = "video"
    width = 640
    height = 480

    class _CodecCtx:
        def __init__(self) -> None:
            self.name = "h264"
            self.thread_count = 1
            self.thread_type = "FRAME"
            self.flush_buffers_calls = 0

        def flush_buffers(self) -> None:
            self.flush_buffers_calls += 1

    def __init__(self) -> None:
        self.codec_context = self._CodecCtx()


class _FakeContainer:
    def __init__(self, packets: list[_SpyPacket]) -> None:
        self._packets = packets
        self.video_stream = _FakeVideoStream()
        self.streams = [self.video_stream]

    def demux(self, _stream):
        yield from self._packets

    def close(self) -> None:
        return None


def _build_spy_packets(n_packets: int, gop_size: int = 10) -> list[_SpyPacket]:
    return [_SpyPacket(i, is_keyframe=(i % gop_size == 0)) for i in range(n_packets)]


def _run_reader_single_pass(
    monkeypatch,
    reader: CameraStreamReader,
    queue: FrameQueue,
    n_frames: int = 30,
    source_fps: float = 30.0,
    packets: list[_SpyPacket] | None = None,
) -> tuple[list[_SpyPacket], _FakeVideoStream]:
    pkts = _build_spy_packets(n_frames) if packets is None else packets
    stop_event = threading.Event()
    base_ts = 1000.0
    pkt_idx = {"i": -1}
    container_ref: dict[str, _FakeContainer] = {}

    def fake_time() -> float:
        idx = max(0, pkt_idx["i"])
        return base_ts + idx / source_fps

    class _IterContainer(_FakeContainer):
        def demux(self, _stream):
            for p in self._packets:
                pkt_idx["i"] = p.index
                yield p
            stop_event.set()

    def fake_open(*_args, **_kwargs):
        c = _IterContainer(pkts)
        container_ref["c"] = c
        return c

    monkeypatch.setattr(stream_reader._av, "open", fake_open)
    monkeypatch.setattr(stream_reader.time, "time", fake_time)
    monkeypatch.setattr(stream_reader, "calculate_reconnect_backoff", lambda *_a, **_k: 0.0)

    reader.run_reader(queue, stop_event)
    return pkts, container_ref["c"].video_stream


def test_run_reader_converts_only_sampled_frames_at_30fps(monkeypatch):
    """Across 30 packets at 30 FPS with target_fps=10, to_ndarray runs only on the 10 sampled frames."""
    reader = CameraStreamReader(camera_id=1, rtsp_url="rtsp://localhost:8554/cam1", target_fps=10.0)
    queue = FrameQueue(maxsize=30)

    packets, _ = _run_reader_single_pass(monkeypatch, reader, queue, n_frames=30, source_fps=30.0)
    frames = [f for p in packets for f in p.frames]

    assert all(p.decode_calls == 1 for p in packets)
    total_conversions = sum(f.to_ndarray_calls for f in frames)
    sampled_indices = [f.index for f in frames if f.to_ndarray_calls > 0]
    assert total_conversions == 10
    assert sampled_indices == [0, 3, 6, 9, 12, 15, 18, 21, 24, 27]
    assert queue.size() == 10

    queued_indices = []
    while not queue.empty():
        _ts, img = queue.get(timeout=0.1)
        queued_indices.append(int(img[0, 0, 0]))
    assert queued_indices == sampled_indices


def test_run_reader_skips_to_ndarray_when_queue_is_full(monkeypatch):
    """Under queue backpressure (full bounded queue), to_ndarray is skipped before conversion."""
    reader = CameraStreamReader(camera_id=2, rtsp_url="rtsp://localhost:8554/cam2", target_fps=10.0)
    queue = FrameQueue(maxsize=2)

    packets, _ = _run_reader_single_pass(monkeypatch, reader, queue, n_frames=30, source_fps=30.0)
    frames = [f for p in packets for f in p.frames]

    total_conversions = sum(f.to_ndarray_calls for f in frames)
    assert queue.full() is True
    assert queue.size() == 2
    assert total_conversions == 2
    assert reader.dropped_frames == 8


def test_run_reader_skips_decode_when_inactive_and_resumes_on_keyframe(monkeypatch):
    """BACKEND-007: inactive skips packet.decode(); mid-GOP resume drops P/B until IDR and flushes."""
    active_flag = {"active": False}
    reader = CameraStreamReader(
        camera_id=3,
        rtsp_url="rtsp://localhost:8554/cam3",
        target_fps=10.0,
        is_active_fn=lambda: active_flag["active"],
    )
    queue = FrameQueue(maxsize=30)
    packets = _build_spy_packets(30, gop_size=10)
    stop_event = threading.Event()
    base_ts = 2000.0
    pkt_idx = {"i": -1}
    connected_samples: list[bool] = []
    seen_codec_cfg: dict[str, object] = {}
    container_ref: dict[str, _FakeContainer] = {}

    def fake_time() -> float:
        idx = max(0, pkt_idx["i"])
        return base_ts + idx / 30.0

    class _InactiveCheckContainer(_FakeContainer):
        def demux(self, stream):
            seen_codec_cfg["thread_count"] = stream.codec_context.thread_count
            seen_codec_cfg["thread_type"] = stream.codec_context.thread_type
            for p in self._packets:
                pkt_idx["i"] = p.index
                # Flip active mid-GOP at packet 15 (P/B packets 15..19 precede IDR at 20).
                if p.index == 15:
                    active_flag["active"] = True
                connected_samples.append(reader.is_connected)
                yield p
            stop_event.set()

    def fake_open(*_args, **_kwargs):
        c = _InactiveCheckContainer(packets)
        container_ref["c"] = c
        return c

    monkeypatch.setattr(stream_reader._av, "open", fake_open)
    monkeypatch.setattr(stream_reader.time, "time", fake_time)
    monkeypatch.setattr(stream_reader, "calculate_reconnect_backoff", lambda *_a, **_k: 0.0)

    reader.run_reader(queue, stop_event)

    assert seen_codec_cfg == {"thread_count": 1, "thread_type": "FRAME"}
    assert all(connected_samples)
    assert reader.last_frame_ts == base_ts + 29 / 30.0

    # Packets 0..14 (inactive, including keyframe 10) and 15..19 (non-IDR after resume) never decode.
    assert all(p.decode_calls == 0 for p in packets[:20])
    assert all(p.frames[0].to_ndarray_calls == 0 for p in packets[:20])

    # Decoder buffers are flushed once on IDR packet 20, then packets 20..29 decode cleanly.
    assert container_ref["c"].video_stream.codec_context.flush_buffers_calls == 1
    assert all(p.decode_calls == 1 for p in packets[20:])
    sampled_indices = [p.index for p in packets if p.frames[0].to_ndarray_calls > 0]
    assert sampled_indices == [20, 23, 26, 29]
    assert queue.size() == 4


def test_run_reader_mid_gop_suspend_resume_and_eof_flush(monkeypatch):
    """True->False->True mid-GOP drops P/B until IDR, flushes buffers once, and flushes B-frames on EOF."""
    active_flag = {"active": True}
    reader = CameraStreamReader(
        camera_id=5,
        rtsp_url="rtsp://localhost:8554/cam5",
        target_fps=10.0,
        is_active_fn=lambda: active_flag["active"],
    )
    queue = FrameQueue(maxsize=30)
    packets = _build_spy_packets(30, gop_size=10)
    # Simulate a trailing EOF flush packet (dts=None) releasing one delayed frame.
    packets.append(_SpyPacket(30, is_keyframe=False, dts=None, frames=[_SpyFrame(30)]))
    stop_event = threading.Event()
    base_ts = 3000.0
    pkt_idx = {"i": -1}
    container_ref: dict[str, _FakeContainer] = {}

    def fake_time() -> float:
        idx = max(0, pkt_idx["i"])
        return base_ts + idx / 30.0

    class _ToggleContainer(_FakeContainer):
        def demux(self, _stream):
            for p in self._packets:
                pkt_idx["i"] = p.index
                if p.index == 5:
                    active_flag["active"] = False
                elif p.index == 15:
                    active_flag["active"] = True
                yield p
            stop_event.set()

    def fake_open(*_args, **_kwargs):
        c = _ToggleContainer(packets)
        container_ref["c"] = c
        return c

    monkeypatch.setattr(stream_reader._av, "open", fake_open)
    monkeypatch.setattr(stream_reader.time, "time", fake_time)
    monkeypatch.setattr(stream_reader, "calculate_reconnect_backoff", lambda *_a, **_k: 0.0)

    reader.run_reader(queue, stop_event)

    assert all(p.decode_calls == 1 for p in packets[:5])
    assert all(p.decode_calls == 0 for p in packets[5:20])
    assert container_ref["c"].video_stream.codec_context.flush_buffers_calls == 1
    assert all(p.decode_calls == 1 for p in packets[20:])

    sampled_indices = [p.index for p in packets if p.frames[0].to_ndarray_calls > 0]
    assert sampled_indices == [0, 3, 20, 23, 26, 29]


def test_run_reader_all_inactive_never_decodes_but_advances_last_frame_ts(monkeypatch):
    """When is_active_fn stays False for all packets, 0 packets decode and last_frame_ts advances."""
    reader = CameraStreamReader(
        camera_id=4,
        rtsp_url="rtsp://localhost:8554/cam4",
        target_fps=10.0,
        is_active_fn=lambda: False,
    )
    queue = FrameQueue(maxsize=10)
    packets, stream = _run_reader_single_pass(monkeypatch, reader, queue, n_frames=30, source_fps=30.0)

    assert sum(p.decode_calls for p in packets) == 0
    assert sum(p.frames[0].to_ndarray_calls for p in packets) == 0
    assert stream.codec_context.flush_buffers_calls == 0
    assert queue.empty() is True
    assert reader.last_frame_ts > 1000.0
    assert reader.dropped_frames == 0


@pytest.mark.skipif(
    stream_reader._av is None or not hasattr(stream_reader._av, "open"),
    reason="PyAV unavailable",
)
def test_run_reader_real_pyav_demux_skip_and_mid_gop_resume(tmp_path, monkeypatch):
    """Real av.open multi-GOP H.264 clip with B-frames skips suspended decode and resumes cleanly on IDR."""
    clip_path = tmp_path / "multi_gop_bframes.mp4"
    gop_colors_bgr = [
        (220, 20, 20),   # GOP 0 (frames 0..24): blue
        (20, 20, 220),   # GOP 1 (frames 25..49): red (must never appear after mid-GOP resume)
        (20, 220, 20),   # GOP 2 (frames 50..74): green
        (20, 220, 220),  # GOP 3 (frames 75..99): yellow
    ]

    try:
        with av.open(str(clip_path), mode="w") as out:
            stream = out.add_stream("libx264", rate=25)
            stream.width = 320
            stream.height = 180
            stream.pix_fmt = "yuv420p"
            stream.options = {"preset": "ultrafast", "g": "25", "bf": "2"}
            for i in range(100):
                img = np.zeros((180, 320, 3), dtype=np.uint8)
                img[:, :] = gop_colors_bgr[i // 25]
                frame = av.VideoFrame.from_ndarray(img, format="bgr24")
                frame.pts = i
                for pkt in stream.encode(frame):
                    out.mux(pkt)
            for pkt in stream.encode():
                out.mux(pkt)

        pkt_calls = {"n": 0}

        def is_active() -> bool:
            pkt_calls["n"] += 1
            n = pkt_calls["n"]
            # Active for packets 0..9 (GOP 0), inactive for 10..34, then active mid-GOP 1 (35..49 -> next IDR 50).
            return n <= 10 or n > 35

        reader = CameraStreamReader(
            camera_id=7,
            rtsp_url=str(clip_path),
            target_fps=1000.0,
            is_active_fn=is_active,
        )
        queue = FrameQueue(maxsize=200)
        stop_event = threading.Event()

        def stop_on_eof(*_args, **_kwargs) -> float:
            stop_event.set()
            return 0.0

        monkeypatch.setattr(stream_reader, "calculate_reconnect_backoff", stop_on_eof)
        reader.run_reader(queue, stop_event)

        queued: list[np.ndarray] = []
        while not queue.empty():
            _ts, img = queue.get(timeout=0.1)
            queued.append(img)

        assert reader.is_connected is False
        assert reader.last_frame_ts > 0.0
        assert reader.dropped_frames == 0

        # Classify decoded frames by dominant GOP color (center pixel avoids edge macroblock padding).
        labels: list[str] = []
        for img in queued:
            assert img.shape == (180, 320, 3)
            assert img.dtype == np.uint8
            b, g, r = (int(v) for v in img[90, 160])
            if b > 150 and g < 80 and r < 80:
                labels.append("blue")
            elif r > 150 and b < 80 and g < 80:
                labels.append("red")
            elif g > 150 and r < 80 and b < 80:
                labels.append("green")
            elif g > 150 and r > 150 and b < 80:
                labels.append("yellow")
            else:
                labels.append(f"unexpected({b},{g},{r})")

        # GOP 0 decoded <10 frames before suspend; 0 GOP-1 red frames leaked; GOP 2+3 decoded all 50 frames.
        assert "red" not in labels
        assert all(not lbl.startswith("unexpected") for lbl in labels)
        blue_count = labels.count("blue")
        green_count = labels.count("green")
        yellow_count = labels.count("yellow")
        assert 1 <= blue_count < 10
        assert green_count == 25
        assert yellow_count == 25
        assert labels == ["blue"] * blue_count + ["green"] * 25 + ["yellow"] * 25
    finally:
        clip_path.unlink(missing_ok=True)
