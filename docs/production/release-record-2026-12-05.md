# 本番リリース記録（2026-12-05）

判定：**CONDITIONAL GO**（本番稼働中。下記の残課題あり）

## 1. 配備物

| 項目 | 値 |
| :-- | :-- |
| commit | `2754b1f5555b78c894f2fa795fb13f6ea2e78123`（Staging・本番とも） |
| 手順 | `scripts/release.sh staging` → Staging Pages 配備・スモーク → `scripts/release.sh prod` |
| migration | `002_audit_no_truncate.sql`（追加のみ）を Staging・本番へ適用 |
| 直前の版 | `3767be6`（同日中の1回目）／その前は `d24b71f` |
| バックアップ | 各配備の直前に `backup-db.sh` で取得 |

## 2. 今回の開発ステップ（10件）

| # | 内容 | PR |
| :-: | :-- | :-- |
| 1 | dev 依存の critical 3件・high 2件を解消（`pnpm audit` 0件） | #53 |
| 2 | 失敗していた format チェックを修復 | #53 |
| 3 | `ci:local` に format と依存監査を追加 | #53 |
| 4 | 監査ハッシュ連鎖が並行処理で分岐する欠陥を修正 | #54 |
| 5 | 監査ログの TRUNCATE を禁止 | #54 |
| 6 | API の 4xx 応答・NUL 入力・DB タイムアウト | #54 / #57 |
| 7 | サーバ未対応タスクの「出来形」誤登録と、停止での却下送信を修正 | #56 |
| 8 | 監査表示の混入と「改ざんを検知」の誤警報を修正 | #56 |
| 9 | ホームKPIの固定値上書きとタイマー重複を修正 | #56 |
| 10 | 段階リリーススクリプトと危険な手順書の修正 | #55 |

配備後の確認で、本番構成では API のエラーハンドラがルートに適用されていないことが分かり、#57 で修正して再配備した（以前からの欠陥）。

## 3. 検証（実測）

- 各 PR の head で `ci:local`（format / typecheck / lint / unit / API / E2E / secret-scan / 依存監査）合格
- Staging スモーク 8/8 合格
- 本番（ローカル経路）：health 200、デモログイン 401、JWT なし 401、Origin なし 403、未認証 401、壊れた JSON 400
- 公開経路：本番ドメイン 302（Access）、`pages.dev` 302
- 監査ハッシュ連鎖：両 DB で整合。TRUNCATE 禁止トリガあり
- 未確認：Access ログイン後の本番画面の目視操作（メール OTP が必要）、Chromium 以外のブラウザ

## 4. 残課題

| 項目 | 状態 |
| :-- | :-- |
| hq / it のみの割当でも承認できる | #58（下書き）。認可モデルの変更のため承認待ち。現割当に該当者なし |
| 承認者を個人として監査に残せない | 設計と承認が必要 |
| Staging と本番が同じ checkout を共有 | unit の分離が必要 |
| 監視の失敗通知 | 通知先の決定が必要 |
| 却下・権限なしでも「レポートに登録」と出る通知文、保留ボタン | 未対応 |
| ホームの週次グラフ等はサンプル値 | 未対応 |
| `/api/health` の version・aiMode が固定値 | 未対応 |

## 5. 切り戻し

```bash
cd /home/kensan/Projects/Business-Project/Spatial-Agent-Studio
git reset --keep 3767be60ef202fb94a98cbec960e98a2f88840c8
env -u NODE_ENV pnpm install --frozen-lockfile --prod=false
rm -rf dist/web && mv dist/web.prev dist/web
systemctl --user restart spatial-agent-studio.service spatial-agent-studio-prod.service
```

migration 002 は追加のみのため残してよい。
