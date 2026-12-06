# インシデント対応手順（本番）

最終更新：2026-12-06
対象：`https://spatial-agent-studio.mirai-dx-platform.com`（WebUI）／API は同一オリジン `/api/*`（`127.0.0.1:7460`）

> サービス操作（systemd）は**人間が実行**する。AIは手順・検証コマンド・証跡収集を担当する。

## 1. 検知

| 経路 | 確認方法 |
| :-- | :-- |
| 外形監視 | `~/\.local/state/spatial-agent-studio/last-health.txt` の FAIL、`journalctl --user -u spatial-agent-studio-health.service` |
| GitHub Issue | ラベル `ops-alert` の自動起票（監視ジョブの失敗。最後の失敗から15分以上たって成功すると自動で閉じる）。`gh issue list -l ops-alert` |
| 利用者申告 | 画面のエラー、ログイン不可 |
| 監査 | 監査ログの異常（DENY/AI_BLOCKED の急増） |
| Cloudflare | ダッシュボードの 5xx / Access 失敗 |

## 2. 初動（5分以内）

```bash
# 状態確認（読み取りのみ）
systemctl --user is-active spatial-agent-studio.service \
  spatial-agent-studio-cloudflared.service \
  spatial-agent-studio-prod.service 2>/dev/null
curl -s --max-time 5 http://127.0.0.1:7450/api/health
curl -s --max-time 5 https://sas-api.mirai-dx-platform.com/api/health
journalctl --user -u spatial-agent-studio.service -n 50 --no-pager
scripts/healthcheck.sh
```

本番 API の確認は `curl -s --max-time 5 http://127.0.0.1:7460/api/health` です。
直近24時間の 4xx / 429 / 5xx の件数は `scripts/ops-status.sh` で確認できます。

判定：
- 本番の API は応答するが画面だけ異常 → メイン checkout の `dist/web` と Access を確認（Staging の画面は Pages）
- APIが落ちている → §3 再起動
- DBエラー → §4 復元

## 3. 再起動

```bash
systemctl --user restart spatial-agent-studio.service
sleep 3
curl -s http://127.0.0.1:7450/api/health
```

本番 API：

```bash
systemctl --user restart spatial-agent-studio-prod.service
curl -s http://127.0.0.1:7460/api/health
```

トンネル：

```bash
systemctl --user restart spatial-agent-studio-cloudflared.service
curl -s https://sas-api.mirai-dx-platform.com/api/health
```

## 4. ロールバック

**本番 WebUI**：本番の画面は Pages ではなく、本番 API がメイン checkout の `dist/web` を配信します。
直前の版は `dist/web.prev` に残っています（`scripts/release.sh` の実行1回分）。

```bash
cd /home/kensan/Projects/Business-Project/Spatial-Agent-Studio
test -f dist/web.prev/index.html && rm -rf dist/web && mv dist/web.prev dist/web
grep -o 'sas-commit" content="[^"]*"' dist/web/index.html
```

**Staging WebUI（Pages `spatial-agent-studio-preview`）**：別の worktree で直前の commit をビルドして再配備します
（[deploy.md §2](../deploy.md)）。

**API（コード）**：`scripts/release.sh` が表示した切り戻しコマンドを実行します（[deploy.md §2.8](../deploy.md)）。
本番の checkout では `git checkout <commit>`（detached HEAD になる）を使いません。手動の場合は次のとおりです。

```bash
cd /home/kensan/Projects/Business-Project/Spatial-Agent-Studio
git reset --keep <直前の正常な main の commit>
env -u NODE_ENV pnpm install --frozen-lockfile --prod=false
systemctl --user restart spatial-agent-studio-prod.service
curl -s http://127.0.0.1:7460/api/health
```

Staging は別の checkout（`~/.local/share/spatial-agent-studio/staging-app`）を実行します。戻す手順と、
戻した後の `staging.sha` の注意は [deploy.md §2.8.1](../deploy.md) を参照してください。

**API unit の権限制限が原因の場合**（起動失敗・EPERM）：退避した unit を書き戻します（[deploy.md §2.10](../deploy.md)）。

**DB**：直近バックアップから復元（破壊的操作のため**人の判断**）。

```bash
LATEST=$(ls -1t ~/.local/share/spatial-agent-studio/backups/*.dump | head -1)
createdb restore_check
/usr/lib/postgresql/16/bin/pg_restore --no-owner --no-privileges -d restore_check "$LATEST"
psql -At -d restore_check -c "select count(*) from audit_events"
# 内容を確認してから切替（本番DBへの上書きは承認必須）
```

## 5. 証跡

| 種別 | 場所 |
| :-- | :-- |
| APIログ | `journalctl --user -u spatial-agent-studio.service` |
| 監査 | 画面の監査ログ／`GET /api/audit`／CSV |
| 外形監視 | `~/.local/state/spatial-agent-studio/last-health.txt` |
| バックアップ | `~/.local/share/spatial-agent-studio/backups/`（sha256付き） |
| 配備 | `<meta name="sas-commit">`／システム設定「配信ビルド」 |

## 6. 事後

1. 時系列（検知・初動・復旧・終了）を記録
2. 原因と再発防止を `docs/progress/progress.md` へ追記
3. 監査ログに「誰が何をしたか」が残っていることを確認
4. 必要ならバックアップ/監視/レート制限の設定を見直す

## 7. 訓練（年1回以上）

- 実施：`systemctl --user restart` → health 200 復帰、所要時間を記録
- 実施：バックアップ復元（scratch DB）→ 行数一致、scratch削除
- 記録：実施日・所要・気づきを `docs/progress/progress.md` に追記
