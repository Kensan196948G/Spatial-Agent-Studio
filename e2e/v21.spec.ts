import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';

async function login(page: Page) {
  await page.goto('/');
  await expect(page.locator('#boot')).toHaveClass(/hide/, { timeout: 25_000 });
  await expect(page.locator('body')).toHaveAttribute('data-page', 'dash', { timeout: 25_000 });
  await expect(page.locator('#sites .site')).toHaveCount(5);
  await expect(page.locator('#btnLogout')).toBeVisible({ timeout: 15_000 });
}

test.describe.configure({ mode: 'serial' });

/** 実描画しないシナリオでの演出速度（UI の最速は 4x）。 */
const TEST_AGENT_SPEED = 16;

/**
 * ビュー画面で速度 4x を UI 操作で選び、エージェントのシナリオを開始する。
 *
 * 所要時間の大半は点群の Canvas2D 描画（ソフトウェア描画で約10fps）なので、
 * render を指定しない場合はテスト側で drawImage だけを無効化する（本番コードは変えない）。
 * 実描画のままの通し確認は「AI出来形→人の承認→…」の1本が受け持つ。
 */
async function startTask(page: Page, key: string, { render = false } = {}) {
  await expect(page.locator('#sasSitePicker')).toBeAttached(); // 起動後処理の完了
  await page.locator('#nav .nb[data-pg="viewer"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'viewer');
  const fastest = page.locator('#spd button[data-s="4"]');
  await fastest.click();
  await expect(fastest).toHaveClass(/on/);
  if (!render) {
    await page.evaluate((speed) => {
      CanvasRenderingContext2D.prototype.drawImage = () => undefined;
      // UI の最速（4x）を選んだうえで、演出の待ち時間だけをテスト側でさらに縮める。
      // 承認待ち（人の操作）やAPIの応答待ちは速度の影響を受けない。
      (window as unknown as { __SAS_APP: { AG: { speed: number } } }).__SAS_APP.AG.speed = speed;
      // 原本の wait() は速度に関係なく setTimeout(tick, 16) を最低1回待ち、思考ログの
      // 1文字送りごとに呼ばれる。この 16ms の刻みだけを、イベントループへ戻る即時実行に置き換える
      // （setTimeout(0) は入れ子で 4ms に丸められるため MessageChannel を使う）。
      const queue: Array<() => void> = [];
      const channel = new MessageChannel();
      channel.port1.onmessage = () => queue.shift()?.();
      const original = window.setTimeout.bind(window);
      window.setTimeout = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
        if (ms !== 16 || typeof handler !== 'function') return original(handler, ms, ...args);
        queue.push(() => handler(...args));
        channel.port2.postMessage(0);
        return 0;
      }) as typeof window.setTimeout;
    }, TEST_AGENT_SPEED);
    // 最新版への自動切替は実描画の通し確認で扱うため、ここでは先に最新版を選んでおく。
    await page.locator('#verBar .vchip').last().click();
  }
  await page.locator(`.task[data-sc="${key}"]`).click();
}

test('V2.1 UI: ログイン→ホーム（実データ・5現場・9画面）', async ({ page }) => {
  await login(page);
  await expect(page.locator('#nav .nb')).toHaveCount(11);
  await expect(page.locator('#sites .site')).toHaveCount(5);
  await expect(page.locator('#nav .nb[data-pg="dash"]')).toHaveClass(/on/);
  await expect(page.locator('#themeBtn')).toBeVisible();
  await expect(page.locator('#roleName')).toContainText('現場代理人');
  await expect(page.locator('#bdgAi')).toHaveText(/AI:\s*DEMO/);
});

test('V2.1 UI: ログイン画面なしで起動（Access認証前提）', async ({ page }) => {
  await login(page);
  await expect(page.locator('#sasLogin')).toHaveCount(0);
  await expect(page.locator('#sasSignedOut')).toBeHidden();
  await expect(page.locator('#bdgAccess')).toContainText('Access 未経由');
});

test('V2.1 UI: 現場カードから現場Bを選択して3Dビューへ', async ({ page }) => {
  await login(page);
  await page.locator('#sites .site').nth(1).click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'viewer');
  await expect(page.locator('#sasSiteSelect')).toHaveValue('site-b');
  await expect(page.locator('#verBar .vchip.on')).toHaveText('10/16');
  await expect(page).toHaveTitle(/△△橋 下部工/);
});

test('V2.1 UI: ライト/ダーク切替が再読込後も保持される', async ({ page }) => {
  await login(page);
  const html = page.locator('html');
  const before = await html.getAttribute('data-theme');
  await page.locator('#themeBtn').click();
  const after = await html.getAttribute('data-theme');
  expect(after).not.toBe(before);
  await page.reload();
  await expect(page.locator('#sasSignedOut')).toBeHidden({ timeout: 20_000 });
  await expect(page.locator('body')).toHaveAttribute('data-page', 'dash', { timeout: 30_000 });
  await expect(html).toHaveAttribute('data-theme', after!);
});

test('V2.1 UI: ログアウト→再サインイン', async ({ page }) => {
  await login(page);
  await page.locator('#btnLogout').click();
  await expect(page.locator('#sasSignedOut')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#sasSignedOutTitle')).toHaveText('ログアウトしました');
  await page.locator('#sasSignedOutAgain').click();
  await login(page);
});

test('V2.1 UI: Accessロール（現場担当者）がメールで決まる', async ({ page }) => {
  await page.route('**/cdn-cgi/access/get-identity', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ email: 'staff@example.com' }),
    }),
  );
  // 監査ログを閲覧できないロールでは監査APIを呼ばない（呼べば 403 と DENY が記録される）。
  const auditCalls: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/audit')) auditCalls.push(req.url());
  });
  await login(page);
  await expect(page.locator('#bdgAccess')).toContainText('Access 認証済み');
  await expect(page.locator('#roleName')).toHaveText('現場担当者');
  await page.locator('#roleBtn').click();
  await expect(page.locator('#roleMenu .ritem')).toHaveCount(1);
  await expect(page.locator('#roleMenu .ritem')).toContainText('現場担当者');
  await expect(page.locator('#feed')).toContainText('このロールでは表示しません');
  await page.waitForLoadState('networkidle'); // 起動時のデータ取得が終わってから確かめる
  expect(auditCalls).toEqual([]);
});

