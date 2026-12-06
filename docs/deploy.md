# Cloudflare Preview — 配備・検証・復旧

## 1. 構成

| 層 | 実体 | URL |
| :-- | :-- | :-- |
| WebUI | Cloudflare Pages（静的SPA、Previewプロジェクト） | <https://spatial-agent-studio-preview.pages.dev> |
| API | ローカルFastify（port 7450） + Cloudflare Tunnel | <https://sas-api.mirai-dx-platform.com> |
| DB | ローカルPostgreSQL `spatial_agent_studio_preview` | localhost only |
| 対象コミット | ビルド時に埋め込む（Settings 画面の「配信ビルド」で確認） | — |

- Pagesプロジェクト：`spatial-agent-studio-preview`（production branch: `preview`）
- 直近のデプロイURL：Settings 画面の「配信ビルド」と照合して特定する（`<meta name="sas-commit">` にビルド時のHEADを埋め込み）
- 初回デプロイURL：<https://046f4340.spatial-agent-studio-preview.pages.dev>
- Tunnel：`spatial-agent-studio` / `5290da16-d855-4b5b-9eac-0d2d566bfc39`
- DNS：`sas-api.mirai-dx-platform.com` → `5290da16-....cfargotunnel.com`（proxied）
- 本番環境ではありません。Previewカスタムドメイン（`spatial-agent-studio-preview.mirai-dx-platform.com`）は
  Cloudflare Access（メールOTP）で保護し、**アプリ独自のログイン画面は持ちません**。
  Access通過後にデモアカウントのAPIセッションを自動確立します。ヘッダーの「ログアウト」で
  Accessセッションも終了します（`https://winter-lake-f4c9.cloudflareaccess.com/cdn-cgi/access/logout`）。

## 2. Pagesの配備

```bash
# メイン checkout では実行しない（本番UIの dist/web を上書きするため）。別の worktree で実行する。

# PagesからトンネルAPIを呼ぶためのAPIベースURLを埋め込む
SAS_API_BASE=https://sas-api.mirai-dx-platform.com pnpm run build

npx wrangler pages deploy dist/web \
  --project-name spatial-agent-studio-preview \
  --branch preview \
  --commit-dirty=true \
  --commit-message "Spatial Agent Studio MVP preview"
```

- `web-v21/_headers` がCSP等のヘッダーを付与（`connect-src` にAPI URL）。
- `SAS_API_BASE` が空のビルドは同一オリジンAPI向け（ローカル用）。V2.1 UIの `bridge.js` が meta タグ経由でAPIベースを読みます。
- Pagesのビルド成果物は `dist/web`（V2.1 UI シェル）。

## 2.5 常設化（systemd・稼働中）

**状態（2026-11-20 16:03 JST 〜 稼働中）**：`spatial-agent-studio.service` と
`spatial-agent-studio-cloudflared.service` を user systemd で有効化済み。`Linger=yes` のためログアウト後も継続。
`nohup` 運用は廃止（APIのPPIDはunitのMainPID）。

```bash
systemctl --user is-active spatial-agent-studio.service spatial-agent-studio-cloudflared.service
systemctl --user show spatial-agent-studio.service -p MainPID -p NRestarts -p ActiveState
loginctl show-user kensan -p Linger
journalctl --user -u spatial-agent-studio.service -n 20 --no-pager
```

再有効化・別環境での手順（**AIはサービス操作を行わないため、実行は人間**）：

```bash
# 1) 0600 の env ファイル（CORS / DB / Accessロール割当）を用意済みであること
ls -l ~/.config/spatial-agent-studio/preview-api.env   # -rw------- であること

# 2) unitを配置（リポジトリの deploy/systemd/ からコピー）
mkdir -p ~/.config/systemd/user
cp deploy/systemd/spatial-agent-studio.service        ~/.config/systemd/user/
cp deploy/systemd/spatial-agent-studio-cloudflared.service ~/.config/systemd/user/

# 3) 既存のnohupプロセスを停止（port 7450の実PIDのみ。pkillで一括停止しない）
ss -ltnp | grep 7450            # pid= を確認
kill -TERM <pid>                # 表示されたPIDのみ

# 4) 有効化
systemctl --user daemon-reload
systemctl --user enable --now spatial-agent-studio.service
systemctl --user enable --now spatial-agent-studio-cloudflared.service

# 5) 検証
curl -s http://127.0.0.1:7450/api/health            # {"ok":true,"db":"up"}
curl -s https://sas-api.mirai-dx-platform.com/api/health
curl -s -X OPTIONS https://sas-api.mirai-dx-platform.com/api/bootstrap \
  -H 'Origin: https://spatial-agent-studio-preview.mirai-dx-platform.com' \
  -H 'Access-Control-Request-Method: GET' -o /dev/null -w '%{http_code}\n'   # 204
# Accessロール割当（未登録は403）
```

`spatial-agent-studio.service` は `EnvironmentFile=%h/.config/spatial-agent-studio/preview-api.env` を
読み、明示値（CORS_ORIGINS・DATABASE_URL等）で上書きする。**unitに実メールアドレスは書かない。**

---

## 2.6 バックアップ（日次・復元訓練済み）

```bash
# 手動実行（DB名は既定 spatial_agent_studio_preview）
scripts/backup-db.sh
# → ~/.local/share/spatial-agent-studio/backups/<db>-<UTC>.dump + .sha256（14世代保持）
```

