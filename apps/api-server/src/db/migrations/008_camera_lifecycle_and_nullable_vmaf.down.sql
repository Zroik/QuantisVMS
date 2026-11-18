-- Migration: 008_camera_lifecycle_and_nullable_vmaf.down.sql
ALTER TABLE vmaf_probe_logs
  DROP INDEX idx_vmaf_logs_created_at;

ALTER TABLE ai_detection_events
  DROP INDEX idx_events_detected_at;

UPDATE cameras SET target_vmaf = 85.0 WHERE target_vmaf IS NULL;
UPDATE cameras SET target_vmaf_p25 = 81.0 WHERE target_vmaf_p25 IS NULL;

ALTER TABLE cameras
  DROP INDEX idx_cameras_active_root,
  DROP COLUMN archived_at,
  MODIFY COLUMN target_vmaf FLOAT NOT NULL DEFAULT 85.0,
  MODIFY COLUMN target_vmaf_p25 FLOAT NOT NULL DEFAULT 81.0;
