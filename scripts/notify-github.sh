#!/usr/bin/env bash
# Spatial Agent Studio — 監視ジョブの失敗を GitHub Issue で通知する
#
# 使い方（systemd の ExecStopPost から。先頭の "-" で通知の失敗をジョブの失敗にしない）:
#   ExecStopPost=-/path/to/scripts/notify-github.sh %n
# systemd が渡す $SERVICE_RESULT（success / exit-code / timeout / signal …）で判定する。
#
#   失敗 : 未通知なら Issue を起票する。最近（REOPEN 秒以内）閉じた同じ Issue があれば開き直す。
#          続けて失敗した場合は回数だけ数え、コメントは間隔を倍々に広げる（1時間 → 2時間 → … 最大24時間）。
#   成功 : 最後の失敗から RECOVER 秒以上たっていれば、回復のコメントを付けて閉じる
#          （失敗と成功を短く繰り返す間は閉じない）。開き直すたびに待ち時間を倍にする（最大16倍）。
#
# 公開リポジトリに書かれるため、本文には unit 名・結果の種類・時刻・回数だけを書く。
# ログ・終了コード・ホスト名・接続先・個人情報は書かない（詳細はホストの journalctl で確認する）。
# 限界：ホスト・ネットワーク・systemd の user manager が止まった場合は通知できない。
#       スクリプトは監視対象の checkout 内にあるため、この版より前へ切り戻すと通知も止まる。
#
# 環境変数:
#   SAS_ALERT_REPO      通知先リポジトリ（既定 Kensan196948G/Spatial-Agent-Studio）
#   SAS_ALERT_DISABLE=1 通知しない
#   SAS_ALERT_STATE_DIR 状態の保存先（既定 ~/.local/state/spatial-agent-studio/alerts）
#   SAS_ALERT_COMMENT_INTERVAL 続く失敗の最初のコメント間隔（秒、既定 3600、最小 60）
#   SAS_ALERT_RECOVER   閉じるまでに必要な、最後の失敗からの経過（秒、既定 900）
#   SAS_ALERT_REOPEN    閉じた Issue を開き直す期間（秒、既定 21600）
#   GH_BIN              gh の実行ファイル（既定 ~/.local/bin/gh、無ければ PATH 上の gh）
set -uo pipefail

log() { echo "[notify] $*" >&2; }
num() { [[ "${1:-}" =~ ^(0|[1-9][0-9]{0,11})$ ]]; }

UNIT="${1:-}"
REPO="${SAS_ALERT_REPO:-Kensan196948G/Spatial-Agent-Studio}"
STATE_DIR="${SAS_ALERT_STATE_DIR:-$HOME/.local/state/spatial-agent-studio/alerts}"
INTERVAL="${SAS_ALERT_COMMENT_INTERVAL:-3600}"
RECOVER="${SAS_ALERT_RECOVER:-900}"
REOPEN="${SAS_ALERT_REOPEN:-21600}"
MAX_INTERVAL=86400
LABEL="ops-alert"
RESULT="${SERVICE_RESULT:-}"

[ "${SAS_ALERT_DISABLE:-0}" = "1" ] && exit 0
num "$INTERVAL" || INTERVAL=3600
[ "$INTERVAL" -ge 60 ] || INTERVAL=60
num "$RECOVER" || RECOVER=900
num "$REOPEN" || REOPEN=21600
if [[ ! "$UNIT" =~ ^[A-Za-z0-9@._-]{1,200}$ ]]; then
  log "unit 名が不正です"
  exit 0