- `pg_dump` は**サーバと同一メジャー**を自動選択（PG16サーバなら 16 の pg_dump。新しいクライアントで
  旧サーバをダンプすると restore できない形式・パラメータが混入する）。
- 日次実行は `deploy/systemd/spatial-agent-studio-backup.{service,timer}`（03:10・Persistent）。
  有効化は人間：`cp deploy/systemd/... ~/.config/systemd/user/ && systemctl --user enable --now spatial-agent-studio-backup.timer`

**復元訓練（2026-11-20 実施・PASS）**

```bash
SCRATCH=sas_restore_drill_$(date +%s)
createdb "$SCRATCH"
/usr/lib/postgresql/16/bin/pg_restore --no-owner --no-privileges -d "$SCRATCH" <dump>
psql -At -d "$SCRATCH" -c "select count(*) from sites" -c "select count(*) from audit_events"
dropdb "$SCRATCH"
# 実測: restore_exit=0 / sites=5 / users=2 / audit=83 / approvals=1
```

## 2.7 監視（外形・5分間隔）

```bash
scripts/healthcheck.sh    # 失敗時は非0。結果は ~/.local/state/spatial-agent-studio/last-health.txt
```

- タイマー：`deploy/systemd/spatial-agent-studio-health.{service,timer}`（OnBoot+2min / 5分ごと）。
- 通知：監視ジョブ10件（Staging の health・backup・verify-backup・audit-deps・audit-export、
  本番の health-prod・backup-prod・verify-backup-prod・audit-export-prod・offsite-prod（§2.12））は、`ExecStopPost=-…/scripts/notify-github.sh %n` で
  結果を GitHub Issue（ラベル `ops-alert`）へ通知する。
  - 失敗：Issue を1件起票する。続く失敗は回数だけ数え、コメントは間隔を倍々に広げる（1時間→2時間→…最大24時間）。
  - 回復：最後の失敗から15分以上たって成功したら、回復のコメントを付けて閉じる（短い間隔の失敗と成功では閉じない）。
    閉じてから6時間以内の再発は同じ Issue を開き直し、開き直すたびに閉じるまでの待ちを倍にする（最大4時間）。
    手動で閉じた Issue には書き足さず、新しく起票する。gh の呼び出しは1回の実行で最大60秒。
  - リポジトリは公開のため、本文は unit 名・結果の種類・時刻・回数だけ（ログ・終了コード・ホスト名・接続先は書かない）。
  - gh は `~/.config/gh` の認証を使う。状態は `~/.local/state/spatial-agent-studio/alerts/`。
  - 設定（unit の `Environment=`）：`SAS_ALERT_DISABLE=1`（止める）、`SAS_ALERT_REPO`、
    `SAS_ALERT_COMMENT_INTERVAL`（既定3600秒、最小60秒）、`SAS_ALERT_RECOVER`（既定900秒）、`SAS_ALERT_REOPEN`（既定21600秒）。
  - 導入順：先に `scripts/release.sh` で Staging・本番の両 checkout にスクリプトを入れ、その後で unit を
    `~/.config/systemd/user` へコピーして `systemctl --user daemon-reload`（先に unit を入れても失敗にはならないが通知されない）。
  - 限界：ホスト・ネットワーク・systemd の user manager が止まった場合は通知できない（外部からの死活監視は別途）。
    スクリプトは各 checkout 内にあるため、この版より前へ切り戻すと通知も止まる。
  詳細は `journalctl --user -u <unit> -n 50` で確認する。

### 運用状態の確認・定期検査

```bash
scripts/ops-status.sh   # 読み取り専用。timer の直近結果・次回実行・各状態ファイルを一覧。失敗があれば非0
```

- API リクエスト：Staging と本番の unit の直近24時間の journal から、総数・4xx（429 を含む）・429・5xx の件数と
  5xx 率だけを表示します（`jq` が必要。URL・IP・本文は出しません）。5xx 率の分母と分子は `/api/health` を除きます。
  `NG` は health 以外の 5xx が10件以上かつ5%以上、`WARN` は 5xx か 429 が1件以上、または完了ログが無い場合です。
- バックアップの書きかけ：更新から60分を超えた `*.dump.partial` があれば `WARN` で表示します。削除は同じDBの
  次回の `scripts/backup-db.sh` が行います（その版を実行する checkout へ反映した後から）。

| timer | 内容 | 実行元 |
| :-- | :-- | :-- |
| `…-verify-backup.timer` / `…-verify-backup-prod.timer` | 週次の復元確認 | Staging 専用 clone / メイン checkout |
| `…-audit-deps.timer` | 週次の依存脆弱性検査（結果は `OK` / `VULNERABLE` / `FETCH_FAILED`、実行中・中断は `RUNNING`） | Staging 専用 clone |

新しい timer の導入は、この版を `release.sh staging` と `release.sh prod` で反映した後に行います（unit は各
checkout のスクリプトを参照します）。`deploy/systemd/` の `verify-backup`・`verify-backup-prod`・`audit-deps` の
`.service` と `.timer` を `~/.config/systemd/user/` へコピーし、`systemctl --user daemon-reload` の後に
各 timer を `enable --now` します。依存検査の対象は Staging の lockfile です（本番が遅れている間の本番側は対象外）。

状態ファイルは `~/.local/state/spatial-agent-studio/` にあります。強制終了で一時DB（`sas_restore_check_` で始まる）が
残った場合は、名前を確認して手動で削除してください。

---

## 2.8 本番・Staging のリリース手順

### 構成

