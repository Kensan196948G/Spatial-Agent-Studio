# リリース記録 2026-12-06（承認権限の限定）

## 対象

| 項目 | 値 |
| :-- | :-- |
| PR | #58（認可の変更。ユーザー承認 Y: 2026-12-06） |
| 検証した head | `fe3d1867df7ea8be7b648e7385ed09d3a575f7c2`（`ci/local-verify` success、全8工程） |
| リリース commit | `7cd9fe9a45a973fa455622bb840230aa71d5ce20` |
| 直前の版 | `2754b1f5555b78c894f2fa795fb13f6ea2e78123` |
| migration | なし |

## 変更

Access ログインで承認権限（manager アカウント）が付くのは、現場代理人（`agent`）ロールを持つ利用者だけになった。
`hq` / `it` のみの割当は担当者扱いとなり、承認・却下は 403 になる。反映時点の本番の割当に該当者はいない。

## 検証

- Staging: `scripts/release.sh staging` 成功、監査ハッシュ連鎖 OK、スモーク 8/8 合格。
- 本番: `scripts/release.sh prod` 成功、配信 UI の commit は `7cd9fe9`。
- 本番スモーク: health 200 / デモログイン 401 `DEMO_LOGIN_DISABLED` / Access JWT なし 401 / 未認証 401 / 公開 URL 302（Access）/ unit active・再起動 0 回 / 直近ログにエラーなし。
- 未確認: Access ログイン後の本番画面の目視操作。

## バックアップ

`~/.local/share/spatial-agent-studio/backups/` の次の2件。

- `spatial_agent_studio_preview-20261205T181931Z.dump`
- `spatial_agent_studio_prod-20261205T182014Z.dump`

## 切り戻し

DB 変更はないため、コードを直前の版へ戻して両 API を再起動し、UI は `dist/web.prev` を戻す。
手順は [incident-runbook.md](incident-runbook.md) を参照。

---

# リリース記録 2026-12-06（次の開発ステップ10件）

## 対象

| PR | 内容 | マージ commit |
| :-- | :-- | :-- |
| #60 | 承認結果の区別と保留ボタン、API堅牢化、CI対象の固定（項目 1・2・3・7・8・9・10） | `ee2117a` |
| #61 | Staging の checkout 分離、Staging の監視・バックアップ・監査CSV（項目 4・5・6） | `d11a2af` |

Staging・本番とも `d11a2af`。本番の直前の版は `ee2117a`、その前は `7cd9fe9`。migration はなし。

## 検証

- 両 PR の head で `ci/local-verify` success（全8工程）。
- 独立レビュー: Critical / High なし。#60 の指摘修正は再確認済み。#61 の指摘修正は再レビューなし。
- Staging スモーク 8/8 合格。偽装した `X-Forwarded-For` を送っても、接続元は実クライアントの公開IPと判定された。
- 本番: health 200（commit 一致）/ デモログイン・JWT なし・未認証は 401 / 公開 URL 302（Access）/ unit 3件 active・再起動 0 回 / 監査連鎖 OK。
- Staging の health / backup / audit-export は手動で1回ずつ成功し、timer を有効化した（定時実行は未確認）。
- 未確認: Access ログイン後の本番画面の目視操作、Chromium 以外のブラウザ。

## 構成の変更（このホスト）

- Staging API は `~/.local/share/spatial-agent-studio/staging-app` を実行する。変更前の unit は
  `~/.local/state/spatial-agent-studio/unit-backup-20261206/` に保存した。

## 切り戻し

`scripts/release.sh` の表示どおり、対象環境の checkout を直前の版へ戻して該当 unit を再起動する。
Staging の分離自体を戻す場合は、保存した unit を書き戻して `daemon-reload` する。

## 残課題

- 本番の監査CSVの定期書き出し（入力されたメールアドレスを含む記録の長期保存。承認事項）
- 監視失敗の通知先
- 承認者個人を監査に残す設計
- ホームのサンプル値の明示または実データ化、文書整合
- `scripts/load-test.mjs` は既定のレート上限に当たる可能性がある

## 第3弾（#63）

