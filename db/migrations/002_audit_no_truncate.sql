-- 監査ログの追記専用を TRUNCATE にも適用する（001 は UPDATE / DELETE の行トリガのみ）。
-- 追加のみ・後方互換。切り戻し：
--   DROP TRIGGER trg_audit_no_truncate ON audit_events;
--   DELETE FROM schema_migrations WHERE name = '002_audit_no_truncate.sql';  -- 再適用できるようにする
DROP TRIGGER IF EXISTS trg_audit_no_truncate ON audit_events;
CREATE TRIGGER trg_audit_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();