| 部品 | 実体 |
| :-- | :-- |
| 本番 WebUI / API | `https://spatial-agent-studio.mirai-dx-platform.com`（Access）→ Tunnel → `127.0.0.1:7460`。UIは API と同一オリジンで、メイン checkout の `dist/web` を配信 |
| Staging API | `https://sas-api.mirai-dx-platform.com` → `127.0.0.1:7450` |
| Staging WebUI | Pages `spatial-agent-studio-preview`（§2） |
| DB | `spatial_agent_studio_prod` / `spatial_agent_studio_preview` |

| 環境 | 実行する checkout |
| :-- | :-- |
| 本番 | メイン checkout（`~/Projects/Business-Project/Spatial-Agent-Studio`、`main` ブランチ） |
| Staging | `~/.local/share/spatial-agent-studio/staging-app`（専用 clone、detached HEAD） |

Staging の初回設定（1回だけ）：

```bash
git clone https://github.com/Kensan196948G/Spatial-Agent-Studio.git ~/.local/share/spatial-agent-studio/staging-app
```

clone 後に `env -u NODE_ENV pnpm install --frozen-lockfile --prod=false` を実行し、次の unit を
`~/.config/systemd/user/` へ反映して `systemctl --user daemon-reload` します（`-prod` と cloudflared は変更しません）。

- `spatial-agent-studio.service`：`WorkingDirectory` と `ExecStart` を専用 clone へ向ける
- `spatial-agent-studio-{health,backup,audit-export}.{service,timer}`：コピーして `systemctl --user enable --now <timer>`

反映後は間を空けずに `release.sh staging <SHA>` を実行します。移行時の初回は、新しい `release.sh` を含む
worktree から実行してください（旧版は `staging` でもメイン checkout を進めます）。
`<commit>` には SHA を指定します（専用 clone のローカル `main` は更新されません）。
監査ログの書き出しは `~/.local/share/spatial-agent-studio/audit-exports/`（所有者のみ、365世代）。
本番の監査ログも毎日 03:40（±5分）に同じ場所へ書き出します（承認事項5。365世代、`audit-<DB>-<UTC>.csv` と `.sha256`）。

```bash
cp deploy/systemd/spatial-agent-studio-audit-export-prod.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now spatial-agent-studio-audit-export-prod.timer
systemctl --user start spatial-agent-studio-audit-export-prod.service   # 初回を手で実行して確認
```

- 本番の書き出しには、Access の本人ID（仮名ID）と、パスワードログイン失敗時に入力されたメール（本番では無効）が含まれます。
  所有者のみ読めるディレクトリ（0700）・ファイル（umask 077）に置き、外部へは複製しません（ホストの故障で失われる点はバックアップと同じ）。
- 失敗すると GitHub Issue（`ops-alert`）で通知され、`ops-status.sh` も最新が36時間より古いと NG にします。
- 止める場合：`systemctl --user disable --now spatial-agent-studio-audit-export-prod.timer`。書き出し済みの CSV は手で削除します。

> **注意**：本番はメイン checkout を直接実行します。そこで `pnpm build` / `test:e2e` / `ci:local` / `dev` を
> 手で実行すると、未リリースのUIが本番に出ます。ビルドと検証は別の worktree で行ってください。
> 本番ビルドに `SAS_API_BASE` を指定してはいけません（旧ホスト `sas-api-prod` は廃止済み）。

### 手順（マージ済み commit を固定）

```bash
scripts/release.sh staging <commit>
```

Staging WebUI は **別の worktree** でビルドして配備します（§2）。確認後に本番へ進みます。

```bash
scripts/release.sh prod <commit>
```

スクリプトは、main へのマージ確認 → DBバックアップ → fast-forward → migrate → （本番のみ）別ディレクトリへ
ビルドして差し替え → API再起動 → health・監査連鎖・`sas-commit` の確認を行います。失敗時と完了時に
切り戻しコマンドを表示します。

- 本番の切り戻し先は `~/.local/state/spatial-agent-studio/release/prod.sha` です。無い初回は
  `PREVIOUS=<稼働中の main の commit>` を指定します。Staging の切り戻し先は最後に成功した commit（`staging.sha`）です。
- 本番は、同じ commit の Staging 実行が成功している場合だけ進みます。
- Staging の実行は本番の checkout を変更しません。
- migration は追加のみのため、コードの切り戻し時も残して問題ありません。

---

## 2.8.1 Staging の切り戻し訓練

本番には触れません。DB migration は追加のみのため戻しません。訓練中は Staging の定期ジョブ（health・backup など）も
戻した版のスクリプトで動くため、timer の時刻を避け、終わったら必ず元の版へ戻します。

1. 前提を控える。`NEW` は戻し先へ復帰する版（直近に成功した Staging の SHA）、`OLD` は一つ前の main の SHA です。

   ```bash
   cat ~/.local/state/spatial-agent-studio/release/staging.sha   # NEW
   curl -s http://127.0.0.1:7450/api/health                      # commit が NEW の短縮 SHA
   ```

   `release.sh` の実行後であれば、冒頭の `stage=staging target=… rollback=<SHA>` の `rollback` が `OLD` です。
   ただし同じ SHA で再実行した後は `rollback` が `target` と同じになるため、`OLD` には使えません。
   完了時と失敗時には、次の形の切り戻しコマンドが表示されます。表示された場合はそれを使います。

