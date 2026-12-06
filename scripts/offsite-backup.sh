#!/usr/bin/env bash
# 本番の最新バックアップ（DB dump）と監査 CSV を age で暗号化し、Cloudflare R2 へ複製する。
#
# 使い方: scripts/offsite-backup.sh [DB名]（既定: spatial_agent_studio_prod）
#
# - 対象: $BACKUP_DIR/<DB>-*.dump と $AUDIT_OUT_DIR/audit-<DB>-*.csv の最新（.sha256 で検証してから送る）。
# - 暗号化: age の公開鍵（$OFFSITE_RECIPIENTS、既定 ~/.config/spatial-agent-studio/offsite-age.pub）。
#   復号用の秘密鍵はホストに置かない（ホストの外で人が保管する。docs/deploy.md §2.12）。
# - 転送: wrangler の既存ログイン（OAuth）で `r2 object put --remote`。送った後に取り戻して一致を確かめる。
#   API トークン系の環境変数は外して呼ぶ（別ツール用の値で失敗しないように）。
# - 置き場所: <bucket>/db/<名前>.<送信時刻（ナノ秒まで）>.age、<bucket>/audit/<名前>.<送信時刻>.age。送信時刻を付けるのは、
#   確認に失敗して送り直すときにロック中の同じキーへ上書きしないため。保持と削除禁止は R2 のライフサイクルと
#   バケットロックで行う（このスクリプトはリモートを消さない）。
# - 同じ内容は送り直さない（$STATE_DIR/offsite-<DB>-<種類>.sha256 に送った元ファイルの sha256 を記録）。
# - 結果: $STATE_DIR/offsite-<DB>.txt の1行目に「時刻 OK|NG|RUNNING 詳細」（ops-status.sh が確認）。
# 失敗時は非0で終了する（unit の ExecStopPost が GitHub Issue で通知する）。
set -euo pipefail
umask 077

DB="${1:-spatial_agent_studio_prod}"
BUCKET="${OFFSITE_BUCKET:-sas-offsite-backups}"
RECIPIENTS="${OFFSITE_RECIPIENTS:-$HOME/.config/spatial-agent-studio/offsite-age.pub}"
BACKUP_DIR="${BACKUP_DIR:-$HOME/.local/share/spatial-agent-studio/backups}"
AUDIT_DIR="${AUDIT_OUT_DIR:-$HOME/.local/share/spatial-agent-studio/audit-exports}"
STATE_DIR="${OFFSITE_STATE_DIR:-$HOME/.local/state/spatial-agent-studio}"
WRANGLER="${WRANGLER_BIN:-wrangler}"
AGE="${AGE_BIN:-age}"
STATE_FILE="$STATE_DIR/offsite-${DB}.txt"

log() { echo "[offsite] $*"; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
state() { printf '%s %s %s\n' "$(now)" "$1" "$2" >"$STATE_FILE"; }
fail() {
  echo "[offsite] NG: $*" >&2
  state NG "$*"
  exit 1
}

case "$DB" in
  spatial_agent_studio_prod | spatial_agent_studio_preview) ;;
  *) echo "[offsite] 対象外の DB です: $DB" >&2; exit 2 ;;
esac
case "$BUCKET" in
  *[!a-z0-9-]* | '' | -*) echo "[offsite] バケット名が不正です" >&2; exit 2 ;;
esac

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
state RUNNING "開始"
# 想定外のエラー（set -e）で終わっても、状態を RUNNING のまま残さない。
finished=0
WORK=""
on_exit() {
  local rc=$?
  [ -z "$WORK" ] || rm -rf "$WORK"
  if [ "$finished" != 1 ] && [ "$rc" -ne 0 ] && grep -q ' RUNNING ' "$STATE_FILE" 2>/dev/null; then
    state NG "想定外の失敗で終了しました（rc=$rc）"
  fi
}
trap on_exit EXIT

# 公開鍵（age1...）だけを受け付ける。秘密鍵が置かれていたら止める（ホストに残してはいけない）。
[ -f "$RECIPIENTS" ] || fail "公開鍵ファイルがありません: $RECIPIENTS"
if grep -q 'AGE-SECRET-KEY' "$RECIPIENTS"; then
  fail "公開鍵ファイルに秘密鍵が含まれています（ホストの外へ移してください）: $RECIPIENTS"