test('V2.1 UI: Accessロール（管理者メール）は3ロールを切替できる', async ({ page }) => {
  await page.route('**/cdn-cgi/access/get-identity', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ email: 'manager@example.com' }),
    }),
  );
  await login(page);
  await expect(page.locator('#sasSitePicker')).toBeAttached(); // 起動後処理の完了
  await expect(page.locator('#roleName')).toHaveText('現場代理人・所長');
  await page.locator('#roleBtn').click();
  await expect(page.locator('#roleMenu .ritem')).toHaveCount(3);
  await page.locator('#roleMenu .ritem[data-r="hq"]').click();
  await expect(page.locator('#roleName')).toHaveText('本社（工務・安全・品質）');
  await expect
    .poll(() => page.evaluate(() => window.sessionStorage.getItem('sas_ui_role')))
    .toBe('hq');
  // 再読込しても、選んだロールを引き継ぐ（付与ロールの範囲内）
  await login(page);
  await expect(page.locator('#sasSitePicker')).toBeAttached();
  await expect(page.locator('#roleName')).toHaveText('本社（工務・安全・品質）');
});

test('V2.1 UI: 再読込で引き継ぐロールは付与ロールの範囲内だけ', async ({ page }) => {
  await page.route('**/cdn-cgi/access/get-identity', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ email: 'staff@example.com' }),
    }),
  );
  // 付与されていないロールが保存されていても使わない
  await page.addInitScript(() => window.sessionStorage.setItem('sas_ui_role', 'it'));
  await login(page);
  await expect(page.locator('#sasSitePicker')).toBeAttached();
  await expect(page.locator('#roleName')).toHaveText('現場担当者');
});

test('V2.1 UI: 監査ログ画面（一覧・絞り込み・詳細・ハッシュ再計算）', async ({ page }) => {
  await login(page);
  await page.locator('#nav .nb[data-pg="audit"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'audit');
  await expect(page.locator('#auKpis .stat')).toHaveCount(4);
  await expect(page.locator('#auTable tbody tr').first()).toBeVisible({ timeout: 20_000 });
  const rows = await page.locator('#auTable tbody tr').count();
  expect(rows).toBeGreaterThan(10);

  await page.locator('#auType').selectOption({ index: 1 });
  await expect(page.locator('#auTable tbody tr').first()).toBeVisible();

  await page.locator('#auSearch').fill('zzz-no-match');
  await expect(page.locator('#auTable .empty')).toBeVisible();
  await page.locator('#auSearch').fill('');
  await expect(page.locator('#auTable tbody tr').first()).toBeVisible();

  await page.locator('#auTable tbody tr').first().click();
  await expect(page.locator('#auDetail .kv')).toBeVisible();
  await page.locator('#auRecheck').click();
  await expect(page.locator('#auRecheckRes')).toContainText('一致', { timeout: 10_000 });
});

test('V2.1 UI: システム設定画面（環境・権限・データ・監査）', async ({ page }) => {
  await login(page);
  await page.locator('#nav .nb[data-pg="settings"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'settings');
  await expect(page.locator('#stBody .kv').first()).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('#stBody')).toContainText('0.1.0');
  await expect(page.locator('#stBody')).toContainText('Cloudflare Access');
  await expect(page.locator('#stBody table.tbl tbody tr')).toHaveCount(4);

  await page.locator('#stHealth').click();
  await expect(page.locator('.toast')).toContainText('ヘルスチェック');

  // AI要約（実LLM/デモ）: 数値は計算エンジン、AIは文章化のみ
  await page.locator('#stAiRun').click();
  await expect(page.locator('#stAiOut')).toContainText(/合格|是正/, { timeout: 20_000 });
  await expect(page.locator('#stAiOut')).not.toContainText('AI_ERROR');
});

test('V2.1 UI: AI出来形→人の承認→レポート→承認履歴→監査', async ({ page }) => {
  await login(page);
  await startTask(page, 'asbuilt', { render: true });
  const approval = page.locator('#mApprove');
  await expect(approval).toHaveClass(/show/, { timeout: 150_000 });
  await expect(page.locator('#apTitle')).toContainText('出来形管理帳票');
  await page.locator('#apYes').click();
  const report = page.locator('#mReport');
  await expect(report).toHaveClass(/show/, { timeout: 30_000 });
  await expect(page.locator('#repBody')).toContainText('出来形管理帳票');
  await page.locator('#mReport .x').click();

  await page.locator('#nav .nb[data-pg="approvals"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'approvals');
  await expect(page.locator('#apHist tbody tr').first()).toContainText('出来形管理帳票');

  await page.locator('#nav .nb[data-pg="viewer"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'viewer');
  await page.locator('#tabs button[data-p="audit"]').click();
  await expect(page.locator('#audList .au').first()).toBeVisible({ timeout: 15_000 });
});

/** サーバの承認系 POST（run 登録・判断）を記録する。 */
function trackApprovalPosts(page: Page) {
  const posts: string[] = [];
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname;
    if (
      req.method() === 'POST' &&
      /\/api\/(sites\/[^/]+\/runs|approvals\/[^/]+\/decision)$/.test(path)
    ) {
      posts.push(path);
    }
  });
  return posts;
}

test('回帰A: サーバ未対応タスク（土量計算）はサーバに登録せずデモのみと表示する', async ({
  page,
}) => {
  const posts = trackApprovalPosts(page);
  await login(page);
  await expect(page.locator('.task[data-sc="earthwork"]')).toContainText(
    'デモのみ（保存されません）',
  );
  await startTask(page, 'earthwork');
  await expect(page.locator('#mApprove')).toHaveClass(/show/, { timeout: 150_000 });
  await expect(page.locator('#sasApDemo')).toBeVisible();
  await page.locator('#apYes').click();
  await expect(page.locator('#mReport')).toHaveClass(/show/, { timeout: 30_000 });
  await expect(page.locator('#repBody')).toContainText('【デモのみ（保存されません）】土量計算');
  expect(posts).toEqual([]);
});

type BridgeWindow = {
  __SAS_BRIDGE__: {
    state: { approvals: Array<{ id: string; status: string }>; approvalsCursor: string | null };
  };
};

const pendingCount = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as BridgeWindow).__SAS_BRIDGE__.state.approvals.filter(
        (a) => a.status === 'pending',
      ).length,
  );