2. 切り戻す（開始時刻を記録する）。

   ```bash
   STAGING_DIR="$HOME/.local/share/spatial-agent-studio/staging-app"
   OLD=<一つ前の SHA>
   git -C "$STAGING_DIR" checkout --detach "$OLD" && (cd "$STAGING_DIR" && pnpm install --frozen-lockfile --prod=false) \
     && systemctl --user restart spatial-agent-studio.service
   ```

3. 確認する（health が返るまで数秒かかります）。

   ```bash
   curl -s http://127.0.0.1:7450/api/health   # "ok":true で、commit が OLD の短縮 SHA
   (cd "$STAGING_DIR" && DATABASE_URL='postgresql:///spatial_agent_studio_preview?host=/var/run/postgresql' \
     pnpm run --silent db:verify)             # "ok": true
   journalctl --user -u spatial-agent-studio.service -n 30 --no-pager
   ```

4. 元の版へ戻す（省略しない）。`NEW` を含み、現行の `release.sh` がある worktree から実行します。

   ```bash
   scripts/release.sh staging <NEW>
   curl -s http://127.0.0.1:7450/api/health   # commit が NEW の短縮 SHA
   ```

5. 実施日、`NEW` / `OLD`、所要時間、結果を `docs/progress/progress.md` に記録します。

> **注意**：手動の切り戻しは `staging.sha` を更新しません。戻したままにすると、`release.sh prod <NEW>` が
> 「Staging 確認済み」と判定し、次の `release.sh staging` の切り戻し先も `NEW` のままになります。
> 訓練ではなく実際の障害で戻した場合は、原因が解消するまで `NEW` を本番へ出さず、次の `release.sh staging` では
> `PREVIOUS=<OLD>` を指定してください。

---

## 2.9 ロール割当（Accessのメール → アプリ内ロール）

- 実体：`~/.config/spatial-agent-studio/access-roles.txt`（0600・git管理外）
- 形式：`email,role1,role2,...`／`@domain,roles`（先頭が既定ロール）。`#` と空行は無視
- 反映：**ファイル保存で即時**（mtimeキャッシュ）。envの `SAS_ACCESS_ROLES_FILE` を変えた場合のみ再起動
- 優先順位：**ファイルのemail一致 → ファイルのドメイン一致 → envの `SAS_ACCESS_ROLES` / `SAS_ACCESS_ROLE_DOMAINS`**

> **落とし穴（2026-11-20 に実際に発生）**：`SAS_ACCESS_ROLES_FILE` に
> `+ path.join(process.env.HOME, ...) +` のような**式の文字列**が入っていたため、ファイルが読まれず
> env側の古い定義にサイレントにフォールバックしていた（症状：想定外のロール／403）。
> **必ず絶対パス**を書くこと。確認は `POST /api/auth/access`（未登録は403・`ACCESS_ROLE_UNMAPPED` が監査に残る）。

本番の割当（2026-11-20 ユーザー指定）：

| 区分 | ロール |
| :-- | :-- |
| EMAIL_2（管理者） | field, agent, hq, it（既定=agent） |
| EMAIL_1（現場担当者） | field |
| EMAIL_3（現場代理人・所長／本社／IT・DX） | agent, hq, it |
| EMAIL_4（本社／IT・DX） | hq, it（アドレス判明後に追記） |

### 監査ログの本人ID（承認事項4）

Access で入った利用者は共通アカウント（現場代理人・現場担当者）に割り当たるため、監査ログの記録者はアカウント名になります。
誰の操作かを追えるように、人の操作の記録（`ACCESS_LOGIN`・`RUN_REQUESTED`・`APPROVED`・`REJECTED`・`DENY`・`LOGOUT`）の
内容の末尾に ` / 本人ID: <id>` を付けます。

- `<id>` は Access の検証済み JWT の `sub`（Access の利用者ID）です。Access 経路では、メールアドレスを監査ログにもセッションにも保存しません
  （パスワードログインの失敗・試行超過の記録には、入力されたメールが残ります。以前からの挙動で、本番ではパスワードログインを無効にしています）。
- `sub` はメールではありませんが、Zero Trust の管理者なら本人に対応づけられる**仮名ID（個人情報として扱う）**です。
  監査ログを閲覧できるロール（現場代理人・本社・IT）には見えます。監査ログは追記専用のため、記録した本人IDは消せません。
- 本人の特定：Cloudflare Zero Trust の利用者一覧で、ユーザーIDが一致する人を確認します（または Access の認証ログで同じ時刻のログインを確認します）。
  画面名・項目名は Cloudflare 側で変わることがあります。本人への対応づけは Zero Trust の管理権限を持つ人だけが行えます。
- 正しい本人IDは記録の**末尾**のものです。承認・却下のメモに「本人ID」を含めることはできません（偽装の防止）。
- 本人IDが付かない記録：パスワードログイン（開発・テスト）、Access の互換モード（メールのみ。Staging はこのモードのため本人IDを記録しない）、`sub` の形が想定外の場合。
- 権限拒否（DENY）の記録の間引き（10分）は、本人IDごとに行います（同じ共通アカウントでも別の人の拒否は記録される）。
- セッションの `sessions.subject`（migration 005）に保存します。ログアウトで消え、期限切れの行は次のログイン時にまとめて消えます。

---

## 2.10 API unit の権限制限（導入と切り戻し）

対象は `spatial-agent-studio.service`（Staging）と `spatial-agent-studio-prod.service`（本番）です。cloudflared の unit は
変更しません。サービスの再起動を伴うため、本番は Staging の確認を終えてから実施します。

