-- 監査ログの追記専用を TRUNCATE にも適用する（001 は UPDATE / DELETE の行トリガのみ）。
-- 追加のみ・後方互換。切り戻しは DROP TRIGGER trg_audit_no_truncate ON audit_events;
DROP TRIGGER IF EXISTS trg_audit_no_truncate ON audit_events;
CREATE TRIGGER trg_audit_no_truncate
  BEFORE TRUNCATE ON audit_events
  FOR EACH STATEMENT EXECUTE FUNCTION audit_events_append_only();