async function runAsbuiltUntilApproval(page: Page) {
  await startTask(page, 'asbuilt');
  await expect(page.locator('#mApprove')).toHaveClass(/show/, { timeout: 150_000 });
  // サーバに登録される業務の承認には「デモのみ」を表示しない
  await expect(page.locator('#sasApDemo')).toBeHidden();
}

test('回帰B: 承認待ち中の停止は却下せず保留（pending）にする', async ({ page }) => {
  const posts = trackApprovalPosts(page);
  await login(page);
  const before = await pendingCount(page);
  await runAsbuiltUntilApproval(page);
  // モーダルがマウス操作を覆うため、停止ボタンはキーボードで操作する。
  await page.locator('#cStop').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#mApprove')).not.toHaveClass(/show/);
  await expect(page.locator('#toasts')).toContainText('保留（承認待ちのまま）');
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(page.locator('#p-think')).toContainText('承認依頼は承認待ちのままです');
  expect(posts.filter((path) => path.endsWith('/decision'))).toEqual([]);
  await expect.poll(() => pendingCount(page)).toBe(before + 1);
});

test('回帰B: 判断の送信失敗は却下と区別して説明する', async ({ page }) => {
  await page.route('**/api/approvals/*/decision', (route) =>
    route.fulfill({
      status: 500,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'INTERNAL', message: 'テスト用の失敗' } }),
    }),
  );
  await login(page);
  await runAsbuiltUntilApproval(page);
  await page.locator('#apYes').click();
  const thought = page.locator('#p-think');
  await expect(thought).toContainText('却下ではありません', { timeout: 30_000 });
  await expect(thought).not.toContainText('承認されなかった');
});

test('回帰B: 判断の送信中の停止は、確定した結果を停止扱いにしない', async ({ page }) => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/approvals/*/decision', async (route) => {
    await held;
    await route.continue();
  });
  await login(page);
  await runAsbuiltUntilApproval(page);
  const request = page.waitForRequest('**/api/approvals/*/decision');
  await page.locator('#apYes').click();
  await request;
  await page.locator('#cStop').click();
  release();
  await expect(page.locator('#toasts')).toContainText('結果を反映します');
  await expect(page.locator('#agState')).toContainText('待機中', { timeout: 60_000 });
  await expect(page.locator('#p-think')).not.toContainText('停止しました');
});

test('承認の保留ボタンは判断を送らず承認待ちに残し、Esc・背景クリックも却下にしない', async ({
  page,
}) => {
  const posts = trackApprovalPosts(page);
  await login(page);
  const before = await pendingCount(page);
  await runAsbuiltUntilApproval(page);
  const modal = page.locator('#mApprove');
  await page.keyboard.press('Escape');
  await modal.click({ position: { x: 5, y: 5 } });
  await expect(modal).toHaveClass(/show/);

  await page.locator('#apHold').click();
  await expect(modal).not.toHaveClass(/show/);
  await expect(page.locator('#toasts')).toContainText('保留・未確定：盛土 出来形管理');
  await expect(page.locator('#agState')).toContainText('待機中');
  const thought = page.locator('#p-think');
  await expect(thought).toContainText('保留にしたため、帳票は確定していません');
  await expect(thought).toContainText('承認待ちのままです');
  await expect(thought).not.toContainText('停止しました');
  await expect(thought).not.toContainText('却下されたため');
  await expect(page.locator('.task[data-sc="asbuilt"]')).not.toHaveClass(/done/);
  expect(posts.filter((path) => path.endsWith('/decision'))).toEqual([]);
  await expect.poll(() => pendingCount(page)).toBe(before + 1);
});

test('デモのみの業務の保留はサーバへ送らず、承認待ちに残ると表示しない', async ({ page }) => {
  const posts = trackApprovalPosts(page);
  await login(page);
  await startTask(page, 'earthwork');
  await expect(page.locator('#mApprove')).toHaveClass(/show/, { timeout: 150_000 });
  await page.locator('#apHold').click();
  const thought = page.locator('#p-think');
  await expect(thought).toContainText('保留にしたため、計算結果は確定していません');
  await expect(thought).toContainText('承認待ち・監査ログには残りません');
  await expect(thought).not.toContainText('承認待ちのままです');
  await expect(page.locator('#agState')).toContainText('待機中');
  expect(posts).toEqual([]);
});

test('却下は保留・権限なしと区別して表示する', async ({ page }) => {
  await login(page);
  const before = await pendingCount(page);
  await runAsbuiltUntilApproval(page);
  const request = page.waitForRequest('**/api/approvals/*/decision');
  await page.locator('#apNo').click();
  expect((await request).postDataJSON()).toEqual({ decision: 'reject' });
  await expect(page.locator('#toasts')).toContainText('却下・未確定：盛土 出来形管理');
  const thought = page.locator('#p-think');
  await expect(thought).toContainText('却下されたため、帳票は確定していません');
  await expect(thought).not.toContainText('保留にしたため');
  await expect(thought).not.toContainText('承認権限がないため');
  await expect.poll(() => pendingCount(page)).toBe(before);
});

test('承認権限がない場合は承認待ちへの登録と表示し、却下と区別する', async ({ page }) => {
  await page.route('**/cdn-cgi/access/get-identity', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ email: 'staff@example.com' }),
    }),
  );
  const posts = trackApprovalPosts(page);
  await login(page);
  const before = await pendingCount(page);
  await startTask(page, 'asbuilt');
  await expect(page.locator('#toasts')).toContainText('承認待ち・未確定：盛土 出来形管理', {
    timeout: 150_000,
  });
  const thought = page.locator('#p-think');
  await expect(thought).toContainText('承認権限がないため、帳票は確定していません');
  await expect(thought).toContainText('承認待ちに登録しました');
  await expect(thought).not.toContainText('却下されたため');
  await expect(page.locator('#mApprove')).not.toHaveClass(/show/);
  expect(posts.filter((path) => path.endsWith('/decision'))).toEqual([]);
  await expect.poll(() => pendingCount(page)).toBe(before + 1);
});