| 指定 | 内容 |
| :-- | :-- |
| `NoNewPrivileges=yes` | setuid などによる権限昇格を禁止 |
| `UMask=0077` | API プロセスと子プロセスが作るファイルを所有者のみにする |
| `LockPersonality=yes` | 実行ドメインの変更を禁止 |
| `RestrictSUIDSGID=yes` | SUID / SGID ビットの付与を禁止 |
| `RestrictRealtime=yes` | リアルタイムスケジューリングを禁止 |
| `SystemCallArchitectures=native` | ネイティブ以外のシステムコール ABI を禁止 |

`MemoryDenyWriteExecute`（V8 の JIT が動かない）、`ProtectHome`（checkout がホーム配下）は使いません。
`PrivateTmp` / `ProtectSystem` / `ProtectKernel*` は今回は入れていません。
`dist/web` と `node_modules` は `release.sh` を実行するシェルが作るため、unit の `UMask` の影響を受けません。

### 導入（Staging → スモーク → 本番）

リポジトリの該当 commit を持つ checkout で実行します。

```bash
UNIT_DIR="$HOME/.config/systemd/user"
SAVE="$HOME/.local/state/spatial-agent-studio/unit-backup/$(date +%Y%m%dT%H%M%S)"
mkdir -p "$SAVE"
cp -p "$UNIT_DIR"/spatial-agent-studio.service "$UNIT_DIR"/spatial-agent-studio-prod.service "$SAVE"/
echo "$SAVE"   # 切り戻しで使うので控える

# 導入済みと repo の差分を確認する。権限制限とコメント以外の差分（手修正など）があれば、上書きせずに先に解消する。
diff -u "$UNIT_DIR"/spatial-agent-studio.service      deploy/systemd/spatial-agent-studio.service
diff -u "$UNIT_DIR"/spatial-agent-studio-prod.service deploy/systemd/spatial-agent-studio-prod.service

# 1) Staging
cp deploy/systemd/spatial-agent-studio.service "$UNIT_DIR"/
systemctl --user daemon-reload
systemctl --user restart spatial-agent-studio.service
```

Staging のスモーク（すべて満たしてから本番へ進みます。再起動直後は health が返るまで数秒かかります）：

```bash
systemctl --user is-active spatial-agent-studio.service
curl -s http://127.0.0.1:7450/api/health   # "ok":true / "db":"up" / commit が稼働版（"unknown" でない）
PID=$(systemctl --user show -p MainPID --value spatial-agent-studio.service)
for p in $PID $(pgrep -P "$PID"); do grep -E '^(Umask|NoNewPrivs|Seccomp):' /proc/$p/status; done
# Umask 0077 / NoNewPrivs 1 / Seccomp 2
journalctl --user -u spatial-agent-studio.service -n 30 --no-pager   # 起動エラーや EPERM が無いこと
```

あわせて §4 の「WebUIの主要フロー」（ログイン・承認・監査ログ）を確認します。

```bash
# 2) 本番
cp deploy/systemd/spatial-agent-studio-prod.service "$UNIT_DIR"/
systemctl --user daemon-reload
systemctl --user restart spatial-agent-studio-prod.service
```

本番も同じ確認を `spatial-agent-studio-prod.service` と port 7460 で行い、Access 経由でログインと画面表示を確認します。

### 切り戻し

退避した unit を書き戻します（本番だけ・Staging だけでも可）。

```bash
SAVE=<控えた退避先>
UNIT=spatial-agent-studio-prod.service   # または spatial-agent-studio.service
cp -p "$SAVE/$UNIT" "$HOME/.config/systemd/user/$UNIT"
systemctl --user daemon-reload
systemctl --user restart "$UNIT"
curl -s http://127.0.0.1:7460/api/health   # Staging は 7450
```

---

## 2.11 DB 接続ロール（最小権限 sas_api・導入と切り戻し）

API（Staging・本番）は、superuser の所有者ロールではなく、最小権限のロール `sas_api` で DB に接続します。
ロールは `db/migrations/004_app_role.sql` が作り、権限は `db/grants/sas_api.sql`（権限の一覧はファイル冒頭）を
`db:migrate` が毎回適用します（一度外して付け直すので、書いた権限だけが残ります）。
migration・seed・バックアップ・復元確認・`db:verify`・監査CSVの書き出しは、これまでどおり所有者ロールで動かします。

- 認証はローカルソケットの peer 認証です。OS ユーザーを `sas_api` へ対応づけるマップを使うので、パスワードは使いません（secret は増えません）。
- 監査ログ（`audit_events`）は、`sas_api` の権限でも更新・削除・TRUNCATE できません。トリガと合わせて二重に防ぎます。
- テスト（API・E2E）も API を `sas_api` の権限で動かし（`options=-c role=sas_api`）、権限の不足を CI で検出します。
- 初期構築時からある `sas_app` ロール（パスワード付き・`spatial_agent_studio` / `_preview` / `_test` の DB 所有者）とは別物です。
  `sas_app` は DB の所有者で最小権限にならないため、API 用には使いません（`sas_app` 自体は今回変更しません）。
- 表を追加したら `db/grants/sas_api.sql` にも権限を書きます。
- **復元するとき**：`pg_restore --no-privileges` の DB には `sas_api` の権限がありません。復元後に所有者ロールで
  `DATABASE_URL=postgresql:///<DB>?host=/var/run/postgresql pnpm run db:migrate` を流して付け直します
  （`verify-backup.sh` は一時DBで付け直しと `sas_api` での読み取りまで確認します）。DB 名を変えた場合は pg_hba の行も直します。

