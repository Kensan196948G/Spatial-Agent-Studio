-- API 専用の最小権限ロール sas_api を作る（承認事項3）。
-- 追加のみ・後方互換：ロールを作るだけで、既存の接続（所有者ロール）は変わらない。
-- API が sas_api で接続するのは、unit の DATABASE_URL を切り替えたときから（docs/deploy.md §2.11）。
--
-- 表などへの権限は db/grants/sas_api.sql にまとめ、`db.ts migrate` が毎回（migration の後に）適用する。
-- 復元した DB は `--no-privileges` のため権限が無いが、migrate を流せば付け直される。
--
-- 名前は sas_api（初期構築時の所有者ロール sas_app とは別。sas_app は preview / test などの DB の所有者で、
-- 最小権限にはならないため使わない）。同名ロールが強い権限を持つ場合は db/grants/sas_api.sql の検査で止まる。
-- ロールはクラスタ全体で共有される（同じサーバの他DBにも見える）。パスワードは設定せず、
-- ローカルソケットの peer 認証（pg_ident のマップ）でだけ接続させる。
--
-- 切り戻し：unit の DATABASE_URL を所有者ロールへ戻せば、このロールは使われなくなる（残してよい）。
-- 消す場合は docs/deploy.md §2.11 の手順に従う。
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  CREATE ROLE sas_api LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
EXCEPTION
  -- 既にある（別の DB の migration で作られた、同時に適用された）場合はそのまま使う。
  WHEN duplicate_object OR unique_violation THEN NULL;
END
$$;
