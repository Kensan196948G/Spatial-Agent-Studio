#!/usr/bin/env bash
# Spatial Agent Studio — 固定コミットの段階リリース（Staging → 本番）
#
# 使い方: scripts/release.sh <staging|prod> <commit>
#   staging : リリース用checkoutを <commit> へ更新し、Staging DB を migrate して Staging API を再起動
#   prod    : 本番DBをバックアップ・migrate し、本番UIをビルドして本番API を再起動
#
# 注意: Staging API と本番API は同じ checkout（RELEASE_DIR）を実行し、本番UIは
# その dist/web を直接配信する。RELEASE_DIR で `pnpm build` / `test:e2e` / `ci:local` /
# `dev` を手で実行しないこと（未リリースのUIが本番に出る）。
set -euo pipefail

STAGE="${1:-}"
TARGET="${2:-}"
RELEASE_DIR="${RELEASE_DIR:-$HOME/Projects/Business-Project/Spatial-Agent-Studio}"
PG_HOST_QUERY="host=/var/run/postgresql"

die() { echo "[release] ERROR: $*" >&2; exit 1; }
log() { echo "[release] $*"; }

case "$STAGE" in
  staging) UNIT=spatial-agent-studio.service; DB=spatial_agent_studio_preview; PORT=7450 ;;
  prod) UNIT=spatial-agent-studio-prod.service; DB=spatial_agent_studio_prod; PORT=7460 ;;
  *) die "使い方: scripts/release.sh <staging|prod> <commit>" ;;
esac
[ -n "$TARGET" ] || die "commit を指定してください"

cd "$RELEASE_DIR"
git fetch --quiet origin
SHA="$(git rev-parse --verify "${TARGET}^{commit}")" || die "commit が見つかりません: $TARGET"
git merge-base --is-ancestor "$SHA" origin/main || die "origin/main にマージ済みの commit ではありません"
[ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] || die "$RELEASE_DIR は main ブランチである必要があります"
[ -z "$(git status --porcelain --untracked-files=no)" ] || die "$RELEASE_DIR に未コミットの変更があります"
PREVIOUS="$(git rev-parse HEAD)"
git merge-base --is-ancestor "$PREVIOUS" "$SHA" || die "fast-forward できません（現在 $PREVIOUS）"
# 本番は Staging 段で checkout が先に進むため、切り戻し先は稼働中UIの commit を使う。
if [ "$STAGE" = "prod" ]; then
  PAGE="$(curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/" || true)"
  LIVE="$(sed -n 's/.*name="sas-commit" content="\([0-9a-f]*\).*/\1/p' <<<"$PAGE" | head -1)"
  if [ -n "$LIVE" ] && git rev-parse --verify --quiet "${LIVE}^{commit}" >/dev/null; then
    PREVIOUS="$(git rev-parse "${LIVE}^{commit}")"
  fi
fi
log "stage=$STAGE target=$SHA previous=$PREVIOUS"

log "バックアップ: $DB"
scripts/backup-db.sh "$DB"

git merge --quiet --ff-only "$SHA"
pnpm install --frozen-lockfile --silent

export DATABASE_URL="postgresql:///${DB}?${PG_HOST_QUERY}"
pnpm run --silent db:migrate

if [ "$STAGE" = "prod" ]; then
  log "本番UIをビルド（同一オリジンAPI）"
  SAS_API_BASE= VITE_API_BASE_URL= pnpm run --silent build
fi

systemctl --user restart "$UNIT"
HEALTH=""
for _ in $(seq 1 30); do
  HEALTH="$(curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health" 2>/dev/null || true)"
  printf '%s' "$HEALTH" | grep -q '"ok":true' && break
  sleep 1
done
printf '%s' "$HEALTH" | grep -q '"ok":true' || die "health が回復しません。下の切り戻しを実行: git -C $RELEASE_DIR reset --keep $PREVIOUS"
log "health: $HEALTH"

VERIFY="$(pnpm run --silent db:verify)" || die "監査ハッシュ連鎖の検証に失敗しました"
grep -q '"ok": true' <<<"$VERIFY" || die "監査ハッシュ連鎖の検証に失敗しました"
log "監査ハッシュ連鎖: OK"

if [ "$STAGE" = "prod" ]; then
  SHORT="$(git rev-parse --short HEAD)"
  PAGE="$(curl -fsS --max-time 5 "http://127.0.0.1:${PORT}/")"
  grep -q "sas-commit\" content=\"${SHORT}\"" <<<"$PAGE" \
    || die "配信中のUIの sas-commit が ${SHORT} と一致しません"
  log "配信UI commit: $SHORT"
fi

log "完了。切り戻し: git -C $RELEASE_DIR reset --keep $PREVIOUS && pnpm -C $RELEASE_DIR install --frozen-lockfile$([ "$STAGE" = prod ] && echo " && pnpm -C $RELEASE_DIR build") && systemctl --user restart $UNIT"