### 導入（順序を守る。PostgreSQL の設定 → Staging → 本番）

1. `scripts/release.sh staging <commit>` → `scripts/release.sh prod <commit>`（migration 004 が入る。API はまだ所有者ロールで動く）。
2. PostgreSQL の設定を退避してから、マップと接続規則を追加して再読込します。
   接続規則は、既存の `local all all peer` より**前**に置きます（同じサーバの他プロジェクトの行は変えません）。

```bash
PGCONF=/etc/postgresql/16/main
SAVE="$HOME/.local/state/spatial-agent-studio/pg-backup/$(date +%Y%m%dT%H%M%S)"
mkdir -p "$SAVE" && sudo cp -p "$PGCONF"/pg_hba.conf "$PGCONF"/pg_ident.conf "$SAVE"/ && echo "$SAVE"
# pg_ident.conf の末尾に追加
#   sas_api         kensan            sas_api
# pg_hba.conf の「local all all peer」の直前に追加
#   local   spatial_agent_studio_prod,spatial_agent_studio_preview   sas_api   peer map=sas_api
psql -h /var/run/postgresql -d postgres -Atc "select pg_reload_conf(); select count(*) from pg_hba_file_rules where error is not null"   # t / 0
psql "postgresql://sas_api@/spatial_agent_studio_preview?host=/var/run/postgresql" -Atc "select current_user"   # sas_api
```

3. Staging の unit を入れ替えて再起動し、スモーク（`node scripts/preview-smoke.mjs` 8/8）とログを確認します。
   `EnvironmentFile`（`~/.config/spatial-agent-studio/*-api.env`）に `DATABASE_URL` があると unit の値より優先されるため、
   先にその行を無効化します（2026-12-06 の導入時、Staging の env に旧値が残っていた）。

```bash
UNIT_DIR="$HOME/.config/systemd/user"
cp -p "$UNIT_DIR"/spatial-agent-studio.service "$UNIT_DIR"/spatial-agent-studio-prod.service "$SAVE"/
diff -u "$UNIT_DIR"/spatial-agent-studio.service deploy/systemd/spatial-agent-studio.service   # DATABASE_URL の1行だけ
cp deploy/systemd/spatial-agent-studio.service "$UNIT_DIR"/ && systemctl --user daemon-reload
systemctl --user restart spatial-agent-studio.service
psql -h /var/run/postgresql -d postgres -Atc "select usename, datname from pg_stat_activity where usename='sas_api'"
```

4. 本番も、先に `sas_api` での接続を確かめてから同じ手順（`spatial-agent-studio-prod.service`、port 7460）で入れ替え、
   §2.8 の本番確認を行います。

```bash
psql "postgresql://sas_api@/spatial_agent_studio_prod?host=/var/run/postgresql" -Atc "select current_user, count(*) from audit_events"
```

### 切り戻し

- API だけ戻す：退避した unit（と、無効化した env の `DATABASE_URL` 行）を書き戻して `daemon-reload` → 再起動（所有者ロールの接続に戻る）。
- PostgreSQL の設定も戻す：退避した `pg_hba.conf`・`pg_ident.conf` を `sudo cp -p` で書き戻し、`select pg_reload_conf()`。
  先に API を戻してから行います（逆にすると API が接続できなくなる）。
- ロールと権限は残してよい（使われない）。消す場合は、API を戻した後、`spatial_agent_studio_prod` と
  `spatial_agent_studio_preview` のそれぞれで所有者ロールにより次を実行し、最後に一度だけ `DROP ROLE sas_api;`。
  あわせて `db/grants/sas_api.sql` を消すコードの切り戻しも必要です（残っていると migrate が失敗します）。

```bash
# migrate を流した DB すべて（開発用 spatial_agent_studio・test を含む）で実行する
for DB in spatial_agent_studio_prod spatial_agent_studio_preview spatial_agent_studio spatial_agent_studio_test; do
  psql -h /var/run/postgresql -d "$DB" -v ON_ERROR_STOP=1 -c "DROP OWNED BY sas_api"
done
psql -h /var/run/postgresql -d postgres -c "DROP ROLE sas_api"
```

`db/grants/sas_api.sql` は PUBLIC から一時表の作成（TEMPORARY）も外します。元に戻す必要があれば、DB ごとに
`GRANT TEMPORARY ON DATABASE <DB> TO PUBLIC` を所有者ロールで実行します。

---

## 2.12 外部複製（Cloudflare R2・age 暗号化）

本番の最新 DB dump と監査 CSV を、毎日 04:10（±5分）に age で暗号化して R2 バケット `sas-offsite-backups` へ送る
（`scripts/offsite-backup.sh`、unit `spatial-agent-studio-offsite-prod.{service,timer}`）。ホスト故障でローカルの
バックアップと CSV を同時に失うことへの備え。

