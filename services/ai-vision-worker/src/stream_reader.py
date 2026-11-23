"""RTSP Camera Stream Reader & Frame Sampler (Spec §8.2, Gate G2.5)."""

import collections
import logging
import re
import threading
import time
from collections.abc import Callable
from urllib.parse import urlsplit, urlunsplit

import numpy as np

try:  # PyAV 19 renamed AVError -> FFmpegError; keep a version-tolerant alias.
    import av as _av

    FFmpegError = _av.FFmpegError
except (ImportError, AttributeError):  # pragma: no cover - requires an ancient PyAV
    FFmpegError = Exception

logger = logging.getLogger(__name__)


def mask_rtsp_url(url: str) -> str:
    """Mask credentials in RTSP URL for safe logging (Spec §10 item 6).

    Parses the URL so a password containing '@' cannot leak its tail.
    """
    try:
        parts = urlsplit(url)
        if parts.username is None and parts.password is None:
            return url
        host = parts.hostname or ""
        port = parts.port
    except ValueError:
        return re.sub(r"://[^\s/]*@", "://***:***@", url)

    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    netloc = "***:***@"
    if host:
        netloc += host
        if port is not None:
            netloc += f":{port}"
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, parts.fragment))


def mask_rtsp_text(text: str) -> str:
    """Mask any RTSP/RTSPS URLs embedded inside exception/log strings (e.g. PyAV FFmpegError)."""
    if not text:
        return ""
    return re.sub(
        r"rtsps?://[^\s'\"\r\n]+",
        lambda m: mask_rtsp_url(m.group(0)),
        text,
        flags=re.IGNORECASE,
    )


def calculate_reconnect_backoff(attempt: int, base_sec: float = 1.0, max_sec: float = 30.0) -> float:
    """Calculate exponential backoff capped at max_sec (Gate G2.5: reconnect <= 30s)."""
    return min(max_sec, base_sec * (2.0 ** attempt))


class FrameQueue:
    """
    Thread-safe bounded frame queue that drops the oldest frame when full.
    Prevents unbounded queue growth and latency spikes (Spec §8.2).
    """

    def __init__(self, maxsize: int = 2) -> None:
        self.maxsize = maxsize
        self._queue: collections.deque[tuple[float, np.ndarray]] = collections.deque(maxlen=maxsize)
        self._lock = threading.Lock()
        self._not_empty = threading.Condition(self._lock)

    def put(self, item: tuple[float, np.ndarray]) -> bool:
        """
        Push a frame. If queue is at capacity, the oldest frame is dropped.
        Returns True if a frame was dropped, False otherwise.
        """
        with self._lock:
            dropped = len(self._queue) >= self.maxsize
            self._queue.append(item)
            self._not_empty.notify()
            return dropped

    def get(self, timeout: float | None = None) -> tuple[float, np.ndarray]:
        """Pop the oldest frame, blocking up to timeout seconds."""
        with self._not_empty:
            if not self._queue and not self._not_empty.wait(timeout=timeout):
                raise TimeoutError("Frame queue timed out waiting for frame")
            if not self._queue:
                raise TimeoutError("Frame queue empty after wait")
            return self._queue.popleft()

    def empty(self) -> bool:
        """Return True if queue contains no items."""
        with self._lock:
            return len(self._queue) == 0

    def size(self) -> int:
        """Return current number of items in queue."""
        with self._lock:
            return len(self._queue)

    def full(self) -> bool:
        """Return True if queue is at capacity."""
        with self._lock:
            return len(self._queue) >= self.maxsize


