#!/usr/bin/env node
/**
 * 軽量な負荷試験（依存なし・本番APIを叩く場合は読み取り系のみ）。
 *
 * 使い方:
 *   API_URL=http://127.0.0.1:7450 CONCURRENCY=10 DURATION_MS=10000 node scripts/load-test.mjs
 *
 * 送信レート: MAX_RPS（全ワーカー合計の1秒あたり送信数、既定15）。
 *   API の既定レート上限は 1200回/分（=20回/秒）なので、既定値では上限に当たらない。
 *   上限そのものや高い負荷を試すときは、共有の稼働インスタンスではなくローカルに別インスタンスを起動し、
 *   SAS_RATE_LIMIT_API_PER_MINUTE / SAS_RATE_LIMIT_AUTH_PER_MINUTE を上げてから MAX_RPS を上げる。
 *   レート制限を回避するヘッダや許可リストは使わない。
 *
 * 認証: デモアカウントでログインし、Cookie を各リクエストに付ける（読み取りのみ）。
 * 429: errors とは別に rateLimited として数え、Retry-After の間は全ワーカーの送信を止める。
 *      遅延の百分位にも含めない。
 * 出力: p50/p95/p99・エラー率・429件数・RPS の JSON。
 * 終了コード: 0=合格 / 1=エラー率 > ERROR_RATE_MAX / 2=ログイン失敗・設定不正 /
 *             3=429 の割合 > ERROR_RATE_MAX（上限に当たっており、測定結果を採用できない）
 */
import { setTimeout as sleep } from 'node:timers/promises';

const API = (process.env.API_URL ?? 'http://127.0.0.1:7450').replace(/\/$/, '');
const CONCURRENCY = Number(process.env.CONCURRENCY ?? 10);
const DURATION_MS = Number(process.env.DURATION_MS ?? 10_000);
const ERROR_RATE_MAX = Number(process.env.ERROR_RATE_MAX ?? 0.01);
const MAX_RPS = Number(process.env.MAX_RPS ?? 15);
const EMAIL = process.env.LOAD_EMAIL ?? 'manager@example.com';
const PASSWORD = process.env.LOAD_PASSWORD ?? 'SasManager!2026';
const PATHS = (process.env.LOAD_PATHS ?? '/api/bootstrap,/api/health').split(',');
const LOGIN_RETRIES = 2;

for (const [name, value, valid] of [
  ['MAX_RPS', MAX_RPS, MAX_RPS > 0],
  ['DURATION_MS', DURATION_MS, DURATION_MS > 0],
  ['CONCURRENCY', CONCURRENCY, Number.isInteger(CONCURRENCY) && CONCURRENCY > 0],
  ['ERROR_RATE_MAX', ERROR_RATE_MAX, ERROR_RATE_MAX >= 0 && ERROR_RATE_MAX <= 1],
]) {
  if (!Number.isFinite(value) || !valid) {
    console.error(`[load] ${name} の指定が不正です`);
    process.exit(2);
  }
}

/** Retry-After（秒）。無い・不正な場合は1秒。 */
function retryAfterMs(res) {
  const seconds = Number(res.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000;
}

async function signIn() {
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch(`${API}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    // Retry-After の無い 429（ログイン失敗回数の超過）は待っても短時間では解けない。
    if (res.status !== 429 || !res.headers.get('retry-after') || attempt >= LOGIN_RETRIES) {
      return res;
    }
    const wait = retryAfterMs(res);
    console.error(`[load] login rate limited; waiting ${wait / 1000}s`);
    await sleep(wait);
  }
}

const login = await signIn();
if (!login.ok) {
  console.error(`[load] login failed: ${login.status}`);
  process.exit(2);
}
const cookies = login.headers.getSetCookie?.() ?? [login.headers.get('set-cookie')].filter(Boolean);
const cookie = cookies.map((c) => String(c).split(';')[0]).join('; ');

const latencies = [];
let errors = 0;
let rateLimited = 0;
let requests = 0;
let sent = 0;
let nextSlot = 0;
let pausedUntil = 0;
const started = Date.now();
const deadline = started + DURATION_MS;

/** 全ワーカー共有の送信枠を待つ。期限内に枠が無ければ false。 */
async function acquireSlot() {
  for (;;) {
    const now = Date.now();
    const at = Math.max(now, nextSlot, pausedUntil);
    if (at >= deadline) return false;
    nextSlot = at + 1000 / MAX_RPS;
    if (at > now) await sleep(at - now);
    // 待っている間に別のワーカーが 429 を受けたら、枠を取り直す。
    if (Date.now() >= pausedUntil) return true;
  }
}

async function worker() {
  while (await acquireSlot()) {
    const path = PATHS[sent % PATHS.length];
    sent += 1;
    const t0 = performance.now();
    let limited = false;
    try {
      const res = await fetch(`${API}${path}`, { headers: { cookie } });
      if (res.status === 429) {
        limited = true;
        rateLimited += 1;
        pausedUntil = Math.max(pausedUntil, Date.now() + retryAfterMs(res));
      } else if (!res.ok) {
        errors += 1;
      }
      await res.arrayBuffer();
    } catch {
      errors += 1;
    }
    if (!limited) latencies.push(performance.now() - t0);
    requests += 1;
  }
}

await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

const sorted = latencies.slice().sort((a, b) => a - b);
const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
const durationSec = (Date.now() - started) / 1000;
const summary = {
  api: API,
  concurrency: CONCURRENCY,
  maxRps: MAX_RPS,
  durationSec: Number(durationSec.toFixed(1)),
  requests,
  rps: Number((requests / durationSec).toFixed(1)),
  errors,
  errorRate: requests ? Number((errors / requests).toFixed(4)) : 1,
  rateLimited,
  rateLimitedRate: requests ? Number((rateLimited / requests).toFixed(4)) : 0,
  p50: Math.round(pct(50)),
  p95: Math.round(pct(95)),
  p99: Math.round(pct(99)),
  paths: PATHS,
};
console.log(JSON.stringify(summary, null, 1));
if (summary.errorRate > ERROR_RATE_MAX) process.exit(1);
process.exit(summary.rateLimitedRate > ERROR_RATE_MAX ? 3 : 0);