fi
if [[ ! "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  log "SAS_ALERT_REPO が不正です"
  exit 0
fi
if [[ ! "$RESULT" =~ ^[a-z-]{1,40}$ ]]; then
  log "SERVICE_RESULT がありません（systemd の ExecStopPost から実行してください）"
  exit 0
fi

GH="${GH_BIN:-$HOME/.local/bin/gh}"
[ -x "$GH" ] || GH="$(command -v gh || true)"
# gh 1回は最大20秒、1回の実行全体で最大60秒（unit の停止タイムアウト 90 秒に収める）。
DEADLINE=$(( $(date +%s) + 60 ))
gh_() {
  local left=$((DEADLINE - $(date +%s)))
  [ "$left" -gt 0 ] || return 124
  [ "$left" -le 20 ] || left=20
  # 認証は gh の保存済みログイン（~/.config/gh）だけを使う。user manager の環境に別用途の
  # GITHUB_TOKEN / GH_TOKEN があると gh はそちらを優先し、無効なら起票できないため外す。
  env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN \
    timeout "$left" "$GH" "$@"
}

mkdir -p "$STATE_DIR"
STATE="$STATE_DIR/$UNIT.state"
TITLE="[監視] $UNIT が失敗"
LABEL_MARK="$STATE_DIR/.label-${REPO//\//__}-$LABEL"
NOW_EPOCH="$(date +%s)"
NOW="$(TZ=Asia/Tokyo date '+%Y-%m-%d %H:%M:%S JST')"

# 状態：repo / issue / first（最初の失敗）/ last（最後の失敗）/ count / commented / comments / closed / reopens
repo="" issue="" first=0 last=0 count=0 commented=0 comments=0 closed=0 reopens=0
if [ -f "$STATE" ]; then
  while IFS='=' read -r k v; do
    case "$k" in
      repo) [ "$v" = "$REPO" ] && repo="$v" ;;
      issue | first | last | count | commented | comments | closed | reopens)
        num "$v" && printf -v "$k" '%s' "$v" ;;
    esac
  done < "$STATE"
  # 通知先が変わった状態は使わない（別リポジトリの同じ番号を操作しない）。
  [ -n "$repo" ] || { issue="" first=0 last=0 count=0 commented=0 comments=0 closed=0 reopens=0; }
  [ "$issue" != "0" ] || issue=""
fi
reset_state() { issue="" first=0 last=0 count=0 commented=0 comments=0 closed=0 reopens=0; }
save() {
  printf 'repo=%s\nissue=%s\nfirst=%s\nlast=%s\ncount=%s\ncommented=%s\ncomments=%s\nclosed=%s\nreopens=%s\n' \
    "$REPO" "$issue" "$first" "$last" "$count" "$commented" "$comments" "$closed" "$reopens" > "$STATE.tmp" \
    && mv "$STATE.tmp" "$STATE"
}

if [ "$RESULT" = "success" ]; then
  [ -n "$issue" ] || exit 0
  # 閉じた後の記録は REOPEN の期間だけ残す（再発時に開き直すため）。
  if [ "$closed" -gt 0 ]; then
    [ $((NOW_EPOCH - closed)) -ge "$REOPEN" ] && rm -f "$STATE"
    exit 0
  fi
  # 短い間隔の再発に備え、まだ閉じない。開き直しを繰り返すほど長く待つ（開閉の通知を増やさない）。
  recover_s=$((RECOVER << (reopens < 4 ? reopens : 4)))
  [ $((NOW_EPOCH - last)) -ge "$recover_s" ] || exit 0
  [ -n "$GH" ] || { log "gh がありません"; exit 0; }
  mins=$(( (NOW_EPOCH - first) / 60 ))
  body="$NOW に回復しました（失敗 ${count} 回、最初の失敗から約 ${mins} 分）。"
  if gh_ issue close "$issue" -R "$REPO" --comment "$body" >/dev/null; then
    closed="$NOW_EPOCH"
    save
    log "回復を通知し #$issue を閉じました"
  else
    log "#$issue を閉じられませんでした（次の成功時に再試行）"
  fi
  exit 0
fi

# ---------- 失敗 ----------
[ -n "$GH" ] || { log "gh がありません"; exit 0; }
detail="結果: ${RESULT}"