async function asManagerIdentity(page: Page) {
  await page.route('**/cdn-cgi/access/get-identity', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ email: 'manager@example.com' }),
    }),
  );
}

test('回帰C: 統制画面はサーバの監査記録のみを表示し、サーバ検証を使う', async ({ page }) => {
  await asManagerIdentity(page);
  await login(page);
  // ロール切替は以前クライアント独自の監査レコードを追加していた操作
  await page.locator('#roleBtn').click();
  await page.locator('#roleMenu .ritem[data-r="it"]').click();
  await page.locator('#nav .nb[data-pg="governance"]').click();
  await expect(page.locator('#audTbl tbody tr').first()).toBeVisible();
  await expect(page.locator('#chT')).toBeDisabled();
  await expect(page.locator('#sasTamperNote')).toContainText('実データモードでは使えません');

  const verifyRequest = page.waitForRequest('**/api/audit/verify');
  await page.locator('#chV').click();
  await verifyRequest;
  await expect(page.locator('#chainRes')).toContainText('サーバ検証OK');
  await expect(page.locator('#chainRes')).not.toContainText('改ざんを検知');

  const hashes = await page.evaluate(() =>
    (window as unknown as { __SAS_APP: { AUD: Array<{ hash: string }> } }).__SAS_APP.AUD.map(
      (e) => e.hash,
    ),
  );
  expect(hashes.length).toBeGreaterThan(0);
  expect(hashes.every((h) => /^[0-9a-f]{64}$/.test(h))).toBe(true);
});

test('回帰D: ホームKPIは画面遷移・ロール切替後も実値、模擬通知タイマーは1本', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __feedTimers: number };
    w.__feedTimers = 0;
    const original = window.setInterval.bind(window);
    window.setInterval = ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === 12000) w.__feedTimers += 1;
      return original(handler, ms, ...args);
    }) as typeof window.setInterval;
  });
  await asManagerIdentity(page);
  await login(page);
  await expect(page.locator('#sasSitePicker')).toBeAttached(); // 起動後処理の完了
  const kpis = page.locator('#kpis');
  const expectRealKpis = async () => {
    await expect(kpis).toContainText('現場数');
    await expect(kpis).not.toContainText('今週の3D更新');
  };
  await expectRealKpis();

  await page.locator('#nav .nb[data-pg="viewer"]').click();
  await page.locator('#nav .nb[data-pg="dash"]').click();
  await expectRealKpis();

  await page.locator('#roleBtn').click();
  await page.locator('#roleMenu .ritem[data-r="hq"]').click();
  await expect(page.locator('#dashHello')).toContainText('本社');
  await expectRealKpis();

  const timers = await page.evaluate(
    () => (window as unknown as { __feedTimers: number }).__feedTimers,
  );
  expect(timers).toBe(1);
});

/** 安全離隔チェックを承認モーダルまで進める。 */
async function runSafetyUntilApproval(page: Page) {
  await startTask(page, 'safety');
  await expect(page.locator('#mApprove')).toHaveClass(/show/, { timeout: 150_000 });
  await expect(page.locator('#apTitle')).toHaveText('重機の安全離隔アラートを確認'); // サーバの見出し
}

const excavatorPaused = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __SAS_CORE: { sim: { excPaused: boolean } } }).__SAS_CORE.sim
        .excPaused,
  );

/** 思考ログは実行をまたいで残るため、今回の実行の結果は最後の発言で確認する。 */
const lastMessage = (page: Page) => page.locator('#p-think .msg').last();

test('安全離隔の保留はアラートを送らず、再実行して承認すると前回の理由が残らない', async ({
  page,
}) => {
  const posts = trackApprovalPosts(page);
  await login(page);
  const before = await pendingCount(page);
  await runSafetyUntilApproval(page);
  await page.locator('#apHold').click();
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('保留にしたため、アラートは送信していません');
  await expect(lastMessage(page)).toContainText('監視は継続可能です');
  await expect(page.locator('#toasts')).not.toContainText('旋回一時停止（デモ）');
  await expect(page.locator('.task[data-sc="safety"]')).not.toHaveClass(/done/);
  expect(await excavatorPaused(page)).toBe(false);
  expect(posts.filter((path) => path.endsWith('/decision'))).toEqual([]);
  await expect.poll(() => pendingCount(page)).toBe(before + 1);

  await runSafetyUntilApproval(page);
  await page.locator('#apYes').click();
  await expect(page.locator('#toasts')).toContainText('タスク完了：重機 安全離隔チェック', {
    timeout: 30_000,
  });
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('アラートを送信し、旋回を一時停止しました');
  await expect(lastMessage(page)).not.toContainText('保留にしたため');
  await expect(page.locator('#toasts')).not.toContainText('保留・未確定');
  await expect(page.locator('.task[data-sc="safety"]')).toHaveClass(/done/);
  expect(await excavatorPaused(page)).toBe(true);
});

