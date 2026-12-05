#!/usr/bin/env bash
# Spatial Agent Studio — 固定コミットの段階リリース（Staging → 本番）
#
# 使い方: scripts/release.sh <staging|prod> <commit>
#   staging : Staging用checkout（STAGING_DIR）を <commit> にし、Staging DB を migrate して Staging API を再起動
#   prod    : 本番用checkout（RELEASE_DIR）を <commit> へ進め、本番DBをバックアップ・migrate し、
#             本番UIを差し替えて本番API を再起動
# 環境変数:
#   PREVIOUS=<commit>  切り戻し先を明示（状態ファイルが無い初回は必須）
#   ALLOW_UNSTAGED=1   Staging で確認していない commit を本番に出す（緊急時のみ）
#
# Staging と本番は別の checkout を実行するため、staging の実行は本番に影響しない。
# 本番UIは RELEASE_DIR の dist/web を直接配信する。
# RELEASE_DIR で `pnpm build` / `test:e2e` / `ci:local` / `dev` を手で実行しない。
set -euo pipefail

STAGE="${1:-}"
TARGET="${2:-}"
RELEASE_DIR="${RELEASE_DIR:-$HOME/Projects/Business-Project/Spatial-Agent-Studio}"
STAGING_DIR="${STAGING_DIR:-$HOME/.local/share/spatial-agent-studio/staging-app}"
STATE_DIR="${RELEASE_STATE_DIR:-$HOME/.local/state/spatial-agent-studio/release}"

die() { echo "[release] ERROR: $*" >&2; exit 1; }
log() { echo "[release] $*"; }

case "$STAGE" in
  staging) UNIT=spatial-agent-studio.service; DB=spatial_agent_studio_preview; PORT=7450; APP_DIR="$STAGING_DIR" ;;
  prod) UNIT=spatial-agent-studio-prod.service; DB=spatial_agent_studio_prod; PORT=7460; APP_DIR="$RELEASE_DIR" ;;
  *) die "使い方: scripts/release.sh <staging|prod> <commit>" ;;
esac
[ -n "$TARGET" ] || die "commit を指定してください"

# 呼び出し元 shell の設定が接続先・依存・ビルドへ混入しないようにする。
unset NODE_ENV SAS_API_BASE VITE_API_BASE_URL SAS_BUILD_OUT DATABASE_URL \
  PGHOST PGPORT PGUSER PGDATABASE PGSERVICE BACKUP_DIR BACKUP_KEEP

# ---------- 変更前の確認 ----------
[ -e "$APP_DIR/.git" ] || die "$APP_DIR に checkout がありません（docs/deploy.md §2.8 の初回設定）"
if [ "$STAGE" = "staging" ]; then
  [ "$(realpath "$STAGING_DIR")" != "$(realpath "$RELEASE_DIR")" ] || die "STAGING_DIR と RELEASE_DIR は分けてください"
  # unit がこの checkout を実行していなければ、更新しても反映されない。
  UNIT_DIR="$(systemctl --user show -p WorkingDirectory --value "$UNIT")" || die "systemd に接続できません"
  [ "$(realpath -m "$UNIT_DIR")" = "$(realpath "$STAGING_DIR")" ] \
    || die "$UNIT の WorkingDirectory が $STAGING_DIR ではありません"
  UNIT_EXEC="$(systemctl --user show -p ExecStart --value "$UNIT")"
  [[ "$UNIT_EXEC" == *"path=${STAGING_DIR%/}/node_modules/.bin/tsx "* ]] \
    || die "$UNIT の ExecStart が $STAGING_DIR の tsx ではありません"
