#!/usr/bin/env bash
# 最新バックアップの復元確認。
# 使い方: scripts/verify-backup.sh <staging|prod>
#   sha256 の照合 → 一時DBを作成 → pg_restore → 主要テーブルの件数と監査ハッシュ連鎖を検証 → 一時DBを削除。
# 一時DB名はこのスクリプトが決める（sas_restore_check_ + 乱数）。削除対象のDB名は引数や環境変数から受け取らない。
# 元のDB（Staging・本番）には接続しない。結果は状態ファイルに残し、失敗時は非0で終了する。
# ci:local からは呼ばない（週次の systemd timer または手動で実行する）。
set -euo pipefail
umask 077

# 呼び出し元の接続設定を持ち込まない。
for name in $(compgen -e | grep '^PG' || true); do unset "$name"; done
unset DATABASE_URL TEST_DATABASE_URL
# node-pg は接続ユーザーを USER から決めるため、無い環境では補う。
export USER="${USER:-$(id -un)}"

case "${1:-}" in
  staging) ENV_NAME=staging SOURCE_DB=spatial_agent_studio_preview ;;
  prod) ENV_NAME=prod SOURCE_DB=spatial_agent_studio_prod ;;
  *)
    echo "使い方: scripts/verify-backup.sh <staging|prod>" >&2
    exit 2
    ;;
esac

APP_DIR="$(cd "$(dirname "$(realpath "$0")")/.." && pwd)"
BACKUP_DIR="${BACKUP_DIR:-$HOME/.local/share/spatial-agent-studio/backups}"
STATE_DIR="${VERIFY_STATE_DIR:-$HOME/.local/state/spatial-agent-studio}"
STATE_FILE="$STATE_DIR/verify-backup-${ENV_NAME}.txt"
# systemd の PATH では古い node が選ばれるため、nvm の Node 22 があれば優先する。
for dir in "$HOME"/.nvm/versions/node/v22*/bin; do
  if [ -x "$dir/node" ]; then PATH="$dir:$PATH"; fi
done

PG_HOST=/var/run/postgresql
PG_PORT=5432
CONN=(-h "$PG_HOST" -p "$PG_PORT")
PG_BIN=""
TMPDB="sas_restore_check_$(od -An -N8 -tx1 /dev/urandom | tr -d ' \n')"
CREATED=0
STEP=init
DUMP=""
DETAIL=""

die() {
  echo "[verify-backup] ERROR: $*" >&2
  exit 1
}

drop_tmpdb() {
  [ "$CREATED" = 1 ] || return 0
  [[ "$TMPDB" =~ ^sas_restore_check_[0-9a-f]{16}$ ]] || return 1
  "${PG_BIN}dropdb" "${CONN[@]}" --maintenance-db=postgres --if-exists --force "$TMPDB"
}

finish() {
  local code=$?
  trap - EXIT
  trap '' HUP INT TERM
  set +e
  if ! drop_tmpdb; then
    echo "[verify-backup] 一時DBを削除できません: $TMPDB" >&2
    DETAIL="$DETAIL leftover_db=$TMPDB"
    if [ "$code" -eq 0 ]; then
      code=1
      STEP=drop
    fi
  fi
  local result=OK
  [ "$code" -eq 0 ] || result=FAIL
  [ "$code" -eq 0 ] || DETAIL=" step=$STEP$DETAIL"
  mkdir -p "$STATE_DIR"
  printf '%s %s env=%s db=%s dump=%s%s\n' "$(date -Is)" "$result" "$ENV_NAME" "$SOURCE_DB" \
    "${DUMP##*/}" "$DETAIL" >"$STATE_FILE"
  echo "[verify-backup] $result env=$ENV_NAME dump=${DUMP##*/}$DETAIL"
  exit "$code"
}
# 強制終了された場合に前回の OK が残らないようにする。
mkdir -p "$STATE_DIR"
printf '%s RUNNING env=%s db=%s\n' "$(date -Is)" "$ENV_NAME" "$SOURCE_DB" >"$STATE_FILE"
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