- #63 をマージし（main `1e538d4`）、Staging・本番へ反映した。直前版は `d11a2af`。判定は CONDITIONAL GO。migration なし。
- 内容: ホームのグラフの実データ化、保留・停止と他者判断の表示、E2E 追加と高速化、レート制限の IPv6 /64、負荷試験の 429 区別、復元確認・運用状態一覧・依存監査、文書整合。
- `ci/local-verify` success（head `b0be382`、全8工程）。
- 独立レビュー: Critical / High なし。最後の小修正3点（実行中の復元確認の扱い、`ops-status.sh` の接続先固定、一覧に無い承認の表示）は再レビューなし。
- Staging スモーク 8/8 合格。本番: health 200 / 誤ったパスワードのログイン・JWT なし・未認証は 401 / 公開 URL 302 / unit 3件 active・再起動 0 回 / エラーログ 0 / 監査連鎖 OK。
- 新しい timer 3件（復元確認 Staging・本番、依存監査）を導入し、手動で1回ずつ成功。`scripts/ops-status.sh` は NG=0 WARN=0。定時実行は未確認。
- バックアップ: `spatial_agent_studio_preview-20261205T200637Z.dump` / `spatial_agent_studio_prod-20261205T200717Z.dump`。
- 未確認: WebGPU 経路、ダークテーマのグラフ、停止操作中の 409、保留時の再読込失敗（E2E なし）、Access ログイン後の本番画面の目視。
- 切り戻し: checkout を `d11a2af` へ戻し unit を再起動（本番 UI は `dist/web.prev` と入れ替え）。timer は `systemctl --user disable --now`。
- 上の残課題のうち、ホームのサンプル値（実データ化または「デモのみ」表示の対象はグラフ）、文書整合、`load-test.mjs` のレート上限は対応した。

残る承認・判断事項: 本番監査CSVの定期書き出し、監視失敗の通知先、承認者個人を監査に残す設計、実 LLM キー、実データの扱い。

## 第4弾（#65）とリリース宣言

**判定: CONDITIONAL GO**（個人利用MVPとして本番稼働可。下の条件あり。AI はデモ、データはサンプルのみ）

- 対象: main `4e2bc04`（Staging・本番）。直前版 `1e538d4`。migration なし。
- 内容: 承認一覧のページング、保留・停止時の個別状態確認、ホームの模擬通知を監査記録へ置換（監査画面を持たないロールには非表示）、Firefox/WebKit スモーク、書きかけ dump の掃除、API の 4xx/429/5xx 件数、API unit の権限制限、切り戻し訓練の手順。
- `ci/local-verify` success（head `33294f6`、全8工程。マージ後の内容は同一）。ブラウザスモーク 8件成功（担当の実行。CI 対象外）。
- 独立レビュー: Critical / High なし。Medium 1件は修正して E2E を追加（修正分の再レビューなし）。
- Staging スモーク 8/8 合格。
- 切り戻し訓練（2026-12-06、Staging）: `4e2bc04` → `1e538d4` は約3秒で health 復帰、監査連鎖 OK、新UI + 旧API でスモーク 8/8 合格。その後 `4e2bc04` へ復帰。
- unit 権限制限: Staging → 本番の順に適用。Umask 0077 / NoNewPrivs 1 / Seccomp 2、再起動0回。`systemd-analyze security` は 9.8 → 9.1（依然 UNSAFE 判定）。退避先 `~/.local/state/spatial-agent-studio/unit-backup/20261206T084604/`。
- 本番: health 200 / UI 200 / 誤パスワード・JWT なし・未認証は 401 / 公開 URL 302（Access）/ unit 3件 active・再起動0回 / エラーログ0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- バックアップ: `spatial_agent_studio_prod-20261205T234635Z.dump`、`spatial_agent_studio_preview-20261205T234459Z.dump`。
- 切り戻し: 本番 checkout を `1e538d4` へ戻し `dist/web.prev` と入れ替えて再起動。unit は退避した版を書き戻して `daemon-reload`。

### 条件（未確認）
- Access ログイン後の本番画面と認証後の API は未確認（確認には人の OTP ログインが必要）。
- timer の定時実行は、本番バックアップと health のみ確認。Staging バックアップ・監査CSV・依存監査は 12/07 早朝、復元確認は 12/13 が初回。
- WebGPU 経路は未確認（headless は Canvas2D）。