test('安全離隔の却下は reject を送り、重機を停止扱いにしない', async ({ page }) => {
  await login(page);
  const before = await pendingCount(page);
  await runSafetyUntilApproval(page);
  const request = page.waitForRequest('**/api/approvals/*/decision');
  await page.locator('#apNo').click();
  expect((await request).postDataJSON()).toEqual({ decision: 'reject' });
  await expect(page.locator('#toasts')).toContainText('却下・未確定：重機 安全離隔チェック');
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('却下されたため、アラートは送信していません');
  await expect(page.locator('#toasts')).not.toContainText('旋回一時停止（デモ）');
  await expect(page.locator('.task[data-sc="safety"]')).not.toHaveClass(/done/);
  expect(await excavatorPaused(page)).toBe(false);
  await expect.poll(() => pendingCount(page)).toBe(before);
});

/* ---- 別の利用者が先に判断した場合 ---- */

// サーバは書き込み系の Origin を検査する。APIから直接送る場合は明示する。
const ORIGIN = { origin: 'http://127.0.0.1:7440' };

async function decideElsewhere(page: Page, id: string, decision: 'approve' | 'reject') {
  const res = await page.request.post(`/api/approvals/${id}/decision`, {
    headers: ORIGIN,
    data: { decision },
  });
  expect(res.status()).toBe(200);
}

/** 承認モーダルまで進め、登録された承認依頼の id を返す。 */
async function openAsbuiltApproval(page: Page) {
  const registered = page.waitForResponse('**/api/sites/*/runs', { timeout: 150_000 });
  await runAsbuiltUntilApproval(page);
  const body = (await (await registered).json()) as { run: { approval: { id: string } } };
  return body.run.approval.id;
}

test('保留する前に他の利用者が承認していた場合は、承認待ちに残ると表示しない', async ({ page }) => {
  await login(page);
  const id = await openAsbuiltApproval(page);
  await decideElsewhere(page, id, 'approve');
  await page.locator('#apHold').click();
  await expect(page.locator('#toasts')).toContainText('他の利用者が承認済みです');
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('他の利用者が承認済みです');
  await expect(lastMessage(page)).not.toContainText('承認待ちのまま');
  await expect(page.locator('#toasts')).not.toContainText('承認待ちに残っています');
  await expect(page.locator('.task[data-sc="asbuilt"]')).not.toHaveClass(/done/);
});

test('判断の送信前に他の利用者が却下していた場合は、送信失敗や承認と区別する', async ({ page }) => {
  await login(page);
  const id = await openAsbuiltApproval(page);
  await decideElsewhere(page, id, 'reject');
  const response = page.waitForResponse('**/api/approvals/*/decision');
  await page.locator('#apYes').click();
  expect((await response).status()).toBe(409);
  await expect(page.locator('#toasts')).toContainText('他の利用者が却下済みです');
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('他の利用者が却下済みです');
  await expect(lastMessage(page)).not.toContainText('却下ではありません');
  await expect(page.locator('#toasts')).not.toContainText('承認しました');
  await expect(page.locator('#mReport')).not.toHaveClass(/show/);
});

test('承認画面で判断済みの依頼を操作すると、他の利用者が判断済みと表示して一覧を更新する', async ({
  page,
}) => {
  await login(page);
  const registered = await page.request.post('/api/sites/site-a/runs', {
    headers: ORIGIN,
    data: { task: 'asbuilt' },
  });
  expect(registered.ok()).toBe(true);
  const { run } = (await registered.json()) as { run: { approval: { id: string } } };
  const id = run.approval.id;
  await login(page); // 画面の一覧へ登録内容を取り込む
  await page.locator('#nav .nb[data-pg="approvals"]').click();
  const approve = page.locator(`#apPend [data-dec="${id}"][data-ok="1"]`);
  await expect(approve).toBeVisible();
  await decideElsewhere(page, id, 'reject');
  await approve.click();
  await expect(page.locator('#toasts')).toContainText('他の利用者が判断済みです（却下済み）');
  await expect(approve).toHaveCount(0);
  await expect(page.locator('#apHist')).toContainText(id);
});

/* ---- ホームの実行件数グラフ ---- */

type Activity = {
  weeklyRuns: Array<{ weekStart: string; count: number }>;
  runsByTask30d: { asbuilt: number; safety: number };
};

async function serverActivity(page: Page) {
  const res = await page.request.get('/api/dashboard');
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { activity: Activity }).activity;
}

async function expectCharts(page: Page, activity: Activity) {
  const { asbuilt, safety } = activity.runsByTask30d;
  const legend = page.locator('#donutLeg');
  await expect(legend.locator('[data-task="asbuilt"] b')).toHaveText(String(asbuilt));
  await expect(legend.locator('[data-task="safety"] b')).toHaveText(String(safety));
  await expect(legend.locator('[data-task="earthwork"] b')).toHaveText('デモのみ');
  await expect(legend.locator('[data-task="inspect"] b')).toHaveText('デモのみ');
  await expect(page.locator('#chDonut')).toContainText(String(asbuilt + safety));
  const bars = page.locator('#chWeek rect[data-week]');
  await expect(bars).toHaveCount(8);
  const shown = await bars.evaluateAll((els) =>
    els.map((el) => ({
      weekStart: el.getAttribute('data-week'),
      count: Number(el.getAttribute('data-count')),
    })),
  );
  expect(shown).toEqual(activity.weeklyRuns);
  const dash = page.locator('#pg-dash');
  await expect(dash).toContainText('AI実行件数（週次・直近8週）');
  await expect(dash).toContainText('業務別 AI実行件数（直近30日）');
  await expect(dash).not.toContainText('削減時間（全現場・週次');
  await expect(page.locator('#chWeek')).not.toContainText('W40');
}