STEP=find-dump
# ファイル名の時刻（UTC）順で最新を選ぶ（glob は名前順）。
shopt -s nullglob
dumps=("$BACKUP_DIR/${SOURCE_DB}"-[0-9]*.dump)
shopt -u nullglob
[ "${#dumps[@]}" -gt 0 ] || die "dump がありません: $BACKUP_DIR"
DUMP="${dumps[${#dumps[@]} - 1]}"

STEP=sha256
[ -f "$DUMP.sha256" ] || die "sha256 ファイルがありません"
EXPECTED="$(awk 'NR==1{print $1}' "$DUMP.sha256")"
ACTUAL="$(sha256sum "$DUMP" | awk '{print $1}')"
[ "$EXPECTED" = "$ACTUAL" ] || die "sha256 が一致しません"

STEP=server-version
# backup-db.sh と同じく、サーバと同じメジャー版のクライアントを使う。
SERVER_MAJOR="$(psql -X "${CONN[@]}" -d postgres -At -c 'show server_version' | cut -d. -f1)"
if [ -x "/usr/lib/postgresql/$SERVER_MAJOR/bin/pg_restore" ]; then
  PG_BIN="/usr/lib/postgresql/$SERVER_MAJOR/bin/"
fi

STEP=createdb
# 作成の途中で中断されても削除できるように先に立てる（名前は乱数なので他のDBとは重ならない）。
CREATED=1
"${PG_BIN}createdb" "${CONN[@]}" --maintenance-db=postgres -T template0 "$TMPDB"
# 復元したデータを他のロールから読めないようにする。
"${PG_BIN}psql" -X "${CONN[@]}" -d postgres -v ON_ERROR_STOP=1 -q \
  -c "REVOKE CONNECT ON DATABASE $TMPDB FROM PUBLIC"

STEP=restore
"${PG_BIN}pg_restore" "${CONN[@]}" --no-owner --no-privileges --exit-on-error -d "$TMPDB" "$DUMP"

STEP=counts
for table in users sites site_versions runs approvals reports audit_events schema_migrations; do
  count="$("${PG_BIN}psql" -X "${CONN[@]}" -d "$TMPDB" -v ON_ERROR_STOP=1 -At \
    -c "SELECT count(*) FROM public.$table")"
  DETAIL="$DETAIL $table=$count"
  case "$table" in
    users | sites | audit_events | schema_migrations)
      [ "$count" -gt 0 ] || die "$table が空です"
      ;;
  esac
done

STEP=audit-chain
cd "$APP_DIR"
VERIFY="$(DATABASE_URL="postgresql:///${TMPDB}?host=${PG_HOST}&port=${PG_PORT}" \
  node_modules/.bin/tsx scripts/db.ts verify)" || die "db verify が失敗しました"
[[ "$VERIFY" == *"\"database\": \"$TMPDB\""* ]] || die "一時DB以外を検証した可能性があります"
[[ "$VERIFY" == *'"ok": true'* ]] || die "監査ハッシュ連鎖の検証に失敗しました"
DETAIL="$DETAIL audit_chain=ok"

STEP=app-grants
# 復元は --no-privileges のため、API のロール sas_api の権限は migrate（db/grants）で付け直す。
# 付け直した後に sas_api の権限で読めること・監査ログを書き換えられないことを確かめる。
DATABASE_URL="postgresql:///${TMPDB}?host=${PG_HOST}&port=${PG_PORT}" \
  node_modules/.bin/tsx scripts/db.ts grants > /dev/null || die "sas_api の権限を付けられませんでした"
GRANT_CHECK="$("${PG_BIN}psql" -X "${CONN[@]}" -d "$TMPDB" -v ON_ERROR_STOP=1 -qAt <<'SQL'
SET ROLE sas_api;
SELECT count(*) > 0 FROM audit_events;
SELECT has_table_privilege('audit_events', 'UPDATE') OR has_table_privilege('audit_events', 'DELETE');
SQL
)" || die "sas_api の権限で読めません"
[ "$GRANT_CHECK" = "$(printf 't\nf')" ] || die "sas_api の権限が想定と違います"
DETAIL="$DETAIL app_grants=ok"
STEP="done"