### 残課題
- `/api/audit` は認証のみで全ロールが取得できる（認可モデルの変更は承認事項）。
- 監視失敗の通知先がない。DB 接続ロールが superuser。承認者個人が監査に残らない。本番監査CSVの定期書き出しなし（いずれも承認・判断事項）。
- 承認一覧の再読込と「さらに読み込む」の競合、模擬通知ごとのホーム再描画（Low）。E2E は約9分で上限15分に近づいている。

## 第5弾（#67）

**判定: CONDITIONAL GO**（第4弾の条件を引き継ぐ）

- 対象: main `cc1abb6`（Staging・本番・Preview UI）。直前版 `4e2bc04`。migration なし。
- 内容: 承認一覧の再読込と「さらに読み込む」の競合の解消、模擬通知ごとのホーム再描画の解消、
  E2E の短縮（テスト側だけで演出の待ち時間を縮める。9.0分 → 5.7分）。いずれも UI とテストのみで、API・DB の変更はない。
- `ci/local-verify` success（head `fe1e718`、全8工程、E2E 39件・345.6秒）。追加した回帰テスト2件は、修正前のコードで失敗することを確認した。
- 独立レビュー: Critical / High / Medium なし。Low 4件のうち3件を修正した（修正分の再レビューなし）。
- Staging スモーク 8/8 合格（Preview UI を `cc1abb6` で再配備。デプロイ `ec41c56b`）。
- 本番: health 200（commit 一致）/ UI 200（`sas-commit` 一致）/ 誤パスワード・JWT なし・未認証は 401 / 公開 URL 302（Access）/ unit 3件 active・再起動0回 / エラーログ0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- バックアップ: `spatial_agent_studio_prod-20261206T011440Z.dump`、`spatial_agent_studio_preview-20261206T011324Z.dump`。
- 切り戻し: 本番 checkout を `4e2bc04` へ戻し、`dist/web.prev` と入れ替えて再起動する（release.sh が表示したコマンド）。

### 事象: 本番UIの誤配信（2026-12-06 09:29頃〜10:02 JST）

- 原因: 本番 checkout（RELEASE_DIR = リポジトリ本体）で作業ブランチへ切り替え、E2E とビルドを実行した。本番UIはこの `dist/web` を直接配信するため、開発中のビルド（`f13c89c-dirty`）が配信された。API は再起動しておらず、影響はなかった。
- 影響: 本番 API のログで確認できたアクセスは作業者自身の確認だけで、外部からの読み込みはなかった。DB とデータへの影響もない。
- 対処: checkout を `main`@`4e2bc04` に戻し、release.sh と同じ手順で `dist/web.next` をビルドした。`sas-commit` が `4e2bc04` であることを確かめてから差し替えた。`dist/web.prev` には触れていない。
- 再発防止: 開発・検証は別の worktree で行う（docs/deploy.md §2、release.sh の注記どおり）。作業を始める前に、本番が配信している commit を確認する。

### 残課題
- 承認一覧で区切りが変わる経路（読み込み中に新しい依頼が入る場合）は E2E で通していない（Low）。
- 承認・判断事項は第4弾から変わらない: `/api/audit` の認可、監視失敗の通知先、DB 接続ロールが superuser、承認者個人を監査に残す設計、本番監査CSVの定期書き出し、実 LLM キー、実データの扱い。

## 承認事項1：監査ログの閲覧制限（#69、ユーザー承認 Y: 2026-12-06）

**判定: CONDITIONAL GO**（第4弾の条件を引き継ぐ）

- 対象: main `93f655c`（Staging・本番・Preview UI）。検証した head `c1c20d7` と一致した状態でマージ。直前版 `cc1abb6`。
- 内容: `/api/audit`・`/api/audit/verify` と、`/api/bootstrap`・`/api/dashboard` の最新監査記録、`/api/system/info` の監査検証結果を、現場代理人・本社・IT のロールだけに返す。それ以外は 403 を返し、DENY を記録する（利用者×経路ごとに10分に1件）。
- migration: `003_session_roles.sql`（`sessions.roles text[]`、NULL 許容の列の追加のみ）を Staging・本番に適用した。
- `ci/local-verify` success（head `c1c20d7`、全8工程、API 36件・E2E 39件）。独立レビューは2回。1回目の High 1件・Medium 4件は修正し、2回目は Critical / High なし。
- Staging: スモーク 8/8 合格（Preview UI デプロイ `597349ff`）。デモアカウントで次を確認した。
  - staff：403、manager：200、未認証：401
  - staff の `recent` は 0件
  - DENY は経路ごとに1件