test('ホームのグラフはサーバの実行件数を表示し、実行・遷移・ロール切替後も保つ', async ({
  page,
}) => {
  await asManagerIdentity(page);
  await login(page);
  await expect(page.locator('#sasSitePicker')).toBeAttached();
  const before = await serverActivity(page);
  await expectCharts(page, before);

  await runAsbuiltUntilApproval(page);
  await page.locator('#apHold').click();
  await expect(page.locator('#agState')).toContainText('待機中');
  const after = await serverActivity(page);
  expect(after.runsByTask30d.asbuilt).toBe(before.runsByTask30d.asbuilt + 1);

  await page.locator('#nav .nb[data-pg="dash"]').click();
  await expectCharts(page, after);

  await page.locator('#roleBtn').click();
  await page.locator('#roleMenu .ritem[data-r="hq"]').click();
  await expect(page.locator('#dashHello')).toContainText('本社');
  await expectCharts(page, after);
});

/** bootstrap の activity を差し替える（undefined は項目なしの応答）。 */
async function stubActivity(page: Page, activity: Activity | undefined) {
  await page.route('**/api/bootstrap', async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { dashboard: { activity?: Activity } };
    body.dashboard.activity = activity;
    await route.fulfill({ response, json: body });
  });
}

test('ホームのグラフは全て0件なら「実行なし」と表示する', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubActivity(page, {
    weeklyRuns: Array.from({ length: 8 }, (_, i) => ({
      weekStart: `2026-01-${String(i + 1).padStart(2, '0')}`,
      count: 0,
    })),
    runsByTask30d: { asbuilt: 0, safety: 0 },
  });
  await login(page);
  await expect(page.locator('#chWeek')).toContainText('実行なし');
  await expect(page.locator('#chDonut')).toContainText('実行なし');
  await expect(page.locator('#donutLeg [data-task="earthwork"] b')).toHaveText('デモのみ');
  const markup = await page.locator('#chWeek, #chDonut').evaluateAll((els) => {
    return els.map((el) => el.innerHTML).join('');
  });
  expect(markup).not.toContain('NaN');
  expect(errors).toEqual([]);
});

test('ホームのグラフは activity が無い応答では「未取得」と表示し、固定値を出さない', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await stubActivity(page, undefined);
  await login(page);
  await expect(page.locator('#chWeek')).toHaveText('未取得');
  await expect(page.locator('#chDonut')).toContainText('未取得');
  await expect(page.locator('#donutLeg [data-task="asbuilt"] b')).toHaveText('—');
  await expect(page.locator('#donutLeg [data-task="safety"] b')).toHaveText('—');
  await expect(page.locator('#kpis')).toContainText('現場数');
  expect(errors).toEqual([]);
});

/* ---- ホームのサンプル表示 ---- */

test('ホームは模擬通知ではなく監査記録を表示し、サンプル部分を明示する', async ({ page }) => {
  await login(page);
  await expect(page.locator('#sasSitePicker')).toBeAttached();
  const feed = page.locator('#feed');
  await expect(feed.locator('.fi[data-seq]').first()).toBeVisible();
  await expect(page.locator('#pg-dash')).toContainText('最近の操作記録（監査ログ）');
  await expect(page.locator('#pg-dash')).not.toContainText('LIVE（模擬）');
  await expect(feed).not.toContainText('412枚');
  // 原本の模擬通知が追記されても、監査記録の表示を保ち、一覧を描き直さない。
  await feed
    .locator('.fi[data-seq]')
    .first()
    .evaluate((el) => el.setAttribute('data-kept', '1'));
  // 先行テストの記録で一覧は上限の14件。原本が末尾を削る経路を通す前提を確かめる。
  const shown = await feed.locator('.fi[data-seq]').count();
  expect(shown).toBe(14);
  await page.evaluate(() => {
    (window as unknown as { SAS: { emit: (t: string, d: unknown) => void } }).SAS.emit('notify', {
      ic: 'bell',
      c: '#fff',
      title: 'テスト用の模擬通知',
      body: '',
    });
  });
  await expect(feed).not.toContainText('テスト用の模擬通知');
  await expect(feed.locator('.fi[data-seq]')).toHaveCount(shown);
  await expect(feed.locator('.fi[data-kept="1"]')).toHaveCount(1);
  await expect(page.locator('#sites .sas-sample')).toHaveCount(5);
  await expect(page.locator('#sites')).not.toContainText('アラート');
  await expect(page.locator('#kpis')).toContainText('削減時間（仮係数の試算）');
  await expect(page.locator('#roleCard')).toContainText('（模擬）');
  // 監査ログ画面を持たないロールには、記録の内容を出さない。
  await page.locator('#roleBtn').click();
  await page.locator('#roleMenu .ritem[data-r="field"]').click();
  await expect(feed).toContainText('このロールでは表示しません');
  await expect(feed.locator('.fi')).toHaveCount(0);
});

/* ---- 停止・保留の直前の実際の競合と、状態を取得できない場合 ---- */

/** 画面とは Cookie を共有しない別セッションの現場代理人。 */
async function otherManager(baseURL: string | undefined) {
  const api = await request.newContext({ baseURL, extraHTTPHeaders: ORIGIN });
  const res = await api.post('/api/auth/login', {
    data: { email: 'manager@example.com', password: 'SasManager!2026' },
  });
  expect(res.status()).toBe(200);
  return api;
}

async function decideAs(api: APIRequestContext, id: string, decision: 'approve' | 'reject') {
  const res = await api.post(`/api/approvals/${id}/decision`, { data: { decision } });
  expect(res.status()).toBe(200);
}

