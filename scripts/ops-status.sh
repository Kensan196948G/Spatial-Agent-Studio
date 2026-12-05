#!/usr/bin/env bash
# 運用状態の一覧（読み取り専用・ローカルのみ。外部送信しない。API には公開しない）。
# 使い方: scripts/ops-status.sh
# 終了コード: NG が1件でもあれば 1。WARN（後から追加したジョブの未導入・未実行）だけなら 0。
# 鮮度の基準: health 15分 / バックアップ・監査書き出し 36時間 / 復元確認・依存監査 8日。
set -uo pipefail

STATE_DIR="${OPS_STATE_DIR:-$HOME/.local/state/spatial-agent-studio}"
DATA_DIR="${OPS_DATA_DIR:-$HOME/.local/share/spatial-agent-studio}"
FAILED=0
WARNED=0

ok() { printf '  OK   %s\n' "$*"; }
ng() {
  printf '  NG   %s\n' "$*"
  FAILED=$((FAILED + 1))
}
warn() {
  printf '  WARN %s\n' "$*"
  WARNED=$((WARNED + 1))
}
prop() { systemctl --user show -p "$2" --value "$1" 2>/dev/null; }
age_seconds() { echo $(($(date +%s) - $(stat -c %Y "$1"))); }
is_number() { [[ "$1" =~ ^-?[0-9]+$ ]]; }
human() {
  if [ "$1" -ge 172800 ]; then
    echo "$(($1 / 86400))日"
  elif [ "$1" -ge 3600 ]; then
    echo "$(($1 / 3600))時間"
  else
    echo "$(($1 / 60))分"
  fi
}

# 後から追加したジョブは、未導入を WARN にする。
missing() {
  case "$1" in
    spatial-agent-studio-verify-backup* | spatial-agent-studio-audit-deps*) warn "$1 未導入" ;;
    *) ng "$1 未導入" ;;
  esac
}

echo "== services / timers =="
if ! systemctl --user show-environment >/dev/null 2>&1; then
  ng "systemd (user) に接続できません"
else
  for name in "" -prod -cloudflared; do
    unit="spatial-agent-studio${name}.service"
    state="$(prop "$unit" ActiveState)"
    detail="$unit active=$state result=$(prop "$unit" Result)"
    if [ "$state" = active ]; then ok "$detail"; else ng "$detail"; fi
  done
  for job in backup backup-prod audit-export health health-prod verify-backup verify-backup-prod audit-deps; do
    unit="spatial-agent-studio-${job}.service"
    if [ "$(prop "$unit" LoadState)" != loaded ]; then
      missing "$unit"
      continue
    fi
    state="$(prop "$unit" ActiveState)"
    result="$(prop "$unit" Result)"
    last="$(prop "$unit" ExecMainExitTimestamp)"
    detail="$unit result=$result last=${last:-（記録なし）}"
    if [ "$state" = failed ] || [ "$result" != success ]; then ng "$detail"; else ok "$detail"; fi

    timer="spatial-agent-studio-${job}.timer"
    if [ "$(prop "$timer" LoadState)" != loaded ]; then
      missing "$timer"
    elif [ "$(prop "$timer" ActiveState)" != active ]; then
      ng "$timer が停止しています"
    fi
  done
  echo "== 次回・前回の実行 =="
  systemctl --user list-timers --all --no-pager 'spatial-agent-studio*' 2>/dev/null | sed 's/^/  /'
fi

# <表示名> <ファイル> <鮮度の上限秒> <未作成時: ng|warn>
check_state() {
  local label=$1 file=$2 max=$3 absent=$4 line status age
  if [ ! -f "$file" ]; then
    "$absent" "$label 状態ファイルなし: $file"
    return
  fi
  line="$(head -n 1 "$file")"
  status="$(awk '{print $2}' <<<"$line")"
  age="$(age_seconds "$file")"
  if ! is_number "$age"; then
    ng "$label の更新時刻を取得できません: $file"
  elif [ "$status" = RUNNING ] && [ "$age" -le 900 ]; then
    warn "$label 実行中（$(human "$age")前に開始）"
  elif [ "$status" != OK ]; then
    ng "$label $(human "$age")前: $(cut -c1-240 <<<"$line")"
  elif [ "$age" -gt "$max" ]; then
    ng "$label 結果が古い（$(human "$age")前）"
  else
    ok "$label $(human "$age")前"
  fi
}

# <表示名> <ディレクトリ> <ファイル名パターン> <鮮度の上限秒>
check_latest() {
  local label=$1 dir=$2 pattern=$3 max=$4 latest age
  # 完了した出力（空でない .sha256 があるもの）だけを数える。
  latest="$(find "$dir" -maxdepth 1 -type f -name "$pattern" -printf '%T@ %p\n' 2>/dev/null |
    sort -n | cut -d' ' -f2- |
    while IFS= read -r f; do if [ -s "$f.sha256" ]; then printf '%s\n' "$f"; fi; done |
    tail -n 1)"
  if [ -z "$latest" ]; then
    ng "$label がありません: $dir/$pattern"
    return
  fi
  age="$(age_seconds "$latest")"
  if ! is_number "$age"; then
    ng "$label の更新時刻を取得できません: ${latest##*/}"
  elif [ "$age" -gt "$max" ]; then
    ng "$label 経過 $(human "$age"): ${latest##*/}"
  else
    ok "$label 経過 $(human "$age"): ${latest##*/}"
  fi
}

echo "== health =="
check_state "staging health" "$STATE_DIR/last-health.txt" 900 ng
check_state "prod health" "$STATE_DIR/prod/last-health.txt" 900 ng

echo "== backup / audit export =="
check_latest "staging backup" "$DATA_DIR/backups" 'spatial_agent_studio_preview-*.dump' 129600
check_latest "prod backup" "$DATA_DIR/backups" 'spatial_agent_studio_prod-*.dump' 129600
check_latest "staging audit export" "$DATA_DIR/audit-exports" \
  'audit-spatial_agent_studio_preview-*.csv' 129600

echo "== restore check / dependency audit =="
check_state "staging restore check" "$STATE_DIR/verify-backup-staging.txt" 691200 warn
check_state "prod restore check" "$STATE_DIR/verify-backup-prod.txt" 691200 warn
check_state "dependency audit" "$STATE_DIR/audit-deps.txt" 691200 warn

echo "== 復元確認の残骸 =="
# 強制終了などで一時DB（本番データの複製）が残っていないか（読み取りのみ）。
# 呼び出し元の PG* で別のクラスタを見ないよう、verify-backup.sh と同じ接続先に固定する。
if leftovers="$(
  for name in $(compgen -e | grep '^PG' || true); do unset "$name"; done
  psql -X -h /var/run/postgresql -p 5432 -d postgres -At \
    -c "SELECT datname FROM pg_database WHERE datname ~ '^sas_restore_check_'" 2>/dev/null
)"; then
  if [ -z "$leftovers" ]; then
    ok "一時DBの残りはありません"
  elif [ -n "$(find "$STATE_DIR" -maxdepth 1 -name 'verify-backup-*.txt' -mmin -15 \
    -exec grep -l ' RUNNING ' {} + 2>/dev/null)" ]; then
    warn "復元確認の実行中です（一時DB: $(tr '\n' ' ' <<<"$leftovers")）"
  else
    ng "一時DBが残っています（実行中でなければ手動で削除）: $(tr '\n' ' ' <<<"$leftovers")"
  fi
else
  ng "PostgreSQL に接続できません"
fi

echo "== summary: NG=$FAILED WARN=$WARNED =="
[ "$FAILED" -eq 0 ]