- 本番: health 200（commit 一致）/ UI 200（`sas-commit` 一致）/ 監査APIの未認証は 401 / 誤パスワード・JWT なしは 401 / 公開 URL 302 / `sessions.roles` 列あり / unit 3件 active・再起動0回 / エラーログ0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- 未確認: 本番でのロール別の挙動（確認には Access の OTP ログインが必要）。
- バックアップ: `spatial_agent_studio_prod-20261206T021126Z.dump`、`spatial_agent_studio_preview-20261206T021020Z.dump`。
- 切り戻し: 本番 checkout を `cc1abb6` へ戻し、`dist/web.prev` と入れ替えて再起動する。`sessions.roles` 列は残してよい（旧コードは使わない）。
- 残課題（Low）:
  - 拒否の記録はアカウント単位で間引く。現場担当者は共通アカウントのため、10分以内の別人の拒否はアプリログにだけ残る。
  - ロールの剥奪は、セッションの有効期限（8時間）まで反映されない。
  - Access 利用者が再読込すると、画面のロールが既定に戻る（以前からの挙動）。

## 承認事項2：監視ジョブ失敗の GitHub Issue 通知（#71・#73、ユーザー選択「1 GitHub Issue」）

**判定: CONDITIONAL GO**（第4弾の条件を引き継ぐ）

- 対象: main `cfe24d5`（Staging・本番）。#71（head `8253e19` → `798ca81`）と #73（head `145934d` → `cfe24d5`）は、いずれも検証した head と一致した状態でマージ。直前版 `93f655c`。
- 内容: 監視ジョブ8件（Staging の health・backup・verify-backup・audit-deps・audit-export、本番の health-prod・backup-prod・verify-backup-prod）の `ExecStopPost` から `scripts/notify-github.sh` を呼び、失敗を Issue（ラベル `ops-alert`）で通知する。
  - 回復は最後の失敗から15分後にクローズ、6時間以内の再発は同じ Issue を開き直す。
  - 本文は unit 名・結果の種類・時刻・回数だけ。
- `ci/local-verify` success（`8253e19`・`145934d`）。単体テスト 62件。独立レビューの Medium 2件・Low 3件は修正済み。
- unit 8件を `~/.config/systemd/user` へ導入し daemon-reload（差分は `ExecStopPost` 1行のみ。導入前の unit は退避済み）。
- 実通知テストで検出した不具合と対処:
  - user manager の環境に別ツール用の `GITHUB_TOKEN`（無効）があり、gh がそれを優先して起票に失敗した。
  - #73 で gh 呼び出し時だけトークン系の環境変数を外し、保存済みログインを使うようにした。他ツールの設定は変更していない。
- 実通知テスト（一時 unit `spatial-agent-studio-notify-test.service`、`SAS_ALERT_RECOVER=0`）:
  - 失敗で #72 を起票 → 成功で回復コメント付きで自動クローズ（修正版）。
  - 本番 checkout のスクリプトで失敗 → #72 を開き直し、Staging checkout のスクリプトで成功 → クローズ。Issue は増えていない。
- 本番: health 200（commit 一致）/ UI `sas-commit` 一致 / 誤パスワード・JWT なし・監査APIの未認証は 401 / 公開 URL 302 / unit 3件 active・再起動0回 / エラーログ0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- 切り戻し: unit から `ExecStopPost` 行を外して daemon-reload（または `Environment=SAS_ALERT_DISABLE=1`）。コードは checkout を `93f655c` へ戻す（migration なし）。
- 残課題:
  - ホスト・ネットワーク・systemd user manager の停止は通知できない（外部からの死活監視は未導入）。
  - `environment.d/99-codex-mcp.conf` の `GITHUB_TOKEN` が無効な点は別ツールの設定のため未対応。

## 承認事項3：DB 接続の最小権限化（#75、ユーザー承認「1. Y」: 2026-12-06）

**判定: CONDITIONAL GO**（第4弾の条件を引き継ぐ）

