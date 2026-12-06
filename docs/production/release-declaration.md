# リリース宣言（Spatial Agent Studio 個人利用MVP）

宣言日：2026-12-06
判定：**CONDITIONAL GO**（個人利用MVPとして本番稼働可。下の「条件」と「範囲」の内側で使う）

この文書は、これまでのリリース記録（[2026-11-20](release-record-2026-11-20.md)、[2026-12-05](release-record-2026-12-05.md)、[2026-12-06](release-record-2026-12-06.md)）をまとめた現時点の総合判定です。個々の変更の証跡と切り戻し手順は各リリース記録にあります。

## 1. 対象と範囲

| 項目 | 内容 |
| :-- | :-- |
| 本番 UI | `https://spatial-agent-studio.mirai-dx-platform.com`（Cloudflare Access のメール OTP。未認証は 302） |
| 本番 API | `sas-api-prod`（同一ホストの systemd user unit、DB `spatial_agent_studio_prod`、接続ロール `sas_api`） |
| 版 | main の最新リリース（commit はリリース記録と `/api/health`・画面の `sas-commit` で確認） |
| 利用者 | Access ポリシーとロール割当ファイルに登録した関係者のみ |
| AI | **デモのみ**（画面に `AI: DEMO`）。外部 LLM は未接続。数値は決定的計算エンジンだけが出す |
| データ | **サンプルのみ**。実データ・個人情報は入れない |
| 確定 | 承認・却下は人（manager 相当のロール）だけ。AI 単独では確定できない |

## 2. 受入条件の充足（承認済みの非機能目標に対して）

非機能目標は [nonfunctional-targets.md](nonfunctional-targets.md)（2026-11-20 承認）を正とする。

| 目標 | 実測・根拠（2026-12-06） | 判定 |
| :-- | :-- | :-- |
| 同時10名・API p95 500ms 以内 | [証跡](../progress/evidence/load-test-20261206.json)：`scripts/load-test.mjs` を Staging API に 10並列・15秒・上限15回/秒で実行：225件、p95 9ms、p99 12ms、エラー 0、429 なし | 達成 |
| 可用性：平日 08–18 時 99% | 5分間隔の health 監視（Staging・本番）。失敗は GitHub Issue（`ops-alert`）で通知。ホスト停止そのものは検知できない（§4） | 条件付き |
| RPO 24時間 / RTO 1時間 | 日次バックアップ（14世代、sha256 付き）、毎週の復元確認 timer、切り戻し訓練（約3秒で health 復帰）、R2 への日次の暗号化複製（取り出し・復号・`pg_restore --list` を確認） | 達成 |
| a11y：WCAG 2.1 AA（主要3画面） | `scripts/a11y-audit.mjs`（自動の簡易監査）で主要3画面とも指摘 0件。コントラスト比とスクリーンリーダーの手動監査は未実施 | 条件付き |
| ブラウザ：Chrome / Edge 最新、Safari 17+ | E2E（Chromium）に加え、Firefox・WebKit のスモークを実行。実機の Safari・Edge は未確認 | 条件付き |
| 認証・認可 | Access 必須、ロール割当で制御、未割当は 403 + 監査。監査ログの閲覧は現場代理人・本社・IT のみ。本番では未認証・JWT なし・誤パスワードが 401、公開 URL が 302 を確認。Access でログインした本番画面は未確認（§3） | 達成（実画面は条件付き） |
| 監査 | 追記専用（DB トリガ + `sas_api` に UPDATE / DELETE 権限なし）、ハッシュ連鎖、本人ID（Access の `sub`）、本番は日次 CSV + sha256 を365世代保存 | 達成 |
| 秘密情報 | env ファイル 0600・リポジトリ外、`secret-scan` 0件 | 達成 |
| 最小権限 | API は `sas_api`（superuser でない、パスワードなし・peer 認証）、unit は NoNewPrivileges・UMask 0077・SUID 禁止など | 達成 |
| 品質ゲート | すべての変更は `ci/local-verify`（全8工程：format・typecheck・lint・unit・API・E2E（ビルドを含む）・secret-scan・依存監査（high 以上））success の head を固定してマージ | 達成 |

## 3. 条件（未確認のもの）

1. Access でログインした本番画面の目視と、本番の監査記録に本人IDが残ること（確認には人のメール OTP ログインが必要。同じ経路は API テスト・E2E で確認済み）。
2. timer の定時実行のうち、Staging バックアップ・監査 CSV（Staging・本番）・依存監査は 2026-12-07 早朝、復元確認は 2026-12-13 が初回（いずれも手動実行では成功済み）。
3. 実機の Safari・Edge、WebGPU 経路（headless は Canvas2D）、a11y の手動監査。

## 4. 既知の制約（受容して運用する）

- 単一ホスト：API・DB が同じホストにある。バックアップと監査 CSV は毎日 R2（`sas-offsite-backups`、age で暗号化）へ複製する（#83、2026-12-06）。復号用の秘密鍵はホストの外で保管する（[deploy.md §2.12](../deploy.md)）。
- ホスト・ネットワーク・systemd user manager の停止は通知されない（外部からの死活監視は未導入）。
- Preview の `*.pages.dev` 直URLは Access の対象外（[pages-dev-exposure.md](../security/pages-dev-exposure.md)）。本番の `spatial-agent-studio.pages.dev` は本番ドメイン（Access 配下）への 302 リダイレクトだけでアプリを配信しない（[pages-dev-acceptance.md](pages-dev-acceptance.md)）。本番 API は Access JWT を必須にし、デモログインを無効にしている（2026-12-06 確認）。
- ロールの剥奪は、発行済みセッションの有効期限（8時間）まで反映されない。
- 現場担当者などの共通アカウントは、監査では本人ID（`sub`）で区別する。本人への対応づけには Zero Trust の管理権限が必要。

## 5. 判断待ちの事項（この宣言の範囲外）

| # | 事項 | 必要な判断 |
| :-: | :-- | :-- |
| 1 | 実 LLM の接続 | API キーの用意、費用上限、送信してよいデータの範囲 |
| 2 | 実データの投入 | 匿名化・保存期間・アクセス権の合意（P3） |
| 3 | ~~バックアップ・監査 CSV の外部複製~~ | **対応済み**（#83、ユーザー承認 2026-12-06：R2・age・db 30日／CSV 3年・本番のみ） |
| 4 | 外部からの死活監視 | 監視サービスと通知先 |
| 5 | 既存ロール `sas_app` の整理 | preview / test / 開発 DB の所有者を変えるか、残すか |

## 6. 切り戻し

- コード：本番 checkout を直前の commit に戻し、`dist/web.prev` と入れ替えて API を再起動する（`scripts/release.sh` が表示するコマンド。手順は [deploy.md](../deploy.md)）。
- DB：migration は追加のみ（列・ロールの追加）。旧コードはそのまま動くため、戻す必要はない。
- 障害時の手順は [incident-runbook.md](incident-runbook.md)。
