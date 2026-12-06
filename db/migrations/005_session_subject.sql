-- セッションに Cloudflare Access の利用者ID（検証済み JWT の sub）を保存し、監査記録に本人IDとして残す（承認事項4）。
-- メールアドレスは保存しない（sub はメールではなく、Access の管理画面で本人に対応づけられる）。
-- 追加のみ・後方互換：NULL 許容・既定値なしのため表の書き換えは起きない。NULL は従来どおり本人IDなし。
-- 権限：sas_api は sessions に表単位の INSERT / SELECT を持つため、追加の GRANT は不要。
-- 切り戻し：通常は列を残したままコードだけを戻す（旧コードはこの列を使わない）。
-- 列を消す場合は、必ずコードを戻した後に実行する（新コードは列が無いと、ログイン済みを含む認証付きの全APIが失敗する）：
--   ALTER TABLE sessions DROP COLUMN IF EXISTS subject;
--   DELETE FROM schema_migrations WHERE name = '005_session_subject.sql';  -- 再適用できるようにする
SET LOCAL lock_timeout = '5s';
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS subject text;