- 対象: main `24b4ff3`（Staging・本番）。検証した head `3bb3959` と一致した状態でマージ。直前版 `cfe24d5`。
- 内容: API の DB 接続を superuser（kensan）から最小権限ロール `sas_api`（パスワードなし・peer 認証）へ切り替えた。
  - 権限は `db/grants/sas_api.sql`（`db:migrate` が毎回適用）。監査ログは参照・追加のみで、更新・削除は権限でも拒否。
  - 既存の `sas_app`（パスワード付き・preview などの DB 所有者）は最小権限にならないため使わず、変更もしていない。
- migration: `004_app_role.sql`（ロールの作成のみ）を Staging・本番に適用し、権限を付与した。
- `ci/local-verify` success（`3bb3959`、全8工程、API 37件・E2E 39件を `sas_api` の権限で実行）。独立レビュー2回、指摘は修正済み。
- PostgreSQL 設定（退避: `~/.local/state/spatial-agent-studio/pg-backup/20261206T131317/`）:
  - `pg_ident.conf` に `sas_api kensan sas_api`、`pg_hba.conf` の `local all all peer` の直前に `sas_api` 用の1行を追加し、`pg_reload_conf()`。設定の誤り 0 件。
  - `sas_api` は Staging・本番 DB に接続でき、それ以外の DB では拒否されることを確認。superuser ではなく、監査ログの UPDATE / DELETE と一時表の作成の権限がないことを確認。
- Staging: env ファイルの `DATABASE_URL`（旧値、パスワードなし）が unit の値より優先されていたため、退避してその行を無効化。unit を差し替えて再起動し、`sas_api` で接続していることを確認。スモーク 8/8 合格、権限エラーなし。
- 本番: unit を差し替えて再起動し、`sas_api` で接続していることを確認。health 200（commit 一致）/ UI `sas-commit` 一致 / 誤パスワード・JWT なし・監査APIの未認証は 401 / 公開 URL 302 / unit 3件 active・再起動0回 / エラーログ・権限エラー 0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- バックアップ: `spatial_agent_studio_prod-20261206T041304Z.dump`、`spatial_agent_studio_preview-20261206T041257Z.dump`。
- 切り戻し（docs/deploy.md §2.11）:
  - API：退避した unit と Staging の env を書き戻して `daemon-reload` → 再起動（kensan の接続に戻る）。
  - PostgreSQL 設定：API を戻した後、退避した `pg_hba.conf`・`pg_ident.conf` を書き戻して `pg_reload_conf()`。
- 未確認: Access でログインした本番画面の操作（OTP ログインが必要）。API の同じ経路は Staging のスモークで確認済み。
- 残課題:
  - 既存の `sas_app`（パスワード付き・preview / test / 開発 DB の所有者）の整理。
  - `sas_api` の接続経路（peer マップ）は CI では検証できない。

## 承認事項4：監査記録の本人ID（#77、ユーザー承認「1. Y」: 2026-12-06）

**判定: CONDITIONAL GO**（第4弾の条件を引き継ぐ）

- 対象: main `5c77828`（Staging・本番）。検証した head `93139c3` と一致した状態でマージ。直前版 `24b4ff3`。
- 内容: Access の利用者は共通アカウントに割り当たるため、人の操作の監査記録（`ACCESS_LOGIN`・`RUN_REQUESTED`・`APPROVED`・`REJECTED`・`DENY`・`LOGOUT`）の末尾に「 / 本人ID: <sub>」を付ける（ユーザー選択「1. 匿名化IDで記録」）。
  - 本人IDは Access の検証済み JWT の `sub`。メールアドレスは保存しない。本人への対応づけは Zero Trust の管理権限が必要（docs/deploy.md §2.9）。
  - 閲覧拒否の間引きを本人IDごとにし、承認・却下のメモで本人IDを偽装できないようにした。本人IDは画面へ返さない。
  - Staging は Access の互換モードのため本人IDを記録しない。
