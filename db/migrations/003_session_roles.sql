-- セッションに Access で決まったロールを保存し、ロール単位の認可（監査ログの閲覧など）に使う。
-- 追加のみ・後方互換（NULL は従来どおりアカウントの role で判定する）。切り戻し：
--   ALTER TABLE sessions DROP COLUMN IF EXISTS roles;
--   DELETE FROM schema_migrations WHERE name = '003_session_roles.sql';  -- 再適用できるようにする
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS roles text[];
