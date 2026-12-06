-- セッションに Access で決まったロールを保存し、ロール単位の認可（監査ログの閲覧など）に使う。
-- 追加のみ・後方互換（NULL は従来どおりアカウントの role で判定する）。
-- NULL 許容・既定値なしのため表の書き換えは起きない。ロック待ちが続かないよう待ち時間を限る。
-- 切り戻し：通常は列を残したままコードだけを戻す（旧コードはこの列を使わない）。
-- 列を消す場合は、必ずコードを戻した後に実行する（新コードは列が無いとログインできない）：
--   ALTER TABLE sessions DROP COLUMN IF EXISTS roles;
--   DELETE FROM schema_migrations WHERE name = '003_session_roles.sql';  -- 再適用できるようにする
SET LOCAL lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS roles text[];
