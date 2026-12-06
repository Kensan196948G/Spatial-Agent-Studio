-- API の最小権限ロール sas_api への権限（何度流しても同じ結果になる）。
-- `tsx scripts/db.ts migrate`（release.sh・test DB の reset）が migration の後に毎回適用する。
-- 一度すべて外してから付け直すので、ここに書いた権限だけが残る（1つのトランザクションで適用）。
--
-- 権限は API が実際に発行する SQL に合わせる（src/api）。
--   users / sites / site_versions : 参照のみ
--   sessions                      : 参照・追加・削除（ログイン・ログアウト・期限切れの掃除）
--   runs / reports                : 参照・追加
--   approvals                     : 参照・追加、更新は status / decided_by / decided_at だけ（承認・却下）
--   audit_events                  : 参照・追加のみ（更新・削除・TRUNCATE は権限でも拒否。トリガと二重の防御）
--   schema_migrations             : 権限なし
-- 表を追加したら、ここにも権限を書く。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sas_api') THEN
    RAISE EXCEPTION 'role sas_api がありません（migration 004 を先に適用してください）';
  END IF;
  -- 同名の既存ロールが強い権限を持っていたら、最小権限にならないので止める。
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = 'sas_api'
       AND (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
  ) OR EXISTS (
    SELECT 1 FROM pg_database
     WHERE datname = current_database() AND datdba = (SELECT oid FROM pg_roles WHERE rolname = 'sas_api')
  ) OR EXISTS (
    SELECT 1 FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = 'sas_api')
  ) OR EXISTS (
    SELECT 1 FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = 'sas_api')
  ) OR EXISTS (
    SELECT 1 FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = 'sas_api')
  ) THEN
    RAISE EXCEPTION 'role sas_api が最小権限ではありません（特権・DB や表の所有・他ロールへの所属のいずれかがある）';
  END IF;
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM sas_api', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO sas_api', current_database());
  -- 一時表は使わない。所有者（superuser）以外に作らせない。
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM sas_api;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM sas_api;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM sas_api;

GRANT USAGE ON SCHEMA public TO sas_api;
GRANT SELECT ON users, sites, site_versions TO sas_api;
GRANT SELECT, INSERT, DELETE ON sessions TO sas_api;
GRANT SELECT, INSERT ON runs, reports TO sas_api;
GRANT SELECT, INSERT ON approvals TO sas_api;
GRANT UPDATE (status, decided_by, decided_at) ON approvals TO sas_api;
GRANT SELECT, INSERT ON audit_events TO sas_api;
GRANT USAGE ON SEQUENCE audit_events_seq_seq TO sas_api;