# 最近閉じた同じ Issue は開き直す（失敗と回復を繰り返しても Issue を増やさない）。
if [ -n "$issue" ] && [ "$closed" -gt 0 ]; then
  if [ $((NOW_EPOCH - closed)) -lt "$REOPEN" ]; then
    if gh_ issue reopen "$issue" -R "$REPO" --comment "$NOW に再び失敗しました（${detail}）。" >/dev/null; then
      first="$NOW_EPOCH" last="$NOW_EPOCH" count=1 commented="$NOW_EPOCH" comments=0 closed=0
      reopens=$((reopens + 1))
      save
      log "#$issue を開き直しました"
    else
      # 一時的な失敗で新しい Issue を作らない（閉じた Issue との重複を避け、次の失敗時に再試行）。
      save
      log "#$issue を開き直せませんでした（次の失敗時に再試行）"
    fi
    exit 0
  fi
  reset_state
fi

count=$((count + 1))
last="$NOW_EPOCH"
[ "$first" -gt 0 ] || first="$NOW_EPOCH"

# 続く失敗のコメント間隔（倍々、上限あり）。
shift_by=$((comments < 5 ? comments : 5))
wait_s=$((INTERVAL << shift_by))
[ "$wait_s" -le "$MAX_INTERVAL" ] || wait_s="$MAX_INTERVAL"

# 手動で閉じられた Issue には書き足さず、改めて起票する（確認はコメントする時だけ）。
if [ -n "$issue" ] && [ $((NOW_EPOCH - commented)) -ge "$wait_s" ]; then
  if [ "$(gh_ issue view "$issue" -R "$REPO" --json state --jq .state 2>/dev/null || true)" = "CLOSED" ]; then
    issue="" first="$NOW_EPOCH" count=1 commented=0 comments=0
  fi
fi

if [ -z "$issue" ]; then
  # 状態を失っていても、開いたままの同じ Issue があれば使う（検索APIは使わず、完全一致で絞る）。
  issue="$(gh_ issue list -R "$REPO" --state open --label "$LABEL" --limit 100 --json number,title 2>/dev/null \
    | TITLE="$TITLE" jq -r 'map(select(.title == env.TITLE)) | .[0].number // empty' 2>/dev/null || true)"
  { num "$issue" && [ "$issue" != "0" ]; } || issue=""
fi

if [ -z "$issue" ]; then
  if [ ! -f "$LABEL_MARK" ]; then
    # --force は既存のラベルも成功扱いにする。作れたときだけ記録し、失敗したら次回やり直す。
    gh_ label create "$LABEL" -R "$REPO" --force --color B60205 --description "監視ジョブの失敗（自動起票）" >/dev/null 2>&1 \
      && : > "$LABEL_MARK"
  fi
  # バッククォートは Markdown のコード表記（展開しない）
  # shellcheck disable=SC2016
  body="$(printf '監視ジョブ `%s` が失敗しました。\n\n- 時刻: %s\n- %s\n\n詳細はホストで `journalctl --user -u %s -n 50` を確認してください。\n回復するとこの Issue は自動で閉じます（[運用手順](https://github.com/%s/blob/main/docs/production/incident-runbook.md)）。\n\n_scripts/notify-github.sh による自動起票_' \
    "$UNIT" "$NOW" "$detail" "$UNIT" "$REPO")"
  url="$(gh_ issue create -R "$REPO" --title "$TITLE" --label "$LABEL" --body "$body" 2>/dev/null || true)"
  issue="${url##*/}"
  if ! num "$issue" || [ "$issue" = "0" ]; then
    rm -f "$LABEL_MARK" # ラベルが消された場合などに備え、次回は作り直してから起票する
    log "Issue を起票できませんでした（次の失敗時に再試行）"
    exit 0
  fi
  commented="$NOW_EPOCH" comments=0 closed=0 reopens=0
  save
  log "#$issue を起票しました"
  exit 0
fi

# 通知中：回数を数え、コメントは間隔をあける。
if [ $((NOW_EPOCH - commented)) -ge "$wait_s" ]; then
  if gh_ issue comment "$issue" -R "$REPO" --body "$NOW 時点で失敗が続いています（累計 ${count} 回、${detail}）。" >/dev/null; then
    commented="$NOW_EPOCH"
    comments=$((comments + 1))
  else
    log "#$issue へコメントできませんでした"
  fi
fi
save
exit 0