fi
cd "$APP_DIR"
git fetch --quiet origin
SHA="$(git rev-parse --verify --quiet "${TARGET}^{commit}")" || die "commit が見つかりません: $TARGET"
git merge-base --is-ancestor "$SHA" origin/main || die "origin/main にマージ済みの commit ではありません"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "$APP_DIR に未コミットの変更があります"
[ -z "$(git status --porcelain -- src web-v21 db scripts)" ] || die "src/web-v21/db/scripts に未追跡ファイルがあります"
if [ "$STAGE" = "prod" ]; then
  [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || die "$APP_DIR は main ブランチである必要があります"
  git merge-base --is-ancestor HEAD "$SHA" || die "fast-forward できません（現在 $(git rev-parse HEAD)）"
  PREVIOUS="${PREVIOUS:-$(cat "$STATE_DIR/prod.sha" 2>/dev/null || true)}"
else
  # Staging は専用checkoutを detached HEAD で使う。切り戻し先は最後に成功した commit
  # （失敗後の再実行で失敗した commit を指さないため）。記録が無ければ現在の HEAD。
  PREVIOUS="${PREVIOUS:-$(cat "$STATE_DIR/staging.sha" 2>/dev/null || git rev-parse HEAD)}"
fi
[ -n "$PREVIOUS" ] || die "切り戻し先が不明です。PREVIOUS=<稼働中の main の commit> を指定してください"
PREVIOUS="$(git rev-parse --verify --quiet "${PREVIOUS}^{commit}")" || die "PREVIOUS が不正です"
git merge-base --is-ancestor "$PREVIOUS" origin/main || die "PREVIOUS が origin/main にありません"

if [ "$STAGE" = "prod" ] && [ "${ALLOW_UNSTAGED:-0}" != "1" ]; then
  [ "$(cat "$STATE_DIR/staging.sha" 2>/dev/null || true)" = "$SHA" ] \
    || die "この commit は Staging で確認されていません（先に staging を実行）"
fi
log "stage=$STAGE target=$SHA rollback=$PREVIOUS"

log "バックアップ: $DB"
scripts/backup-db.sh "$DB"

# ---------- ここから変更 ----------
if [ "$STAGE" = "prod" ]; then
  ROLLBACK="git -C $APP_DIR reset --keep $PREVIOUS && (cd $APP_DIR && pnpm install --frozen-lockfile --prod=false)"
else
  ROLLBACK="git -C $APP_DIR checkout --detach $PREVIOUS && (cd $APP_DIR && pnpm install --frozen-lockfile --prod=false)"
fi
SWAPPED=0
on_exit() {
  local code=$?
  [ "$code" -eq 0 ] && return
  local cmd="$ROLLBACK"
  [ "$SWAPPED" = 1 ] && cmd="$cmd && rm -rf $RELEASE_DIR/dist/web && mv $RELEASE_DIR/dist/web.prev $RELEASE_DIR/dist/web"
  echo "[release] 失敗しました（exit=$code）。切り戻し:" >&2
  echo "  $cmd && systemctl --user restart $UNIT" >&2
}
trap on_exit EXIT

if [ "$STAGE" = "prod" ]; then
  git merge --quiet --ff-only "$SHA"
else
  git checkout --quiet --detach "$SHA"
fi
pnpm install --frozen-lockfile --prod=false --silent
[ -x node_modules/.bin/tsx ] || die "tsx がありません（依存の導入に失敗）"

DATABASE_URL="postgresql:///${DB}?host=/var/run/postgresql" pnpm run --silent db:migrate

if [ "$STAGE" = "prod" ]; then
  log "本番UIを別ディレクトリへビルド（同一オリジンAPI）"
  rm -rf dist/web.next
  SAS_BUILD_OUT="$RELEASE_DIR/dist/web.next" pnpm run --silent build
  grep -q "sas-commit\" content=\"$(git rev-parse --short HEAD)\"" dist/web.next/index.html \
    || die "ビルド物の sas-commit が一致しません"
  rm -rf dist/web.prev
  mv dist/web dist/web.prev
  SWAPPED=1
  mv dist/web.next dist/web
fi

systemctl --user restart "$UNIT"
HEALTH=""
for _ in $(seq 1 30); do
  HEALTH="$(curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health" 2>/dev/null || true)"
  [[ "$HEALTH" == *'"ok":true'* ]] && break
  sleep 1
done
[[ "$HEALTH" == *'"ok":true'* ]] || die "health が回復しません"
log "health: $HEALTH"
# 応答したプロセスが対象 commit を読み込んでいることを確認する（再起動漏れ・別プロセスの検出）。
SHORT="$(git rev-parse --short "$SHA")"
[[ "$HEALTH" == *"\"commit\":\"${SHORT}\""* ]] || die "health の commit が ${SHORT} と一致しません"
log "稼働 commit: $SHORT"

VERIFY="$(DATABASE_URL="postgresql:///${DB}?host=/var/run/postgresql" pnpm run --silent db:verify)" \
  || die "監査ハッシュ連鎖の検証に失敗しました"
[[ "$VERIFY" == *'"ok": true'* ]] || die "監査ハッシュ連鎖の検証に失敗しました"
log "監査ハッシュ連鎖: OK"

if [ "$STAGE" = "prod" ]; then
  PAGE="$(curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/")"
  [[ "$PAGE" == *"sas-commit\" content=\"${SHORT}\""* ]] || die "配信中のUIの sas-commit が ${SHORT} と一致しません"
  log "配信UI commit: $SHORT"
fi

mkdir -p "$STATE_DIR"
printf '%s\n' "$SHA" >"$STATE_DIR/${STAGE}.sha"
log "完了。切り戻しが必要な場合:"
if [ "$STAGE" = "prod" ]; then
  echo "  $ROLLBACK && rm -rf $RELEASE_DIR/dist/web && mv $RELEASE_DIR/dist/web.prev $RELEASE_DIR/dist/web && systemctl --user restart $UNIT"
else
  echo "  $ROLLBACK && systemctl --user restart $UNIT"
fi
