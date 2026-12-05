import { expect, test, type Page } from '@playwright/test';

async function login(page: Page) {
  await page.goto('/');
  await expect(page.locator('#boot')).toHaveClass(/hide/, { timeout: 25_000 });
  await expect(page.locator('body')).toHaveAttribute('data-page', 'dash', { timeout: 25_000 });
  await expect(page.locator('#sites .site')).toHaveCount(5);
  await expect(page.locator('#btnLogout')).toBeVisible({ timeout: 15_000 });
}

test.describe.configure({ mode: 'serial' });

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
  await login(page);
  await expect(page.locator('#bdgAccess')).toContainText('Access 認証済み');
  await expect(page.locator('#roleName')).toHaveText('現場担当者');
  await page.locator('#roleBtn').click();
  await expect(page.locator('#roleMenu .ritem')).toHaveCount(1);
  await expect(page.locator('#roleMenu .ritem')).toContainText('現場担当者');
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
  await expect(page.locator('#roleName')).toHaveText('現場代理人・所長');
  await page.locator('#roleBtn').click();
  await expect(page.locator('#roleMenu .ritem')).toHaveCount(3);
  await page.locator('#roleMenu .ritem[data-r="hq"]').click();
  await expect(page.locator('#roleName')).toHaveText('本社（工務・安全・品質）');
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
  await page.locator('#nav .nb[data-pg="viewer"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'viewer');
  await page.locator('.task[data-sc="asbuilt"]').click();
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
  await page.locator('#nav .nb[data-pg="viewer"]').click();
  const task = page.locator('.task[data-sc="earthwork"]');
  await expect(task).toContainText('デモのみ（保存されません）');
  await task.click();
  await expect(page.locator('#mApprove')).toHaveClass(/show/, { timeout: 150_000 });
  await expect(page.locator('#sasApDemo')).toBeVisible();
  await page.locator('#apYes').click();
  await expect(page.locator('#mReport')).toHaveClass(/show/, { timeout: 30_000 });
  await expect(page.locator('#repBody')).toContainText('【デモのみ（保存されません）】土量計算');
  expect(posts).toEqual([]);
});

type BridgeWindow = {
  __SAS_BRIDGE__: { state: { approvals: Array<{ status: string }> } };
};

const pendingCount = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as BridgeWindow).__SAS_BRIDGE__.state.approvals.filter(
        (a) => a.status === 'pending',
      ).length,
  );

async function runAsbuiltUntilApproval(page: Page) {
  await page.locator('#nav .nb[data-pg="viewer"]').click();
  await page.locator('.task[data-sc="asbuilt"]').click();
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
  await page.locator('#nav .nb[data-pg="viewer"]').click();
  await page.locator('.task[data-sc="earthwork"]').click();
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
  await runAsbuiltUntilApproval(page);
  await page.locator('#apNo').click();
  await expect(page.locator('#toasts')).toContainText('却下・未確定：盛土 出来形管理');
  const thought = page.locator('#p-think');
  await expect(thought).toContainText('却下されたため、帳票は確定していません');
  await expect(thought).not.toContainText('保留にしたため');
  await expect(thought).not.toContainText('承認権限がないため');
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
  await page.locator('#nav .nb[data-pg="viewer"]').click();
  await page.locator('.task[data-sc="asbuilt"]').click();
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