- migration: `005_session_subject.sql`（`sessions.subject`、NULL 許容の列の追加のみ）を Staging・本番に適用。
- `ci/local-verify` success（`93139c3`、全8工程、API 38件・E2E 39件を `sas_api` の権限で実行）。独立レビューは High / Medium なし、Low 5件を修正。
- Staging: スモーク 8/8 合格、権限エラーなし。
- 本番: health 200（commit 一致）/ UI `sas-commit` 一致 / 誤パスワード・Access JWT なし・監査APIの未認証は 401 / 公開 URL 302 / API は `sas_api` で接続 / `sessions.subject` 列あり / unit 3件 active・再起動0回 / エラーログ・権限エラー 0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- 未確認: 本番で Access ログインした実画面と、本人IDが実際に記録されること（OTP ログインが必要）。同じ経路は API テストで確認済み。
- バックアップ: `spatial_agent_studio_prod-20261206T050234Z.dump`、`spatial_agent_studio_preview-20261206T050202Z.dump`。
- 切り戻し: 本番 checkout を `24b4ff3` へ戻して再起動する（release.sh が表示したコマンド）。`sessions.subject` 列は残してよい。
- 残課題: 本人IDは監査ログを閲覧できるロールに見え、追記専用のため消せない（運用上の扱いは docs に記載）。

## 承認事項5：本番監査ログの日次 CSV 保全（#79、ユーザー承認「1. Y」: 2026-12-06）

**判定: CONDITIONAL GO**（第4弾の条件を引き継ぐ）

- 対象: main `692c7b7`（Staging・本番）。検証した head `339f321` と一致した状態でマージ。直前版 `5c77828`。
- 内容: `spatial-agent-studio-audit-export-prod.{service,timer}` を追加し、毎日 03:40（±5分）に本番の監査ログを CSV + sha256 で書き出す（ユーザー選択「1. 本番も日次で書き出す」）。
  - 365世代、保存先 `~/.local/share/spatial-agent-studio/audit-exports`（0700、ファイル 0600）。外部へは複製しない。失敗時は GitHub Issue で通知。
  - `ops-status.sh` が timer と最新ファイルの鮮度（36時間）を確認する。
- migration: なし。
- `ci/local-verify` success（`339f321`、全8工程）。
- 導入: unit 2件を `~/.config/systemd/user` へコピーし、timer を有効化。初回を手動で実行し成功（64行、ディレクトリ 700・ファイル 600、sha256 OK）。次回は 2026-12-07 03:43 頃。
- 本番: health 200（commit 一致）/ UI `sas-commit` 一致 / 誤パスワード・監査APIの未認証は 401 / 公開 URL 302 / unit 3件 active・再起動0回 / エラーログ0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- 切り戻し: `systemctl --user disable --now spatial-agent-studio-audit-export-prod.timer`、unit を削除して daemon-reload。書き出し済みの CSV は手で削除。
- 残課題: 外部への複製（ホスト故障への備え）は対象外。timer の定時実行は翌朝が初回で未確認。

## 承認事項1〜5のまとめ（2026-12-06 時点）

| # | 内容 | PR | 状態 |
| :-- | :-- | :-- | :-- |
| 1 | 監査ログの閲覧を現場代理人・本社・IT に限定 | #69 | 本番反映済み |
| 2 | 監視ジョブの失敗を GitHub Issue で通知 | #71・#73 | 本番反映済み（実通知を確認） |
| 3 | API の DB 接続を最小権限ロール `sas_api` に | #75 | 本番反映済み |
| 4 | 人の操作の監査記録に Access の本人ID | #77 | 本番反映済み |
| 5 | 本番監査ログの日次 CSV 保全 | #79 | 本番反映済み（定時実行は翌朝） |

残る判断事項（今回の対象外）: 実 LLM キー、実データの扱い、既存 `sas_app` ロールの整理、監査CSV・バックアップの外部複製、外部からの死活監視。
本番で Access ログインした実画面での確認（OTP が必要）は未実施。

## リリース宣言に向けた仕上げ（#81）

**判定: CONDITIONAL GO**（総合判定は [release-declaration.md](release-declaration.md)）

- 対象: main `3694a18`（Staging・本番・Preview UI）。検証した head `f728c45` と一致した状態でマージ。直前版 `692c7b7`。
- 内容:
  - Access 利用者がロールを切り替えた後に再読込すると既定ロールへ戻っていた不具合を修正（選んだロールをタブごとに保存し、付与ロールの範囲内だけ引き継ぐ。画面表示のみで、権限はサーバ側のセッションで判定）。
  - E2E 追加：再読込後のロール保持、付与外ロールの拒否、「さらに読み込む」の途中で区切りが変わる経路。
  - リリース宣言の文書、非機能目標の再測定（§6.6）、負荷試験の証跡。
