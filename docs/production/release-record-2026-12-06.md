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