| 項目 | 内容 |
| :-- | :-- |
| 対象 | 本番のみ（`spatial_agent_studio_prod` の最新 `.dump` と `audit-*.csv`。作成時の sha256 と一致するものだけ） |
| 暗号化 | age の公開鍵（`~/.config/spatial-agent-studio/offsite-age.pub`）。**復号用の秘密鍵はホストに置かない** |
| 転送 | wrangler の既存ログイン（OAuth）。送信後に取り戻して一致を確認。API トークン系の環境変数は外して呼ぶ |
| 置き場所 | `db/<名前>.dump.age`、`audit/<名前>.csv.age` |
| 保持 | R2 のライフサイクル（`db/` 31日・`audit/` 1096日で削除）とバケットロック（`db/` 30日・`audit/` 1095日は削除禁止） |
| 通知・確認 | 失敗は GitHub Issue（§2.7）。`ops-status.sh` が timer と `~/.local/state/spatial-agent-studio/offsite-spatial_agent_studio_prod.txt`（36時間）を確認 |
| 費用 | 合計数MB〜百MB程度で R2 の無料枠（10GB）内の見込み |

注意: 送信は wrangler のアカウント全体の権限（OAuth）で動く。ログインの更新に失敗すると送信が止まり、Issue で通知される
（`wrangler login` をやり直す）。

### 導入（初回のみ）

```bash
# 1) バケット・保持・ロック
wrangler r2 bucket create sas-offsite-backups
wrangler r2 bucket lifecycle add sas-offsite-backups expire-db db/ --expire-days 31 -y
wrangler r2 bucket lifecycle add sas-offsite-backups expire-audit audit/ --expire-days 1096 -y
wrangler r2 bucket lock add sas-offsite-backups lock-db db/ --retention-days 30 -y
wrangler r2 bucket lock add sas-offsite-backups lock-audit audit/ --retention-days 1095 -y
```

2) 鍵。**秘密鍵はホストのディスクに書かない。**

- 推奨: ホスト以外の端末（手元の PC など）で `age-keygen -o sas-offsite.key` を実行し、秘密鍵はその端末とパスワード管理ツールなど2か所以上に保管する。
  `age-keygen -y sas-offsite.key` で表示される公開鍵（`age1...` の1行）だけを、ホストの `~/.config/spatial-agent-studio/offsite-age.pub` に置く。
- ホスト以外に age を入れられない場合: ホストのメモリ上（`/dev/shm`、ディスクに書かれない）で作り、手元へ `scp` で取り出してから消す。

```bash
umask 077; age-keygen -o /dev/shm/sas-offsite.key 2>/dev/null
install -d -m 700 ~/.config/spatial-agent-studio
age-keygen -y /dev/shm/sas-offsite.key > ~/.config/spatial-agent-studio/offsite-age.pub
# 手元の端末から: scp <host>:/dev/shm/sas-offsite.key .   → 2か所以上に保管
# 下の「復元」で1回確認してから: rm /dev/shm/sas-offsite.key
```

`scripts/offsite-backup.sh` は、`~/.config/spatial-agent-studio/` に秘密鍵（`AGE-SECRET-KEY-`）があると送信せずに止まる。

```bash
# 3) unit
cp deploy/systemd/spatial-agent-studio-offsite-prod.{service,timer} ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user start spatial-agent-studio-offsite-prod.service   # 初回を手動で
# 4) 下の「復元」で1回確認してから timer を有効にする
systemctl --user enable --now spatial-agent-studio-offsite-prod.timer
```

### 復元

秘密鍵のある端末（推奨）か、ホストのメモリ上で行う。平文の dump は所有者だけが読める一時ディレクトリに置き、終わったら消す。

```bash
umask 077; d=$(mktemp -d)
# 名前（キー）は送信時のログ（journalctl --user -u spatial-agent-studio-offsite-prod -g r2://）か R2 のダッシュボードで確認する
wrangler r2 object get "sas-offsite-backups/db/<名前>.<送信時刻>.age" --file "$d/x.dump.age" --remote
age -d -i <保管していた秘密鍵> -o "$d/x.dump" "$d/x.dump.age"
pg_restore --list "$d/x.dump" | head      # 中身の確認。復元の手順は §2.6 / incident-runbook.md
rm -rf "$d"
```

秘密鍵を失うと R2 の複製は復号できない。秘密鍵は2か所以上（ホスト以外）に保管する。

### 制約

- wrangler の OAuth はアカウント全体の権限を持つ。ホストが乗っ取られた場合は、ロックの設定そのものを外される可能性がある（ロックが防ぐのは通常の削除・上書き）。
- `wrangler r2 object put` は1回で送れる大きさに上限がある（数百MB程度）。現状の dump は数十KB。大きくなったら rclone などのマルチパート送信へ切り替える。
- 監査 CSV は毎日全件を書き出すため、R2 には最大 1095 個が残る（現状 1個あたり数十KB）。
- unit は nvm の Node のパス（`v22.22.3`）を固定で使う。Node を更新したら unit の `PATH` と `WRANGLER_BIN` も直す（直さないと失敗し、Issue で通知される）。
- 停止明けなどで backup・監査CSV・外部複製が同時に動いた場合、その日の分は翌日に送られる（最大1日遅れ）。

### 切り戻し

`systemctl --user disable --now spatial-agent-studio-offsite-prod.timer`、unit を削除して `daemon-reload`。
R2 のオブジェクトはロック期間中は消せない（期間後にライフサイクルで消える）。

## 3. APIの起動

### ローカル確認（開発）

```bash
pnpm run dev:api   # 7440
```

### Preview（7450）

Staging API は systemd の `spatial-agent-studio.service` が専用 clone から起動します（§2.8）。
手動で別プロセスを起動しないでください（ポートが重複します）。反映は `scripts/release.sh staging <SHA>` です。

```bash
systemctl --user restart spatial-agent-studio.service
journalctl --user -u spatial-agent-studio.service -n 50 --no-pager
```

