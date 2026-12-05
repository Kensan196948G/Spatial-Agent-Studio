#!/usr/bin/env bash
# 依存の脆弱性監査（週次）。Staging 専用 clone で `pnpm audit --audit-level=high` を実行する。
# 使い方: scripts/audit-deps.sh
# 状態ファイルの2列目: OK（high/critical なし） / VULNERABLE（脆弱性あり） /
#                      FETCH_FAILED（取得失敗：ネットワーク等。脆弱性の有無は不明）
# 終了コード: 0 / 1 / 2（上の順）。依存は変更しない（install・--fix はしない）。
# RUNNING は実行中、または途中で打ち切られた状態。
set -euo pipefail
umask 077

APP_DIR="${AUDIT_APP_DIR:-$HOME/.local/share/spatial-agent-studio/staging-app}"
MAIN_DIR="$HOME/Projects/Business-Project/Spatial-Agent-Studio"
STATE_DIR="${AUDIT_STATE_DIR:-$HOME/.local/state/spatial-agent-studio}"
STATE_FILE="$STATE_DIR/audit-deps.txt"
# systemd の PATH では古い node が選ばれるため、nvm の Node 22 があれば優先する。
for dir in "$HOME"/.nvm/versions/node/v22*/bin; do
  if [ -x "$dir/node" ]; then PATH="$dir:$PATH"; fi
done

record() { # <状態> <詳細>
  mkdir -p "$STATE_DIR"
  printf '%s %s %s\n' "$(date -Is)" "$1" "$2" >"$STATE_FILE"
  echo "[audit-deps] $1 $2"
}
fail_fetch() {
  record FETCH_FAILED "$1"
  exit 2
}

if [ "$(realpath -m "$APP_DIR")" = "$(realpath -m "$MAIN_DIR")" ]; then
  echo "[audit-deps] ERROR: 本番の checkout では実行しません" >&2
  exit 2
fi
[ -f "$APP_DIR/pnpm-lock.yaml" ] || fail_fetch "reason=no-checkout dir=$APP_DIR"
command -v node >/dev/null || fail_fetch "reason=node-not-found"
command -v pnpm >/dev/null || fail_fetch "reason=pnpm-not-found"
cd "$APP_DIR"

# 途中で打ち切られた場合に前回の OK が残らないようにする。
record RUNNING "started"
INFO="commit=$(git rev-parse --short HEAD 2>/dev/null || echo unknown) node=$(node -v) pnpm=$(pnpm -v)"
CODE=0
REPORT="$(timeout 180 pnpm audit --audit-level=high --json 2>/dev/null)" || CODE=$?

# 終了コードだけでは「脆弱性あり」と「取得失敗」を区別できないため、JSON の件数で判定する。
# node のコードは展開させない。
# shellcheck disable=SC2016
SUMMARY="$(printf '%s' "$REPORT" | node -e '
  const report = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const v = report.metadata.vulnerabilities;
  if (typeof v.high !== "number" || typeof v.critical !== "number") process.exit(1);
  const names = Object.values(report.advisories ?? {})
    .filter((a) => a.severity === "high" || a.severity === "critical")
    .map((a) => a.module_name);
  const packages = names.length ? ` packages=${[...new Set(names)].join(",")}` : "";
  console.log(`${v.high + v.critical} high=${v.high} critical=${v.critical}${packages}`);
' 2>/dev/null)" || fail_fetch "exit=$CODE $INFO"

COUNT="${SUMMARY%% *}"
DETAIL="${SUMMARY#* } $INFO"
if [ "$COUNT" -gt 0 ]; then
  record VULNERABLE "$DETAIL"
  exit 1
fi
[ "$CODE" -eq 0 ] || fail_fetch "exit=$CODE $INFO"
record OK "$DETAIL"