- migration: なし。
- `ci/local-verify` success（`f728c45`、全8工程）。追加テストは修正前のコードで失敗することを確認。Firefox・WebKit スモーク 8件成功。
- 独立レビュー: Critical / High なし。Medium 1件（E2E の待機不足）と Low 5件（ロール保存の開始時点、件数の前提、文書の表現など）を修正。修正分の再レビューはなし。
- 非機能の再測定: Staging API 10並列で p95 9ms・エラー0、a11y 簡易監査 主要3画面 0件（`3694a18` の Preview UI でも 0件）。
- Staging: スモーク 8/8 合格（Preview UI デプロイ `64cbcb71`）。
- 本番: health 200（commit `3694a18`）/ 配信UI `sas-commit` 一致 / 監査APIの未認証・誤パスワード・Access JWT なしは 401 / 公開 URL 302 / unit 3件 active・再起動0回 / エラーログ0 / 監査連鎖 OK / `ops-status.sh` NG=0 WARN=0。
- バックアップ: `spatial_agent_studio_prod-20261206T065225Z.dump`、`spatial_agent_studio_preview-20261206T065058Z.dump`。
- 切り戻し: 本番 checkout を `692c7b7` へ戻し、`dist/web.prev` と入れ替えて再起動する（release.sh が表示したコマンド）。
- 未確認: Access でログインした本番画面（OTP が必要）。

## 外部複製（#83、ユーザー承認「1. Y」: 2026-12-06）

**判定: CONDITIONAL GO**（総合判定は [release-declaration.md](release-declaration.md)）

- 対象: main `228ec4a`（Staging・本番）。検証した head `764b40b` と一致した状態でマージ。直前版 `3694a18`。
- ユーザー選択: 認証「2. 既存 wrangler ログイン」／暗号化「1. age」／保存期間「1. dump 30日・CSV 3年」／対象「1. 本番のみ」／鍵の作成「1. ホストのメモリ上」。
- 内容: `scripts/offsite-backup.sh` と unit `spatial-agent-studio-offsite-prod`（毎日 04:10±5分）。最新の本番 dump と監査 CSV を sha256 で検証し、age で暗号化して R2 へ送る。送信後に取り戻して一致を確認。失敗は GitHub Issue で通知し、`ops-status.sh` が確認する。
- migration: なし。
- `ci/local-verify` success（`764b40b`、全8工程）。単体テスト16件（ロックを模した偽 wrangler と実際の age）。スクリプトに9種類の欠陥を入れ、それぞれテストが失敗することを確認した。
- 独立レビュー: Critical / High なし。Medium 4件（ロック中のキーへの送り直し、RUNNING の残留、鍵をホストで作る手順、wrangler が `.env` を読む）と Low 1件を修正。残りの Low は文書に記載して受容。修正分の再レビューはなし。
- 導入:
  - R2 バケット `sas-offsite-backups` を作成。ライフサイクル（`db/` 31日・`audit/` 1096日で削除）とロック（`db/` 30日・`audit/` 1095日）を設定し、一覧で確認した。
  - age の鍵を `/dev/shm`（tmpfs）で作り、公開鍵だけを `~/.config/spatial-agent-studio/offsite-age.pub` に置いた。
  - unit を導入して初回を手動で実行した（db 37,109B・audit 15,016B を送信、取り戻して一致）。
  - 復元確認: R2 から取り出し、メモリ上で復号した。元の dump・CSV と sha256 が一致し、`pg_restore --list` でテーブルデータ 9件、CSV は 64行。
  - timer を有効化（初回の定時実行は 2026-12-07 04:12 頃）。`ops-status.sh` は NG=0 WARN=0。
- 本番: health の commit `228ec4a`、配信UI の commit も一致、監査連鎖 OK。
- バックアップ: `spatial_agent_studio_prod-20261206T073746Z.dump`。
- 切り戻し: `systemctl --user disable --now spatial-agent-studio-offsite-prod.timer`、unit を削除して daemon-reload。R2 のオブジェクトはロック期間の後にライフサイクルで消える。
- 未完了: 秘密鍵をホストの外へ取り出して保管すること（人の作業）。保管を確認した後に `/dev/shm` の秘密鍵を消す。それまでに再起動すると秘密鍵は失われる（その場合は鍵を作り直し、以後の複製を新しい鍵で暗号化する）。timer の定時実行は未確認。