class CameraStreamReader:
    """
    Decodes RTSP stream using PyAV, samples at AI_FPS (default 10 FPS),
    drops frames when behind, and handles auto-reconnect with backoff.
    """

    def __init__(
        self,
        camera_id: int,
        rtsp_url: str,
        target_fps: float = 10.0,
        max_reconnect_backoff_sec: float = 30.0,
        rtsp_transport: str = "tcp",
        is_active_fn: Callable[[], bool] | None = None,
    ) -> None:
        self.camera_id = camera_id
        self.rtsp_url = rtsp_url
        self.target_fps = target_fps
        self.sample_interval_sec = 1.0 / max(0.1, target_fps)
        self.max_reconnect_backoff_sec = max_reconnect_backoff_sec
        self.rtsp_transport = "udp" if str(rtsp_transport).lower() == "udp" else "tcp"
        self.is_active_fn = is_active_fn

        self._last_sample_ts: float = -float("inf")
        self.last_frame_ts: float = 0.0
        self.is_connected: bool = False
        self.dropped_frames: int = 0

    def set_target_fps(self, target_fps: float) -> None:
        """Dynamically update target sampling FPS."""
        self.target_fps = max(0.1, min(60.0, float(target_fps)))
        self.sample_interval_sec = 1.0 / self.target_fps

    def set_rtsp_transport(self, transport: str) -> None:
        """Dynamically update RTSP transport preference for next connect."""
        self.rtsp_transport = "udp" if str(transport).lower() == "udp" else "tcp"

    def should_sample_frame(self, timestamp: float) -> bool:
        """Determine if a frame at given timestamp should be sampled at AI_FPS."""
        if (timestamp - self._last_sample_ts) >= (self.sample_interval_sec - 0.001):
            self._last_sample_ts = timestamp
            return True
        return False

    def run_reader(self, queue: FrameQueue, stop_event: threading.Event) -> None:
        """
        Main reader loop: decodes stream and enqueues sampled frames.
        Automatically reconnects on failure or clean EOF with exponential backoff.

        A per-connection watchdog closes the container when decoding stalls or
        when stop is requested, so a silent TCP stall cannot block this thread
        forever (which previously allowed a second connection to the same camera).
        """
        masked_url = mask_rtsp_url(self.rtsp_url)
        reconnect_attempt = 0
        stale_timeout_sec = 30.0

        while not stop_event.is_set():
            logger.info("Connecting to stream for camera %d: %s", self.camera_id, masked_url)
            conn_start_time = time.monotonic()
            container = None
            disconnect_reason: str | None = None

            done = threading.Event()
            activity = {"last": time.monotonic()}
            container_holder: dict[str, object] = {"ref": None}
            watchdog: threading.Thread | None = None

            def _decode_watchdog(
                _done: threading.Event = done,
                _activity: dict[str, float] = activity,
                _holder: dict[str, object] = container_holder,
            ) -> None:
                while not _done.is_set():
                    if stop_event.is_set():
                        break
                    if time.monotonic() - _activity["last"] > stale_timeout_sec:
                        logger.warning(
                            "Decode stalled >%.0fs for camera %d; closing container to force reconnect",
                            stale_timeout_sec,
                            self.camera_id,
                        )
                        break
                    stop_event.wait(1.0)
                if not _done.is_set():
                    try:
                        ref = _holder.get("ref")
                        if ref is not None:
                            ref.close()  # type: ignore[attr-defined]
                    except (FFmpegError, OSError) as exc:
                        logger.debug(
                            "Watchdog close error for camera %d: %s",
                            self.camera_id,
                            mask_rtsp_text(str(exc)),
                        )

            try:
                # Open container with TCP transport. The timeout is in
                # microseconds (15 s) so a short camera pause does not tear down
                # an otherwise healthy stream.
                container = _av.open(
                    self.rtsp_url,
                    options={"rtsp_transport": self.rtsp_transport, "timeout": "15000000"},
                )
                container_holder["ref"] = container
                video_stream = next((s for s in container.streams if s.type == "video"), None)
                if video_stream is None:
                    raise ValueError(f"No video stream found for camera {self.camera_id}")

                # Cap PyAV decoding threads to 1 per stream to prevent CPU core saturation
                video_stream.codec_context.thread_count = 1
                video_stream.codec_context.thread_type = "FRAME"

                self.is_connected = True
                watchdog = threading.Thread(
                    target=_decode_watchdog,
                    daemon=True,
                    name=f"cam-{self.camera_id}-decode-watchdog",
                )
                watchdog.start()
                logger.info(
                    "Connected to stream for camera %d (%s, %dx%d)",
                    self.camera_id,
                    video_stream.codec_context.name,
                    video_stream.width or 0,
                    video_stream.height or 0,
                )

                suspended = False
                for packet in container.demux(video_stream):
                    mono_now = time.monotonic()
                    activity["last"] = mono_now
                    if stop_event.is_set():
                        break

                    now = time.time()
                    self.last_frame_ts = now

                    # Reset reconnect backoff if connection has survived over 60 seconds
                    if (mono_now - conn_start_time) > 60.0:
                        reconnect_attempt = 0

                    if self.is_active_fn is not None and not self.is_active_fn():
                        suspended = True
                        continue

                    if suspended:
                        if not packet.is_keyframe:
                            continue
                        # Discard stale pre-suspend decoder state before resuming on IDR.
                        if hasattr(video_stream.codec_context, "flush_buffers"):
                            video_stream.codec_context.flush_buffers()
                        suspended = False

                    for frame in packet.decode():
                        if self.should_sample_frame(now):
                            if queue.full():
                                self.dropped_frames += 1
                                continue
                            # Convert frame to numpy BGR array for YOLO
                            img = frame.to_ndarray(format="bgr24")
                            if queue.put((now, img)):
                                self.dropped_frames += 1

                if not stop_event.is_set():
                    # A clean EOF is a disconnect too: without this the loop
                    # reopens the stream immediately with no backoff.
                    disconnect_reason = "stream ended (clean EOF)"
            except (FFmpegError, ValueError, OSError, TimeoutError, RuntimeError) as exc:
                disconnect_reason = mask_rtsp_text(str(exc))
            finally:
                done.set()
                self.is_connected = False
                if container is not None:
                    try:
                        container.close()
                    except (FFmpegError, OSError) as exc:
                        logger.debug(
                            "Error closing container for camera %d: %s",
                            self.camera_id,
                            mask_rtsp_text(str(exc)),
                        )
                container_holder["ref"] = None
                if watchdog is not None:
                    watchdog.join(timeout=1.5)

            if stop_event.is_set() or disconnect_reason is None:
                break

            backoff_sec = calculate_reconnect_backoff(
                reconnect_attempt,
                base_sec=1.0,
                max_sec=self.max_reconnect_backoff_sec,
            )
            logger.warning(
                "Stream disconnected for camera %d (%s): %s. Reconnecting in %.1fs (attempt %d)...",
                self.camera_id,
                masked_url,
                disconnect_reason,
                backoff_sec,
                reconnect_attempt,
            )
            reconnect_attempt += 1
            stop_event.wait(backoff_sec)
