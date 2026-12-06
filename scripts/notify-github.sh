#!/usr/bin/env bash
# Spatial Agent Studio — 監視ジョブの失敗を GitHub Issue で通知する
#
# 使い方（systemd の ExecStopPost から。先頭の "-" で通知の失敗をジョブの失敗にしない）:
#   ExecStopPost=-/path/to/scripts/notify-github.sh %n
# systemd が渡す $SERVICE_RESULT / $EXIT_CODE / $EXIT_STATUS で結果を判定する。
#   失敗 : 未通知なら Issue を起票する。続けて失敗した場合は回数だけ数え、コメントは1時間に1回まで。
#   成功 : 通知中の Issue があれば、回復のコメントを付けて閉じる（通知中でなければ何もしない）。
#
# 公開リポジトリに書かれるため、本文には unit 名・結果・時刻だけを書く。ログ・ホスト名・
# 接続先・個人情報は書かない（詳細はホストの journalctl で確認する）。
#
# 環境変数:
#   SAS_ALERT_REPO      通知先リポジトリ（既定 Kensan196948G/Spatial-Agent-Studio）
#   SAS_ALERT_DISABLE=1 通知しない
#   SAS_ALERT_STATE_DIR 状態の保存先（既定 ~/.local/state/spatial-agent-studio/alerts）
#   SAS_ALERT_COMMENT_INTERVAL 続けて失敗したときのコメント間隔（秒、既定 3600）
#   GH_BIN              gh の実行ファイル（既定 ~/.local/bin/gh、無ければ PATH 上の gh）
set -uo pipefail

UNIT="${1:-}"
REPO="${SAS_ALERT_REPO:-Kensan196948G/Spatial-Agent-Studio}"
STATE_DIR="${SAS_ALERT_STATE_DIR:-$HOME/.local/state/spatial-agent-studio/alerts}"
INTERVAL="${SAS_ALERT_COMMENT_INTERVAL:-3600}"
LABEL="ops-alert"
RESULT="${SERVICE_RESULT:-}"

log() { echo "[notify] $*" >&2; }

[ "${SAS_ALERT_DISABLE:-0}" = "1" ] && exit 0
if [[ ! "$UNIT" =~ ^[A-Za-z0-9@._-]+$ ]]; then
  log "unit 名が不正です: '$UNIT'"
  exit 0
fi
if [ -z "$RESULT" ]; then
  log "SERVICE_RESULT がありません（systemd の ExecStopPost から実行してください）"
  exit 0
fi

GH="${GH_BIN:-$HOME/.local/bin/gh}"
[ -x "$GH" ] || GH="$(command -v gh || true)"
gh_() { timeout 30 "$GH" "$@"; }

mkdir -p "$STATE_DIR"
STATE="$STATE_DIR/$UNIT.state"
TITLE="[監視] $UNIT が失敗"
NOW_EPOCH="$(date +%s)"
NOW="$(TZ=Asia/Tokyo date '+%Y-%m-%d %H:%M:%S JST')"

# 状態ファイル：issue=<番号> first=<epoch> count=<回数> commented=<epoch>
issue="" first="" count=0 commented=0
if [ -f "$STATE" ]; then
  while IFS='=' read -r k v; do
    case "$k" in
      issue) [[ "$v" =~ ^[0-9]+$ ]] && issue="$v" ;;
      first) [[ "$v" =~ ^[0-9]+$ ]] && first="$v" ;;
      count) [[ "$v" =~ ^[0-9]+$ ]] && count="$v" ;;
      commented) [[ "$v" =~ ^[0-9]+$ ]] && commented="$v" ;;
    esac
  done < "$STATE"
fi
save() {
  printf 'issue=%s\nfirst=%s\ncount=%s\ncommented=%s\n' "$issue" "$first" "$count" "$commented" > "$STATE.tmp" \
    && mv "$STATE.tmp" "$STATE"
}

if [ "$RESULT" = "success" ]; then
  [ -n "$issue" ] || exit 0
  [ -n "$GH" ] || { log "gh がありません"; exit 0; }
  mins=$(( (NOW_EPOCH - ${first:-$NOW_EPOCH}) / 60 ))
  body="$NOW に回復しました（失敗 ${count} 回、最初の失敗から約 ${mins} 分）。"
  if gh_ issue close "$issue" -R "$REPO" --comment "$body" >/dev/null; then
    rm -f "$STATE"
    log "回復を通知し #$issue を閉じました"
  else
    log "#$issue を閉じられませんでした（次の成功時に再試行）"
  fi
  exit 0
fi

# ---------- 失敗 ----------
[ -n "$GH" ] || { log "gh がありません"; exit 0; }
count=$((count + 1))
[ -n "$first" ] || first="$NOW_EPOCH"
detail="結果: ${RESULT} / 終了: ${EXIT_CODE:-?} ${EXIT_STATUS:-?}"

# 手動で閉じられた Issue には書き足さず、改めて起票する（確認はコメントする時だけ）。
if [ -n "$issue" ] && [ $((NOW_EPOCH - commented)) -ge "$INTERVAL" ]; then
  if [ "$(gh_ issue view "$issue" -R "$REPO" --json state --jq .state 2>/dev/null || true)" = "CLOSED" ]; then
    issue="" first="$NOW_EPOCH" count=1 commented=0
  fi
fi

if [ -z "$issue" ]; then
  # 状態ファイルを失っていても、開いたままの同じ Issue があれば使う。
  issue="$(gh_ issue list -R "$REPO" --state open --label "$LABEL" --search "in:title \"$TITLE\"" \
    --json number,title --jq "map(select(.title == \"$TITLE\")) | .[0].number // empty" 2>/dev/null || true)"
fi

if [ -z "$issue" ]; then
  gh_ label create "$LABEL" -R "$REPO" --color B60205 --description "監視ジョブの失敗（自動起票）" >/dev/null 2>&1 || true
  # バッククォートは Markdown のコード表記（展開しない）
  # shellcheck disable=SC2016
  body="$(printf '監視ジョブ `%s` が失敗しました。\n\n- 時刻: %s\n- %s\n\n詳細はホストで `journalctl --user -u %s -n 50` を確認してください。\n回復するとこの Issue は自動で閉じます（[運用手順](https://github.com/%s/blob/main/docs/production/incident-runbook.md)）。\n\n_scripts/notify-github.sh による自動起票_' \
    "$UNIT" "$NOW" "$detail" "$UNIT" "$REPO")"
  url="$(gh_ issue create -R "$REPO" --title "$TITLE" --label "$LABEL" --body "$body" 2>/dev/null || true)"
  issue="${url##*/}"
  if [[ ! "$issue" =~ ^[0-9]+$ ]]; then
    log "Issue を起票できませんでした（次の失敗時に再試行）"
    exit 0
  fi
  commented="$NOW_EPOCH"
  save
  log "#$issue を起票しました"
  exit 0
fi

# 通知中：回数を数え、コメントは間隔をあける。
if [ $((NOW_EPOCH - commented)) -ge "$INTERVAL" ]; then
  if gh_ issue comment "$issue" -R "$REPO" --body "$NOW 時点で失敗が続いています（累計 ${count} 回、${detail}）。" >/dev/null; then
    commented="$NOW_EPOCH"
  else
    log "#$issue へコメントできませんでした"
  fi
fi
save
exit 0
