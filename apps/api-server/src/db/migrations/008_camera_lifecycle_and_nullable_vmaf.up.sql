-- Migration: 008_camera_lifecycle_and_nullable_vmaf.up.sql
-- Description: Allow nullable per-camera VMAF overrides, soft-archive camera lifecycle, and standalone detected_at index

ALTER TABLE cameras
  MODIFY COLUMN target_vmaf FLOAT NULL DEFAULT NULL,
  MODIFY COLUMN target_vmaf_p25 FLOAT NULL DEFAULT NULL,
  ADD COLUMN archived_at DATETIME(3) NULL DEFAULT NULL AFTER enabled,
  ADD INDEX idx_cameras_active_root (archived_at, parent_camera_id, enabled);

ALTER TABLE ai_detection_events
  ADD INDEX idx_events_detected_at (detected_at);

ALTER TABLE vmaf_probe_logs
  ADD INDEX idx_vmaf_logs_created_at (created_at);
