"""Main Entrypoint for AI Vision Worker Service (Spec §8.2)."""

import json
import logging
import os
import signal
import sys
import threading
import time
from pathlib import Path
from typing import Any

import pymysql
import redis

from src.detector import resolve_model_path
from src.worker import VisionWorkerManager

logging.basicConfig(
    level=os.getenv("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("ai-vision-worker")

_KNOWN_DEFAULT_SECRETS = {
    "MYSQL_PASSWORD": {"vms_password_secret"},
    "REDIS_PASSWORD": {"redis_password_secret"},
    "MEDIAMTX_AUTH_SECRET": {"mediamtx_internal_token_secret"},
}


def assert_prod_secrets() -> None:
    """Refuse to start in production with missing or known-public default secrets."""
    if os.getenv("NODE_ENV", "development") != "production":
        return
    for env_key, weak_values in _KNOWN_DEFAULT_SECRETS.items():
        val = os.getenv(env_key, "")
        if not val or val in weak_values:
            raise RuntimeError(f"Refusing to start ai-vision-worker with insecure {env_key}")


def get_redis_client() -> redis.Redis:
    """Initialize Redis client from environment."""
    host = os.getenv("REDIS_HOST", "redis")
    port = int(os.getenv("REDIS_PORT", "6379"))
    password = os.getenv("REDIS_PASSWORD", "redis_password_secret")
    return redis.Redis(host=host, port=port, password=password, decode_responses=False)


def get_mysql_connection() -> pymysql.Connection:
    """Initialize MySQL connection from environment (UTC session timezone)."""
    host = os.getenv("MYSQL_HOST", "mysql")
    port = int(os.getenv("MYSQL_PORT", "3306"))
    user = os.getenv("MYSQL_USER", "vms_user")
    password = os.getenv("MYSQL_PASSWORD", "vms_password_secret")
    database = os.getenv("MYSQL_DATABASE", "vms_db")

    return pymysql.connect(
        host=host,
        port=port,
        user=user,
        password=password,
        database=database,
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=True,
        init_command="SET time_zone = '+00:00'",
        connect_timeout=5,
        read_timeout=10,
        write_timeout=10,
    )


def _fetch_camera_slices(db_conn: Any, parent_id: int) -> tuple[int, list[dict[str, Any]]]:
    """Fetch split_count and child slice metadata for a root camera."""
    if db_conn is None:
        return 1, []
    lock = getattr(db_conn, "_lock", None) or threading.Lock()
    try:
        with lock:
            db_conn.ping(reconnect=True)
            with db_conn.cursor() as cur:
                cur.execute(
                    "SELECT split_count, enabled, archived_at, parent_camera_id FROM cameras WHERE id = %s",
                    (parent_id,),
                )
                parent = cur.fetchone()
                if not parent or parent.get("parent_camera_id") or not parent.get("enabled") or parent.get("archived_at"):
                    return 0, []
                split_count = max(1, int(parent.get("split_count") or 1))
                if split_count <= 1:
                    return 1, []
                cur.execute(
                    """
                    SELECT id, slice_index
                    FROM cameras
                    WHERE parent_camera_id = %s AND archived_at IS NULL
                    ORDER BY slice_index ASC
                    """,
                    (parent_id,),
                )
                children = list(cur.fetchall() or [])
                return split_count, children
    except (pymysql.MySQLError, OSError, ValueError, TypeError, KeyError) as exc:
        logger.warning("Failed to fetch camera slices for %d: %s", parent_id, exc)
        return 1, []


def _load_initial_system_config(db_conn: Any, manager: VisionWorkerManager) -> None:
    if db_conn is None:
        return
    lock = getattr(db_conn, "_lock", None) or threading.Lock()
    try:
        with lock, db_conn.cursor() as cur:
            cur.execute(
                "SELECT config_key, config_value FROM system_config WHERE config_key IN ('ai_engine', 'camera_streaming')"
            )
            for row in cur.fetchall() or []:
                key = row.get("config_key")
                raw_val = row.get("config_value")
                if not raw_val:
                    continue
                parsed = json.loads(raw_val) if isinstance(raw_val, str) else raw_val
                if key == "ai_engine" and isinstance(parsed, dict):
                    manager.apply_ai_config(parsed)
                elif key == "camera_streaming" and isinstance(parsed, dict):
                    manager.apply_streaming_config(parsed)
    except (pymysql.MySQLError, json.JSONDecodeError, OSError, ValueError, TypeError) as exc:
        logger.warning("Could not load initial system_config in AI worker: %s", exc)


def listen_camera_changes(
    redis_client: redis.Redis,
    manager: VisionWorkerManager,
    db_conn: Any,
    stop_event: threading.Event,
) -> None:
    """Listen to Redis channels 'camera:changed', 'system:config_changed', and 'recording:status'."""
    pubsub = redis_client.pubsub()
    pubsub.subscribe("camera:changed", "system:config_changed", "recording:status")
    logger.info("Subscribed to channels 'camera:changed', 'system:config_changed', 'recording:status'")

    mediamtx_host = os.getenv("MEDIAMTX_HOST", "mediamtx")
    mediamtx_port = os.getenv("MEDIAMTX_RTSP_PORT", "8554")
    mediamtx_secret = os.getenv("MEDIAMTX_AUTH_SECRET", "mediamtx_internal_token_secret")

    while not stop_event.is_set():
        try:
            msg = pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
            if msg and msg["type"] == "message":
                channel = msg.get("channel")
                if isinstance(channel, bytes):
                    channel = channel.decode("utf-8")
                data = msg["data"]
                if isinstance(data, bytes):
                    data = data.decode("utf-8")
                payload = json.loads(data)

                if channel == "recording:status":
                    manager.on_recording_status(payload)
                    continue

                if channel == "system:config_changed":
                    cfg_root = payload.get("config") if isinstance(payload.get("config"), dict) else payload
                    if isinstance(cfg_root, dict):
                        if isinstance(cfg_root.get("ai_engine"), dict):
                            manager.apply_ai_config(cfg_root["ai_engine"])
                        if isinstance(cfg_root.get("camera_streaming"), dict):
                            manager.apply_streaming_config(cfg_root["camera_streaming"])
                    continue

                cam_id = int(payload.get("camera_id", 0))
                action = payload.get("action")

                if action in ("added", "updated") and cam_id > 0:
                    enabled = payload.get("enabled", True)
                    if not enabled:
                        logger.info("Camera %d disabled, stopping pipeline...", cam_id)
                        manager.remove_camera(cam_id)
                        continue

                    split_count, child_slices = _fetch_camera_slices(db_conn, cam_id)
                    if split_count == 0 and db_conn is not None:
                        manager.remove_camera(cam_id)
                        continue

                    if (
                        action == "updated"
                        and not payload.get("rtsp_url")
                        and not payload.get("rtsp_changed")
                        and cam_id in manager.get_camera_ids()
                    ):
                        if payload.get("slices_changed"):
                            manager.update_camera_slices(cam_id, split_count, child_slices)
                        continue

                    rtsp_url = f"rtsp://internal_reader:{mediamtx_secret}@{mediamtx_host}:{mediamtx_port}/cam{cam_id}"
                    logger.info("Camera %d %s, updating pipeline via MediaMTX...", cam_id, action)
                    manager.add_camera(
                        cam_id,
                        rtsp_url,
                        split_count=max(1, split_count),
                        child_slices=child_slices,
                    )
                elif action == "removed":
                    logger.info("Camera %d removed, stopping pipeline...", cam_id)
                    manager.remove_camera(cam_id)
        except (redis.RedisError, json.JSONDecodeError, ValueError, KeyError, OSError) as exc:
            if stop_event.is_set():
                break
            logger.error("Error processing pubsub event: %s", exc)

    pubsub.unsubscribe("camera:changed", "system:config_changed", "recording:status")
    pubsub.close()


def resolve_and_validate_model_config() -> tuple[str, str]:
    """Resolve and validate MODEL_NAME and MODEL_PATH, rejecting stale YOLOv8 overrides."""
    raw_name = (os.getenv("MODEL_NAME") or "yolo26n").strip()
    model_stem = Path(raw_name).stem.lower()
    if "yolov8" in model_stem:
        raise ValueError(f"Unsupported legacy MODEL_NAME '{raw_name}'; YOLO26n is required")

    default_filename = raw_name if raw_name.endswith((".pt", ".engine", ".onnx")) else f"{raw_name}.pt"
    env_model_path = (os.getenv("MODEL_PATH") or "").strip()
    raw_model_path = env_model_path or os.path.join(os.getenv("MODEL_DIR", "/data/models"), default_filename)
    path_stem = Path(raw_model_path).stem.lower()
    if "yolov8" in path_stem:
        raise ValueError(f"Unsupported legacy MODEL_PATH '{raw_model_path}'; YOLO26n is required")

    if env_model_path and path_stem != model_stem and not path_stem.startswith(f"{model_stem}_"):
        raise ValueError(
            f"Incoherent model configuration: MODEL_NAME='{raw_name}' does not match MODEL_PATH='{raw_model_path}'"
        )

    model_path = resolve_model_path(raw_model_path)
    if not os.path.exists(model_path):
        raise FileNotFoundError(f"MODEL_PATH does not exist: {model_path}")
    return model_stem, model_path


def build_heartbeat_payload(
    model_name: str,
    default_model_path: str,
    manager: Any,
) -> dict[str, Any]:
    """Build the ai:heartbeat Redis payload including TensorRT metadata."""
    detector = manager.detector
    return {
        "ts_ms": int(time.time() * 1000),
        "model": model_name,
        "model_path": getattr(detector, "model_path", default_model_path),
        "engine_path": getattr(detector, "effective_model_path", default_model_path),
        "device": getattr(detector, "device", "unknown"),
        "backend": getattr(detector, "backend_format", "unknown"),
        "precision": getattr(detector, "precision", "fp32"),
        "tensorrt_version": getattr(detector, "tensorrt_version", None),
        "cameras": list(manager.get_camera_ids()),
        "readers_alive": manager.get_reader_health(),
        "consumers_alive": manager.get_consumer_health(),
        "consumer_errors": manager.get_consumer_errors(),
    }


def main() -> None:
    """Start the AI vision worker."""
    assert_prod_secrets()
    logger.info("Starting AI Vision Worker (Spec §8.2)...")

    model_name, model_path = resolve_and_validate_model_config()
    logger.info("Configured AI model: name=%s path=%s", model_name, model_path)
    activity_window_sec = int(os.getenv("ACTIVITY_WINDOW_SEC", "20"))
    ai_fps = float(os.getenv("AI_FPS", "10.0"))
    if activity_window_sec <= 0 or activity_window_sec > 3600:
        raise ValueError("ACTIVITY_WINDOW_SEC must be between 1 and 3600")
    if ai_fps <= 0 or ai_fps > 60:
        raise ValueError("AI_FPS must be between 0.1 and 60")

    r_client: redis.Redis | None = None
    for attempt in range(15):
        try:
            r_client = get_redis_client()
            r_client.ping()
            logger.info("Connected to Redis successfully.")
            break
        except (redis.RedisError, OSError) as exc:
            r_client = None
            if attempt == 14:
                logger.error("Could not connect to Redis after 15 attempts: %s", exc)
                if os.getenv("NODE_ENV", os.getenv("ENV", "production")) == "production":
                    raise
            else:
                logger.warning("Waiting for Redis (attempt %d/15): %s", attempt + 1, exc)
                time.sleep(2)

    db_conn: Any = None
    for attempt in range(15):
        try:
            db_conn = get_mysql_connection()
            logger.info("Connected to MySQL successfully.")
            break
        except (pymysql.MySQLError, OSError) as exc:
            db_conn = None
            if attempt == 14:
                logger.error("Could not connect to MySQL after 15 attempts: %s", exc)
                if os.getenv("NODE_ENV", os.getenv("ENV", "production")) == "production":
                    raise
            else:
                logger.warning("Waiting for MySQL (attempt %d/15): %s", attempt + 1, exc)
                time.sleep(2)

    manager = VisionWorkerManager(
        model_path=model_path,
        redis_client=r_client,
        db_connection=db_conn,
        window_duration_sec=activity_window_sec,
        target_fps=ai_fps,
    )
    logger.info(
        "Detector initialized: backend=%s precision=%s trt_version=%s engine_path=%s device=%s",
        getattr(manager.detector, "backend_format", "unknown"),
        getattr(manager.detector, "precision", "fp32"),
        getattr(manager.detector, "tensorrt_version", None) or "none",
        getattr(manager.detector, "effective_model_path", model_path),
        getattr(manager.detector, "device", "unknown"),
    )
    _load_initial_system_config(db_conn, manager)
    manager.start()

    mediamtx_host = os.getenv("MEDIAMTX_HOST", "mediamtx")
    mediamtx_port = os.getenv("MEDIAMTX_RTSP_PORT", "8554")
    mediamtx_secret = os.getenv("MEDIAMTX_AUTH_SECRET", "mediamtx_internal_token_secret")

    if db_conn is not None:
        try:
            with db_conn.cursor() as cur:
                cur.execute(
                    "SELECT id FROM cameras WHERE enabled = 1 AND archived_at IS NULL AND parent_camera_id IS NULL"
                )
                rows = cur.fetchall()
                for r in rows:
                    c_id = int(r["id"])
                    split_count, child_slices = _fetch_camera_slices(db_conn, c_id)
                    rtsp_url = f"rtsp://internal_reader:{mediamtx_secret}@{mediamtx_host}:{mediamtx_port}/cam{c_id}"
                    manager.add_camera(
                        c_id,
                        rtsp_url,
                        split_count=max(1, split_count),
                        child_slices=child_slices,
                    )
                    logger.info("Registered initial camera %d via MediaMTX stream", c_id)
        except (pymysql.MySQLError, RuntimeError, OSError) as exc:
            logger.error("Failed to load initial cameras from database: %s", exc)

    stop_event = threading.Event()

    def handle_exit(sig: int, _frame: Any) -> None:
        logger.info("Shutdown signal received (%d). Terminating worker...", sig)
        stop_event.set()
        manager.stop()
        sys.exit(0)

    signal.signal(signal.SIGINT, handle_exit)
    signal.signal(signal.SIGTERM, handle_exit)

    if r_client is not None:
        t_cam = threading.Thread(
            target=listen_camera_changes,
            args=(r_client, manager, db_conn, stop_event),
            daemon=True,
            name="cam-listener",
        )
        t_cam.start()

        def heartbeat_loop() -> None:
            while not stop_event.is_set():
                try:
                    payload = json.dumps(build_heartbeat_payload(model_name, model_path, manager))
                    r_client.set("ai:heartbeat", payload, ex=15)
                except (redis.RedisError, OSError) as exc:
                    logger.warning("AI heartbeat publish failed: %s", exc)
                stop_event.wait(5)

        threading.Thread(target=heartbeat_loop, daemon=True, name="ai-heartbeat").start()

    logger.info("AI Vision Worker initialized and ready.")

    try:
        while not stop_event.is_set():
            manager.check_and_restart_dead_pipelines()
            time.sleep(1.0)
    except KeyboardInterrupt:
        handle_exit(signal.SIGINT, None)


if __name__ == "__main__":
    main()