### Tunnel

```bash
systemctl --user restart spatial-agent-studio-cloudflared.service
journalctl --user -u spatial-agent-studio-cloudflared.service -n 50 --no-pager
```

常設化の手順は §2.5 を参照してください（同節の記載のとおり、サービスの有効化は人間が実行します）。

---

## 4. 検証

> **Access保護下での検証**：`scripts/preview-smoke.mjs` は `CF_ACCESS_CLIENT_ID` /
> `CF_ACCESS_CLIENT_SECRET` を設定すると、API・ブラウザ双方にサービストークンのヘッダーを付与します。
> `*.pages.dev` を Access で閉じた後もこの方法でスモークを継続できます（手順は
> [docs/security/pages-dev-exposure.md](security/pages-dev-exposure.md) §4.0）。


### APIヘルス

```bash
curl -s https://sas-api.mirai-dx-platform.com/api/health
# {"ok":true,"db":"up","version":"0.1.0","commit":"<稼働中の short SHA>","time":"...","aiMode":"demo-deterministic"}
```

### CORSプリフライト

```bash
curl -s -i -X OPTIONS https://sas-api.mirai-dx-platform.com/api/bootstrap \
  -H 'Origin: https://spatial-agent-studio-preview.pages.dev' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization'
# 204 + access-control-allow-origin: https://spatial-agent-studio-preview.pages.dev
```

### WebUIの主要フロー

1. <https://spatial-agent-studio-preview.pages.dev/login> を開く。
2. `manager@example.com` / `SasManager!2026` でログイン。
3. ホーム → 「○○川 築堤・護岸工事」→「盛土 出来形管理」。
4. 6ステップ完了後、「内容を確認」→「承認して確定」。
5. レポートが表示される。ページを再読込しても残る。
6. 監査ログで「ハッシュ連鎖は整合しています / VERIFIED」を確認。

検証記録：[docs/progress/evidence/preview-verification.md](progress/evidence/preview-verification.md)

## 5. ロールバック

- **Pages**：直前のデプロイURL（`https://<hash>.spatial-agent-studio-preview.pages.dev`）を確認し、
  必要なら同じビルドを `wrangler pages deploy` で再配備。DBは変更されません。
- **API**：`journalctl --user -u spatial-agent-studio.service` を確認し、§2.8 の切り戻しを実行。
- **Tunnel**：`journalctl --user -u spatial-agent-studio-cloudflared.service` を確認し、再起動。
- **DB**：Previewはサンプルデータのみ。`ALLOW_DB_RESET=1` + `spatial_agent_studio_preview` で
  reset → migrate → seed により再現可能。既存データの削除は検証DBに限定。

## 6. 公開範囲・注意

- **Access保護ドメイン（Preview）**：`https://spatial-agent-studio-preview.mirai-dx-platform.com`
  （Pagesカスタムドメイン）。Cloudflare AccessのメールOTPが前段に立ち、未認証はチームドメイン
  `winter-lake-f4c9.cloudflareaccess.com` へ302。許可メールはAccessポリシー
  「Spatial Agent Studio users」（2件）、セッション8時間。
  APIのCORSは同Originを許可済み（`CORS_ORIGINS`）。
  AccessアプリID：`082c00ee-21e7-4a1a-9fa5-93fb3f9c3e58`。
- **メール→ロール割当**：SPAが `/cdn-cgi/access/get-identity` でメールアドレスを取得し、
  `POST /api/auth/access` でセッションを確立します。割当は **APIホスト上の割当ファイル**（推奨）か
  環境変数で管理します。

  | 指定先 | 形式 | 用途 |
  | :-- | :-- | :-- |
  | `SAS_ACCESS_ROLES_FILE` | 1行1件 `email,role1,role2,...`／`@domain,roles` | **推奨**。編集保存だけで反映（再起動不要） |
  | `SAS_ACCESS_ROLES` | `{"mail@example.com":["agent","hq","it"]}` | 個別指定（ファイルに無いメールのみ） |
  | `SAS_ACCESS_ROLE_DOMAINS` | `{"example.co.jp":["field"]}` | ドメイン単位のフォールバック |

  解決順は **ファイルのメール → ファイルのドメイン → env 個別 → env ドメイン**。先頭のロールが既定ロールです。
  許可ロールキーは `field`（現場担当者）/ `agent`（現場代理人・所長）/ `hq`（本社）/ `it`（IT・DX部門）。
  未割当のメールは403（`ROLE_NOT_MAPPED`）で拒否し、SPAは最小権限（現場担当者）で警告表示します。
  **実在のメールアドレスはリポジトリへ入れません**。割当ファイルは `~/.config/spatial-agent-studio/access-roles.txt`
  （0600・git管理外）に置き、`SAS_ACCESS_ROLES_FILE` でパスを渡します（例：
  `set -a; . ~/.config/spatial-agent-studio/preview-api.env; set +a; npx tsx src/api/server.ts`）。
- PagesのPreview URL（`*.pages.dev`）は**Access対象外**でインターネット公開です。
  デモアカウントはREADMEに記載されています。**実データ・個人情報を入れないでください。**
- API Tunnelも公開されています。認証必須APIはセッション/Bearerが必要です。
- 本番正式環境への配備は行っていません。prod用ドメイン（`spatial-agent-studio.mirai-dx-platform.com`）と
  Accessポリシーは未作成です。
- Preview APIはこのホスト上のプロセスです。ホスト停止・再起動で停止します。