fi
grep -Eq '^age1[0-9a-z]{58}$' "$RECIPIENTS" || fail "公開鍵（age1...）が見つかりません: $RECIPIENTS"
if grep -Ev '^(age1[0-9a-z]{58}|#.*|)$' "$RECIPIENTS" | grep -q .; then
  fail "公開鍵ファイルに解釈できない行があります: $RECIPIENTS"
fi

# 方針として、復号用の秘密鍵は設定ディレクトリに置かない（置かれていたら止める）。
if grep -rlsq 'AGE-SECRET-KEY-' "$(dirname "$RECIPIENTS")"; then
  fail "設定ディレクトリに age の秘密鍵があります（ホストの外へ移して消してください）: $(dirname "$RECIPIENTS")"
fi

WORK="$(mktemp -d)"

# wrangler は既存ログイン（OAuth）を使う。トークン系の環境変数があるとそちらが優先されるため外す。
# wrangler は作業ディレクトリの .env も読むため、空の一時ディレクトリで実行する。
wr() {
  (cd "$WORK" && env -u CLOUDFLARE_API_TOKEN -u CF_API_TOKEN -u CLOUDFLARE_API_KEY -u CLOUDFLARE_EMAIL \
    WRANGLER_SEND_METRICS=false timeout 120 "$WRANGLER" "$@")
}

# 完了した（空でない .sha256 がある）最新のファイル。
latest() {
  find "$1" -maxdepth 1 -type f -name "$2" -printf '%T@ %p\n' 2>/dev/null |
    sort -n | cut -d' ' -f2- |
    while IFS= read -r f; do if [ -s "$f.sha256" ]; then printf '%s\n' "$f"; fi; done |
    tail -n 1
}

sent=0
skipped=0
# <種類> <ディレクトリ> <パターン>
replicate() {
  local kind=$1 dir=$2 pattern=$3 src name sum mark key enc back
  [ -d "$dir" ] || fail "$kind のディレクトリがありません: $dir"
  src="$(latest "$dir" "$pattern")"
  [ -n "$src" ] || fail "$kind の元ファイルがありません: $dir/$pattern"
  name="${src##*/}"
  # 作成時の sha256 と一致するものだけを送る（壊れた dump を外へ複製しない）。
  sum="$(awk '{print $1; exit}' "$src.sha256")"
  [ "$(sha256sum "$src" | awk '{print $1}')" = "$sum" ] || fail "$kind の sha256 が一致しません: $name"

  mark="$STATE_DIR/offsite-${DB}-${kind}.sha256"
  if [ -f "$mark" ] && [ "$(cat "$mark")" = "$sum  $name" ]; then
    log "$kind 送信済みのため省略: $name"
    skipped=$((skipped + 1))
    return
  fi

  enc="$WORK/$name.age"
  back="$WORK/$name.check"
  key="$kind/$name.$(date -u +%Y%m%dT%H%M%S%NZ).age"
  "$AGE" -R "$RECIPIENTS" -o "$enc" "$src" || fail "$kind を暗号化できません: $name"
  wr r2 object put "$BUCKET/$key" --file "$enc" --remote \
    --content-type application/octet-stream >/dev/null || fail "$kind を送れません: $key"
  wr r2 object get "$BUCKET/$key" --file "$back" --remote >/dev/null ||
    fail "$kind を取り戻せません（送信後の確認）: $key"
  cmp -s "$enc" "$back" || fail "$kind の送信内容が一致しません: $key"
  printf '%s  %s\n' "$sum" "$name" >"$mark"
  log "$kind ok r2://$BUCKET/$key size=$(stat -c%s "$enc")B"
  sent=$((sent + 1))
}

replicate db "$BACKUP_DIR" "${DB}-*.dump"
replicate audit "$AUDIT_DIR" "audit-${DB}-*.csv"

state OK "bucket=$BUCKET sent=$sent skipped=$skipped"
finished=1
log "ok db=$DB bucket=$BUCKET sent=$sent skipped=$skipped"