/** モーダルがマウス操作を覆うため、停止ボタンはキーボードで操作する。 */
async function pressStop(page: Page) {
  await page.locator('#cStop').focus();
  await page.keyboard.press('Enter');
}

const failReload = (page: Page) =>
  page.route(
    (url) => url.pathname === '/api/bootstrap',
    (route) => route.abort(),
  );
const failStatus = (page: Page, id: string) =>
  page.route(
    (url) => url.pathname === `/api/approvals/${id}`,
    (route) => route.abort(),
  );

for (const [name, act] of [
  ['停止', pressStop],
  ['保留', (page: Page) => page.locator('#apHold').click()],
] as const) {
  test(`${name}の直前に別セッションが却下した場合は、その結果を表示する`, async ({
    page,
    baseURL,
  }) => {
    const posts = trackApprovalPosts(page);
    await login(page);
    const id = await openAsbuiltApproval(page);
    const other = await otherManager(baseURL);
    await decideAs(other, id, 'reject');
    await other.dispose();
    await act(page);
    await expect(page.locator('#toasts')).toContainText('他の利用者が却下済みです');
    await expect(page.locator('#agState')).toContainText('待機中');
    await expect(lastMessage(page)).toContainText('他の利用者が却下済みです');
    await expect(lastMessage(page)).not.toContainText('承認待ちのまま');
    await expect(page.locator('#toasts')).not.toContainText('承認待ちに残っています');
    await expect(page.locator('#toasts')).not.toContainText('保留（承認待ちのまま）');
    expect(posts.filter((path) => path.endsWith('/decision'))).toEqual([]);
  });
}

test('保留時に再読込だけが失敗しても、依頼の状態が取れれば承認待ちと表示する', async ({ page }) => {
  await login(page);
  await openAsbuiltApproval(page);
  await failReload(page);
  await page.locator('#apHold').click();
  await expect(page.locator('#toasts')).toContainText('最新の状態を再読込できませんでした');
  await expect(page.locator('#toasts')).toContainText('承認依頼は承認待ちに残っています');
  await expect(lastMessage(page)).toContainText('承認依頼は承認待ちのままです');
});

test('保留時に依頼の状態を取得できなければ、承認待ちのままと断定しない', async ({ page }) => {
  await login(page);
  const id = await openAsbuiltApproval(page);
  await failStatus(page, id);
  await page.locator('#apHold').click();
  await expect(page.locator('#toasts')).toContainText(
    '保留にしました。最新の状態を確認できません。承認画面で確認してください',
  );
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('最新の状態を確認できません');
  await expect(lastMessage(page)).not.toContainText('承認待ちのまま');
  await expect(page.locator('#toasts')).not.toContainText('承認待ちに残っています');
});

test('停止時に再読込と状態取得が失敗した場合は、状態を確認できないと表示する', async ({ page }) => {
  await login(page);
  const id = await openAsbuiltApproval(page);
  await failReload(page);
  await failStatus(page, id);
  await pressStop(page);
  await expect(page.locator('#toasts')).toContainText(
    '停止しました。最新の状態を確認できません。承認画面で確認してください',
  );
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('最新の状態を確認できません');
  await expect(page.locator('#toasts')).not.toContainText('保留（承認待ちのまま）');
});

test('判断済みの依頼で状態を取得できない場合は、結果を決めつけずに判断済みと表示する', async ({
  page,
  baseURL,
}) => {
  await login(page);
  const id = await openAsbuiltApproval(page);
  const other = await otherManager(baseURL);
  await decideAs(other, id, 'reject');
  await other.dispose();
  await failReload(page);
  await failStatus(page, id);
  const response = page.waitForResponse('**/api/approvals/*/decision');
  await page.locator('#apYes').click();
  expect((await response).status()).toBe(409);
  await expect(page.locator('#toasts')).toContainText('他の利用者が判断済みです');
  await expect(page.locator('#agState')).toContainText('待機中');
  await expect(lastMessage(page)).toContainText('他の利用者が判断済みです');
  await expect(lastMessage(page)).not.toContainText('承認済み');
  await expect(lastMessage(page)).not.toContainText('却下済み');
  await expect(lastMessage(page)).not.toContainText('却下ではありません');
});

/* ---- 承認一覧の「さらに読み込む」（件数を増やすためファイルの最後に置く） ---- */

const loadedIds = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as BridgeWindow).__SAS_BRIDGE__.state.approvals.map((a) => a.id),
  );

