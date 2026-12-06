-- API 専用の最小権限ロール sas_app を用意する（承認事項3）。
-- 追加のみ・後方互換：ロールを作り権限を与えるだけで、既存の接続（所有者ロール）は変わらない。
-- API が sas_app で接続するのは、unit の DATABASE_URL を切り替えたときから（docs/deploy.md §DB接続ロール）。
-- migration・seed・バックアップ・復元確認は、これまでどおり所有者ロールで実行する。
--
-- 権限は API が実際に発行する SQL に合わせる（src/api）。
--   users / sites / site_versions : 参照のみ
--   sessions                      : 参照・追加・削除（ログイン・ログアウト・期限切れの掃除）
--   runs / reports                : 参照・追加
--   approvals                     : 参照・追加・更新（承認・却下。FOR UPDATE も更新権限で足りる）
--   audit_events                  : 参照・追加のみ（更新・削除・TRUNCATE は権限でも拒否。トリガと二重の防御）
--   schema_migrations             : 権限なし
-- 表を追加する migration では、sas_app への GRANT も同じ migration に書くこと。
--
-- ロールはクラスタ全体で共有される（同じサーバの他DBにも見える）。パスワードは設定せず、
-- ローカルソケットの peer 認証（pg_ident のマップ）でだけ接続させる。
--
-- 切り戻し：unit の DATABASE_URL を所有者ロールへ戻せば、このロールは使われなくなる（残してよい）。
-- 消す場合は、使っている全DBで所有者ロールにより次を実行してから DROP ROLE する：
--   REVOKE ALL ON ALL TABLES IN SCHEMA public FROM sas_app;
--   REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM sas_app;
--   REVOKE ALL ON SCHEMA public FROM sas_app;
--   EXECUTE format('REVOKE ALL ON DATABASE %I FROM sas_app', current_database());
--   DELETE FROM schema_migrations WHERE name = '004_app_role.sql';  -- 再適用できるようにする
-- 最後に一度だけ：DROP ROLE sas_app;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sas_app') THEN
    CREATE ROLE sas_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO sas_app', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO sas_app;

GRANT SELECT ON users, sites, site_versions TO sas_app;
GRANT SELECT, INSERT, DELETE ON sessions TO sas_app;
GRANT SELECT, INSERT ON runs, reports TO sas_app;
GRANT SELECT, INSERT, UPDATE ON approvals TO sas_app;
GRANT SELECT, INSERT ON audit_events TO sas_app;
GRANT USAGE ON SEQUENCE audit_events_seq_seq TO sas_app;
