import { expect, test, type Page } from '@playwright/test';

// 主要な導線だけを確認する。詳細な振る舞いは v21.spec.ts（Chromium）が受け持つ。
async function login(page: Page) {
  await page.goto('/');
  await expect(page.locator('#boot')).toHaveClass(/hide/, { timeout: 60_000 });
  await expect(page.locator('body')).toHaveAttribute('data-page', 'dash', { timeout: 60_000 });
  await expect(page.locator('#sites .site')).toHaveCount(5);
  await expect(page.locator('#sasSitePicker')).toBeAttached(); // 起動後処理の完了
}

let errors: string[] = [];
test.beforeEach(({ page }) => {
  errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
});
test.afterEach(() => {
  expect(errors).toEqual([]);
});

test('ログインしてダッシュボードを表示する', async ({ page }) => {
  await login(page);
  await expect(page.locator('#bdgAi')).toHaveText(/AI:\s*DEMO/);
  await expect(page.locator('#chWeek rect[data-week]')).toHaveCount(8);
});

test('現場を選択して3Dビューへ移る', async ({ page }) => {
  await login(page);
  await page.locator('#sites .site').nth(1).click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'viewer');
  await expect(page.locator('#sasSiteSelect')).toHaveValue('site-b');
});

test('承認画面を表示する', async ({ page }) => {
  await login(page);
  await page.locator('#nav .nb[data-pg="approvals"]').click();
  await expect(page.locator('body')).toHaveAttribute('data-page', 'approvals');
  await expect(page.locator('#apPend')).toBeVisible();
  await expect(page.locator('#apHist table')).toBeVisible();
});

test('テーマを切り替え、再読込後も保持する', async ({ page }) => {
  await login(page);
  const html = page.locator('html');
  const before = await html.getAttribute('data-theme');
  await page.locator('#themeBtn').click();
  const after = await html.getAttribute('data-theme');
  expect(after).not.toBe(before);
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', after!);
});