async function openApprovalsPage(page: Page) {
  await login(page);
  await expect(page.locator('#sasSitePicker')).toBeAttached();
  await page.locator('#nav .nb[data-pg="approvals"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'approvals');
}

async function serverApprovals(api: APIRequestContext) {
  type Item = { id: string; status: string };
  const all: Item[] = [];
  let cursor: string | undefined;
  do {
    const res = await api.get(`/api/approvals?status=all${cursor ? `&cursor=${cursor}` : ''}`);
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { approvals: Item[]; nextCursor?: string };
    all.push(...body.approvals);
    cursor = body.nextCursor;
  } while (cursor);
  return all;
}

test('承認画面は100件を超える依頼を「さらに読み込む」で表示し、判断後も保つ', async ({
  page,
  baseURL,
}) => {
  const other = await otherManager(baseURL);
  for (let i = 0; i < 101; i += 1) {
    const res = await other.post('/api/sites/site-a/runs', { data: { task: 'asbuilt' } });
    expect(res.status()).toBe(201);
  }
  const all = await serverApprovals(other);
  const pending = all.filter((a) => a.status === 'pending').length;
  expect(all.length).toBeGreaterThan(100);

  await openApprovalsPage(page);
  expect(await loadedIds(page)).toHaveLength(100);
  await expect(page.locator('#apBadge')).toHaveText(String(pending));
  await expect(page.locator('#sasApMore')).toContainText(`全体の承認待ち ${pending} 件`);
  await page.locator('#sasApMoreBtn').click();
  await expect(page.locator('#sasApMoreBtn')).toHaveCount(0);
  expect(await loadedIds(page)).toEqual(all.map((a) => a.id));
  await expect(page.locator('#apBadge')).toHaveText(String(pending));

  // 2ページ目の依頼を判断しても、読み込んだ範囲は維持される。
  const old = all.slice(100).find((a) => a.status === 'pending') ?? all[99];
  await page.locator(`#apPend [data-dec="${old.id}"][data-ok="0"]`).click();
  await expect(page.locator('#apHist')).toContainText(old.id);
  expect(await loadedIds(page)).toHaveLength(all.length);
  await expect(page.locator('#apBadge')).toHaveText(String(pending - 1));
  await other.dispose();
});

test('nextCursor を返さない旧版APIでは「さらに読み込む」を出さずに表示する', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.route(
    (url) => url.pathname === '/api/approvals',
    async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as { nextCursor?: string };
      delete body.nextCursor;
      await route.fulfill({ response, json: body });
    },
  );
  await openApprovalsPage(page);
  await expect(page.locator('#apPend .apc').first()).toBeVisible();
  await expect(page.locator('#sasApMoreBtn')).toHaveCount(0);
  expect(await loadedIds(page)).toHaveLength(100);
  expect(errors).toEqual([]);
});

test('読み込みの途中でAPIが旧版へ戻っても、重複せずに終端にする', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await openApprovalsPage(page);
  await expect(page.locator('#sasApMoreBtn')).toBeVisible();
  // 旧版は cursor を無視して先頭を返し、nextCursor を付けない。
  await page.route(
    (url) => url.pathname === '/api/approvals' && url.searchParams.has('cursor'),
    async (route) => {
      const url = new URL(route.request().url());
      url.searchParams.delete('cursor');
      const response = await route.fetch({ url: url.toString() });
      const body = (await response.json()) as { nextCursor?: string };
      delete body.nextCursor;
      await route.fulfill({ response, json: body });
    },
  );
  await page.locator('#sasApMoreBtn').click();
  await expect(page.locator('#sasApMoreBtn')).toHaveCount(0);
  const ids = await loadedIds(page);
  expect(ids).toHaveLength(100);
  expect(new Set(ids).size).toBe(100);
  expect(errors).toEqual([]);
});

test('一覧の再読込中に「さらに読み込む」が終わっても、読み込んだページを失わない', async ({
  page,
  baseURL,
}) => {
  const other = await otherManager(baseURL);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await openApprovalsPage(page);
  await expect(page.locator('#sasApMoreBtn')).toBeVisible();

  // 判断後の再読込で、承認一覧は取れたが監査記録の取得を待っている間に、続きを読み込ませる。
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  await page.route(
    (url) => url.pathname === '/api/audit',
    async (route) => {
      held += 1;
      await gate;
      await route.continue();
    },
  );
  const target = page.locator('#apPend [data-dec][data-ok="0"]').first();
  const firstPage = page.waitForResponse((res) => {
    const url = new URL(res.url());
    return url.pathname === '/api/approvals' && !url.searchParams.has('cursor');
  });
  await target.click();
  await firstPage;
  await expect.poll(() => held).toBeGreaterThan(0);
  await page.locator('#sasApMoreBtn').click();
  await expect.poll(async () => (await loadedIds(page)).length).toBeGreaterThan(100);
  release();

  const all = await serverApprovals(other);
  await expect.poll(() => loadedIds(page)).toEqual(all.map((a) => a.id));
  await expect(page.locator('#sasApMoreBtn')).toHaveCount(0);
  expect(errors).toEqual([]);
  await other.dispose();
});

test('「さらに読み込む」の途中で新しい依頼が入り区切りが変わっても、重複も欠落もなく読み込む', async ({
  page,
  baseURL,
}) => {
  const other = await otherManager(baseURL);
  // 前のテストで作った依頼により2ページ目がある前提（1件足しても2ページに収まる）。
  const count = (await serverApprovals(other)).length;
  expect(count).toBeGreaterThan(100);
  expect(count).toBeLessThan(200);
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await openApprovalsPage(page);
  await expect(page.locator('#sasApMoreBtn')).toBeVisible();
  const cursorOf = () =>
    page.evaluate(() => (window as unknown as BridgeWindow).__SAS_BRIDGE__.state.approvalsCursor);
  const before = await cursorOf();

  // 続きの取得（古い区切り）を止めておく。
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  await page.route(
    (url) => url.pathname === '/api/approvals' && url.searchParams.has('cursor'),
    async (route) => {
      held += 1;
      await gate;
      await route.continue();
    },
  );
  await page.locator('#sasApMoreBtn').click();
  await expect.poll(() => held).toBe(1);

  // その間に別の利用者が依頼を出し、画面の一覧が取り直されて区切りが1件ずれる。
  const created = await other.post('/api/sites/site-a/runs', { data: { task: 'asbuilt' } });
  expect(created.status()).toBe(201);
  await page.locator('#apPend [data-dec][data-ok="0"]').first().click();
  await expect.poll(cursorOf).not.toBe(before);

  // 古い区切りの結果は混ぜず、新しい区切りから取り直す。
  release();
  await expect(page.locator('#sasApMoreBtn')).toHaveCount(0);
  const all = await serverApprovals(other);
  await expect.poll(() => loadedIds(page)).toEqual(all.map((a) => a.id));
  expect(held).toBeGreaterThanOrEqual(2);
  await expect(page.locator('#toasts')).not.toContainText('続きを読み込めませんでした');
  expect(errors).toEqual([]);
  await other.dispose();
});
