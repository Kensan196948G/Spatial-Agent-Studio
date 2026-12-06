import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from 'pg';
import { buildApp } from '../../src/api/app';
import { loadConfig } from '../../src/api/config';
import { appendAudit, verifyAuditChain } from '../../src/api/audit';
import type { Dashboard } from '../../src/shared/types';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const TEST_DB =
  process.env.TEST_DATABASE_URL ??
  'postgresql:///spatial_agent_studio_test?host=/var/run/postgresql';

// API は本番と同じ最小権限ロール sas_api の権限で動かす（migration 004）。
// テスト側の準備・改ざん試験は所有者ロールの TEST_DB で行う。
const APP_DB = `${TEST_DB}${TEST_DB.includes('?') ? '&' : '?'}options=${encodeURIComponent('-c role=sas_api')}`;

const config = loadConfig({
  databaseUrl: APP_DB,
  nodeEnv: 'test',
  appOrigin: 'http://127.0.0.1:7440',
  cookieSecure: false,
  sessionTtlHours: 8,
  staticDir: '/nonexistent-for-api-tests',
  corsOrigins: ['https://spatial-agent-studio-preview.pages.dev'],
  accessRoles: {
    'manager@example.com': ['agent', 'hq', 'it'],
    'staff@example.com': ['field'],
    'office@example.com': ['hq', 'it'],
    'mixed@example.com': ['field', 'hq'],
  },
  accessRoleDomains: { 'example.org': ['field'] },
});

let app: FastifyInstance;

async function login(email: string, password: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { email, password },
  });
  expect(res.statusCode).toBe(200);
  const raw = res.headers['set-cookie'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  expect(value).toBeTruthy();
  return String(value).split(';')[0]!;
}

function auth(cookie: string): { cookie: string } {
  return { cookie };
}

beforeAll(async () => {
  app = await buildApp(config);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('Spatial Agent Studio API', () => {
  it('serves a health check with the database up', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.db).toBe('up');
    expect(body.aiMode).toBe('demo-deterministic');
    expect(body.version).toBe('0.1.0');
    expect(body.commit).toBe(
      execFileSync('git', ['rev-parse', '--short', 'HEAD']).toString().trim(),
    );
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('marks every API response as no-store, including errors', async () => {
    for (const url of ['/api/bootstrap', '/api/no-such-endpoint']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  describe('rate limiting', () => {
    let limited: FastifyInstance;
    const origin = 'https://spatial-agent-studio-preview.pages.dev';
    beforeAll(async () => {
      limited = await buildApp({ ...config, rateLimit: { apiPerMinute: 3, authPerMinute: 2 } });
      await limited.ready();
    });
    afterAll(async () => {
      await limited.close();
    });

    const get = (url: string, remoteAddress: string, forwardedFor?: string) =>
      limited.inject({
        method: 'GET',
        url,
        remoteAddress,
        headers: { origin, ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}) },
      });

    it('returns 429 with Retry-After, keyed by the hop the loopback proxy appended', async () => {
      for (let i = 0; i < 3; i += 1) {
        const res = await get('/api/dashboard', '127.0.0.1', `198.51.100.${i}, 203.0.113.9`);
        expect(res.statusCode).toBe(401);
      }
      const blocked = await get('/api/dashboard', '127.0.0.1', '198.51.100.99, 203.0.113.9');
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error.code).toBe('RATE_LIMITED');
      expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
      expect(blocked.headers['cache-control']).toBe('no-store');
      expect(blocked.headers['access-control-allow-origin']).toBe(origin);

      // 別の実クライアントは巻き添えにならない。
      expect((await get('/api/dashboard', '127.0.0.1', '203.0.113.10')).statusCode).toBe(401);
      // health と preflight は対象外。
      expect((await get('/api/health', '127.0.0.1', '203.0.113.9')).statusCode).toBe(200);
      const preflight = await limited.inject({
        method: 'OPTIONS',
        url: '/api/dashboard',
        remoteAddress: '127.0.0.1',
        headers: {
          origin,
          'access-control-request-method': 'GET',
          'x-forwarded-for': '203.0.113.9',
        },
      });
      expect(preflight.statusCode).toBe(204);
      // パーセントエンコードしても同じ枠で数える。
      expect((await get('/api/%64ashboard', '127.0.0.1', '203.0.113.9')).statusCode).toBe(429);
    });

    it('ignores X-Forwarded-For from a non-loopback socket', async () => {
      for (let i = 0; i < 3; i += 1) {
        await get('/api/dashboard', '192.0.2.50', `198.51.100.${i}`);
      }
      expect((await get('/api/dashboard', '192.0.2.50', '198.51.100.200')).statusCode).toBe(429);
    });

    it('counts IPv6 clients per /64 and IPv4-mapped addresses as IPv4', async () => {
      for (let i = 1; i <= 3; i += 1) {
        expect((await get('/api/dashboard', `2001:db8:aa:1::${i}`)).statusCode).toBe(401);
      }
      expect((await get('/api/dashboard', '2001:db8:aa:1:9999::1')).statusCode).toBe(429);
      expect((await get('/api/dashboard', '2001:db8:aa:2::1')).statusCode).toBe(401);

      for (let i = 0; i < 3; i += 1) await get('/api/dashboard', '192.0.2.70');
      expect((await get('/api/dashboard', '::ffff:192.0.2.70')).statusCode).toBe(429);
    });

    it('applies a stricter separate limit to /api/auth/* without writing audit rows', async () => {
      const client = new Client({ connectionString: TEST_DB });
      await client.connect();
      const count = async () =>
        (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM audit_events')).rows[0]!
          .n;
      try {
        for (let i = 0; i < 2; i += 1) {
          expect((await get('/api/auth/me', '192.0.2.60')).statusCode).toBe(401);
        }
        const before = await count();
        const blocked = await limited.inject({
          method: 'POST',
          url: '/api/auth/login',
          remoteAddress: '192.0.2.60',
          payload: { email: 'manager@example.com', password: 'wrong' },
        });
        expect(blocked.statusCode).toBe(429);
        expect(blocked.json().error.code).toBe('RATE_LIMITED');
        expect(await count()).toBe(before);
        // 一般APIの枠は別。
        expect((await get('/api/dashboard', '192.0.2.60')).statusCode).toBe(401);
      } finally {
        await client.end();
      }
    });
  });

  it('accepts bearer-token auth and CORS preflight for Cloudflare Pages', async () => {
    const login = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'manager@example.com', password: 'SasManager!2026' },
      headers: { origin: 'https://spatial-agent-studio-preview.pages.dev' },
    });
    expect(login.statusCode).toBe(200);
    const token = login.json().token as string;
    expect(token).toBeTruthy();

    const me = await app.inject({
      method: 'GET',
      url: '/api/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe('manager@example.com');

    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/bootstrap',
      headers: {
        origin: 'https://spatial-agent-studio-preview.pages.dev',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(
      'https://spatial-agent-studio-preview.pages.dev',
    );
    expect(String(preflight.headers['access-control-allow-headers'])).toContain('authorization');

    const hashPreflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/bootstrap',
      headers: {
        origin: 'https://45b9e8ff.spatial-agent-studio-preview.pages.dev',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    });
    expect(hashPreflight.statusCode).toBe(204);
    expect(hashPreflight.headers['access-control-allow-origin']).toBe(
      'https://45b9e8ff.spatial-agent-studio-preview.pages.dev',
    );

    const blocked = await app.inject({
      method: 'OPTIONS',
      url: '/api/bootstrap',
      headers: {
        origin: 'https://evil.example.com',
        'access-control-request-method': 'GET',
      },
    });
    expect(blocked.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('rejects unauthenticated access to protected resources', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/bootstrap' });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects invalid login credentials without leaking which part failed', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { email: 'manager@example.com', password: 'wrong-password' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('INVALID_CREDENTIALS');
    expect(res.json().error.message).not.toContain('存在');
  });

  it('logs in, runs an as-built draft, approves it, and persists the report + audit chain', async () => {
    const cookie = await login('manager@example.com', 'SasManager!2026');

    const boot = await app.inject({ method: 'GET', url: '/api/bootstrap', headers: auth(cookie) });
    expect(boot.statusCode).toBe(200);
    const bootstrap = boot.json();
    expect(bootstrap.user.role).toBe('manager');
    expect(bootstrap.dashboard.sites).toHaveLength(5);

    const site = await app.inject({
      method: 'GET',
      url: '/api/sites/site-a',
      headers: auth(cookie),
    });
    expect(site.statusCode).toBe(200);
    expect(site.json().id).toBe('site-a');
    expect(site.json().versions.length).toBe(3);

    const runRes = await app.inject({
      method: 'POST',
      url: '/api/sites/site-a/runs',
      headers: auth(cookie),
      payload: { task: 'asbuilt' },
    });
    expect(runRes.statusCode).toBe(201);
    const run = runRes.json().run;
    expect(run.task).toBe('asbuilt');
    expect(run.steps).toHaveLength(6);
    expect(run.result.stats.n).toBe(2688);
    expect(run.result.stats.passRate).toBeCloseTo(93.415, 3);
    expect(run.approval.status).toBe('pending');
    expect(run.approval.risk).toBe('medium');
    expect(run.approval.title).toContain('出来形管理帳票');

    const pending = await app.inject({
      method: 'GET',
      url: '/api/approvals?status=pending',
      headers: auth(cookie),
    });
    expect(pending.statusCode).toBe(200);
    const pendingIds = pending.json().approvals.map((a: { id: string }) => a.id);
    expect(pendingIds).toContain(run.approval.id);

    const decide = await app.inject({
      method: 'POST',
      url: `/api/approvals/${run.approval.id}/decision`,
      headers: auth(cookie),
      payload: { decision: 'approve', note: 'API integration test' },
    });
    expect(decide.statusCode).toBe(200);
    const decision = decide.json();
    expect(decision.approval.status).toBe('approved');
    expect(decision.approval.decidedBy.name).toContain('現場代理人');
    expect(decision.report).not.toBeNull();
    expect(decision.report.title).toBe('出来形管理帳票');

    const reports = await app.inject({
      method: 'GET',
      url: '/api/sites/site-a/reports',
      headers: auth(cookie),
    });
    expect(reports.statusCode).toBe(200);
    expect(reports.json().reports.length).toBe(1);

    const audit = await app.inject({ method: 'GET', url: '/api/audit', headers: auth(cookie) });
    expect(audit.statusCode).toBe(200);
    expect(audit.json().verify.ok).toBe(true);
    const types = audit.json().events.map((e: { type: string }) => e.type);
    expect(types).toContain('RUN_REQUESTED');
    expect(types).toContain('RUN_COMPLETED');
    expect(types).toContain('APPROVAL_REQUESTED');
    expect(types).toContain('APPROVED');
    expect(types).toContain('REPORT_CREATED');

    const again = await app.inject({
      method: 'POST',
      url: `/api/approvals/${run.approval.id}/decision`,
      headers: auth(cookie),
      payload: { decision: 'approve' },
    });
    expect(again.statusCode).toBe(409);
  });

  it('runs a safety check and blocks approval by a non-approver', async () => {
    const manager = await login('manager@example.com', 'SasManager!2026');
    const staff = await login('staff@example.com', 'SasStaff!2026');

    const runRes = await app.inject({
      method: 'POST',
      url: '/api/sites/site-a/runs',
      headers: auth(staff),
      payload: { task: 'safety' },
    });
    expect(runRes.statusCode).toBe(201);
    const run = runRes.json().run;
    expect(run.result.scan.intruded).toBe(true);
    expect(run.result.scan.radiusM).toBe(7.5);
    expect(run.approval.risk).toBe('high');

    const denied = await app.inject({
      method: 'POST',
      url: `/api/approvals/${run.approval.id}/decision`,
      headers: auth(staff),
      payload: { decision: 'approve' },
    });
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('FORBIDDEN');

    const ok = await app.inject({
      method: 'POST',
      url: `/api/approvals/${run.approval.id}/decision`,
      headers: auth(manager),
      payload: { decision: 'reject', note: '作業員退避を確認してから再開' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().approval.status).toBe('rejected');
    expect(ok.json().report).toBeNull();

    const audit = await app.inject({ method: 'GET', url: '/api/audit', headers: auth(manager) });
    const types = audit.json().events.map((e: { type: string }) => e.type);
    expect(types).toContain('DENY');
    expect(types).toContain('REJECTED');
  });

  it('rejects malformed ids with 4xx and never exposes database errors', async () => {
    const cookie = await login('manager@example.com', 'SasManager!2026');
    const decision = await app.inject({
      method: 'POST',
      url: '/api/approvals/AP-999999/decision',
      headers: auth(cookie),
      payload: { decision: 'approve' },
    });
    expect(decision.statusCode).toBe(404);
    expect(decision.json().error.code).toBe('APPROVAL_NOT_FOUND');
    expect(decision.body).not.toContain('22P02');
    expect(decision.body).not.toContain('invalid input syntax');

    const approval = await app.inject({
      method: 'GET',
      url: '/api/approvals/not-a-uuid',
      headers: auth(cookie),
    });
    expect(approval.statusCode).toBe(404);
    expect(approval.body).not.toContain('22P02');

    const site = await app.inject({
      method: 'GET',
      url: '/api/sites/not-a-uuid',
      headers: auth(cookie),
    });
    expect(site.statusCode).toBe(404);
    expect(site.body).not.toContain('22P02');

    const run = await app.inject({
      method: 'GET',
      url: '/api/runs/not-a-uuid',
      headers: auth(cookie),
    });
    expect(run.statusCode).toBe(404);
    expect(run.body).not.toContain('22P02');
  });

  it('rejects invalid run payloads', async () => {
    const cookie = await login('manager@example.com', 'SasManager!2026');
    const res = await app.inject({
      method: 'POST',
      url: '/api/sites/site-a/runs',
      headers: auth(cookie),
      payload: { task: 'unknown' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('INVALID_BODY');
  });

  it('maps Cloudflare Access emails to roles (staff / manager) and rejects unknown emails', async () => {
    const staff = await app.inject({
      method: 'POST',
      url: '/api/auth/access',
      payload: { email: 'staff@example.com' },
    });
    expect(staff.statusCode).toBe(200);
    expect(staff.json().roles).toEqual(['field']);
    expect(staff.json().defaultRole).toBe('field');
    expect(staff.json().user.role).toBe('staff');

    const manager = await app.inject({
      method: 'POST',
      url: '/api/auth/access',
      payload: { email: 'Manager@Example.com' },
    });
    expect(manager.statusCode).toBe(200);
    expect(manager.json().roles).toEqual(['agent', 'hq', 'it']);
    expect(manager.json().defaultRole).toBe('agent');
    expect(manager.json().user.role).toBe('manager');

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/auth/access',
      payload: { email: 'nobody@example.com' },
    });
    expect(unknown.statusCode).toBe(403);
    expect(unknown.json().error.code).toBe('ROLE_NOT_MAPPED');

    const byDomain = await app.inject({
      method: 'POST',
      url: '/api/auth/access',
      payload: { email: 'someone@example.org' },
    });
    expect(byDomain.statusCode).toBe(200);
    expect(byDomain.json().roles).toEqual(['field']);
  });

  it('does not grant approval rights to hq / it assignments without the agent role', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/auth/access',
      payload: { email: 'office@example.com' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().roles).toEqual(['hq', 'it']);
    expect(res.json().user.canApprove).toBe(false);

    const decision = await app.inject({
      method: 'POST',
      url: '/api/approvals/00000000-0000-4000-8000-000000000000/decision',
      headers: { authorization: `Bearer ${res.json().token}` },
      payload: { decision: 'approve' },
    });
    expect(decision.statusCode).toBe(403);
  });

  it('limits the audit log to agent / hq / it roles and records the denial', async () => {
    const accessAs = async (email: string) => {
      const res = await app.inject({ method: 'POST', url: '/api/auth/access', payload: { email } });
      expect(res.statusCode).toBe(200);
      return res.json() as { token: string; user: { canViewAudit: boolean } };
    };
    const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
    const get = (url: string, headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url, headers });

    // 未認証は従来どおり 401。
    for (const url of ['/api/audit', '/api/audit/verify']) {
      const res = await get(url);
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('UNAUTHENTICATED');
    }

    // 本社・IT のみ（承認権限なし）や、現場担当者との兼務でも監査ログは閲覧できる。
    for (const email of ['office@example.com', 'mixed@example.com']) {
      const session = await accessAs(email);
      expect(session.user.canViewAudit).toBe(true);
      expect((await get('/api/audit', bearer(session.token))).statusCode).toBe(200);
      expect((await get('/api/audit/verify', bearer(session.token))).statusCode).toBe(200);
      const me = await get('/api/auth/me', bearer(session.token));
      expect(me.json().user.canViewAudit).toBe(true);
      const boot = await get('/api/bootstrap', bearer(session.token));
      expect(boot.json().dashboard.recent.length).toBeGreaterThan(0);
    }

    const manager = await login('manager@example.com', 'SasManager!2026');
    const denials = async () =>
      (await get('/api/audit?limit=200', auth(manager)))
        .json()
        .events.filter(
          (e: { type: string; detail: string }) =>
            e.type === 'DENY' && e.detail.startsWith('監査ログの閲覧権限なし'),
        ) as Array<{ actor: string; detail: string }>;
    const before = (await denials()).length;

    // 現場担当者のみの割当は 403。監査の内容は他のAPIからも返さない。
    const field = await accessAs('staff@example.com');
    expect(field.user.canViewAudit).toBe(false);
    const denied = await get('/api/audit', bearer(field.token));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe('FORBIDDEN');
    expect((await get('/api/audit?limit=5', bearer(field.token))).statusCode).toBe(403);
    expect((await get('/api/audit/verify', bearer(field.token))).statusCode).toBe(403);
    expect((await get('/api/bootstrap', bearer(field.token))).json().dashboard.recent).toEqual([]);
    expect((await get('/api/dashboard', bearer(field.token))).json().recent).toEqual([]);
    expect((await get('/api/system/info', bearer(field.token))).json().audit).toBeNull();
    // パスワードログイン（開発用）はアカウントの role で判定する（staff は不可）。
    const staff = await login('staff@example.com', 'SasStaff!2026');
    expect((await get('/api/audit', auth(staff))).statusCode).toBe(403);

    // 拒否の記録は利用者×経路ごとに一定時間に1件（4回の拒否で2件）。経路にクエリは含めない。
    const added = (await denials()).slice(0, (await denials()).length - before);
    expect(added.map((e) => e.detail).sort()).toEqual([
      '監査ログの閲覧権限なし: /api/audit',
      '監査ログの閲覧権限なし: /api/audit/verify',
    ]);
    expect(added.every((e) => e.actor.startsWith('HUMAN:'))).toBe(true);
  });

  it('treats a session without stored roles by the account role (pre-migration sessions)', async () => {
    const office = (
      await app.inject({
        method: 'POST',
        url: '/api/auth/access',
        payload: { email: 'office@example.com' },
      })
    ).json() as { token: string };
    const client = new Client({ connectionString: TEST_DB });
    await client.connect();
    try {
      // hq/it のみの割当は staff アカウント。ロールが無いセッションは staff として扱う。
      await client.query('UPDATE sessions SET roles = NULL WHERE token_hash = $1', [
        createHash('sha256').update(office.token).digest('hex'),
      ]);
    } finally {
      await client.end();
    }
    const res = await app.inject({
      method: 'GET',
      url: '/api/audit',
      headers: { authorization: `Bearer ${office.token}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('exposes system info for the settings screen without leaking addresses', async () => {
    const unauth = await app.inject({ method: 'GET', url: '/api/system/info' });
    expect(unauth.statusCode).toBe(401);

    const cookie = await login('manager@example.com', 'SasManager!2026');
    const res = await app.inject({ method: 'GET', url: '/api/system/info', headers: auth(cookie) });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.version).toBe('0.1.0');
    expect(body.counts.sites).toBeGreaterThan(0);
    expect(body.counts.auditEvents).toBeGreaterThan(0);
    expect(body.audit.ok).toBe(true);
    expect(body.session.ttlHours).toBe(8);
    expect(JSON.stringify(body)).not.toContain('@');
  });

  it('shares the login attempt counter across an IPv6 /64', async () => {
    const attempt = (remoteAddress: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress,
        payload: { email: 'v6-throttle@example.org', password: 'wrong' },
      });
    for (let i = 1; i <= 5; i += 1) {
      expect((await attempt(`2001:db8:bb:1::${i}`)).statusCode).toBe(401);
    }
    const blocked = await attempt('2001:0db8:00bb:0001:ffff::1');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe('TOO_MANY_ATTEMPTS');
    expect((await attempt('2001:db8:bb:2::1')).statusCode).toBe(401);
  });

  it('reports run activity by Monday-based Tokyo weeks and by task', async () => {
    const cookie = await login('manager@example.com', 'SasManager!2026');
    const activity = async (): Promise<Dashboard['activity']> => {
      const res = await app.inject({ method: 'GET', url: '/api/dashboard', headers: auth(cookie) });
      expect(res.statusCode).toBe(200);
      return res.json().activity;
    };
    const before = await activity();
    expect(before.weeklyRuns).toHaveLength(8);
    const starts = before.weeklyRuns.map((w) => Date.parse(`${w.weekStart}T00:00:00+09:00`));
    for (let i = 0; i < starts.length; i += 1) {
      // JST の月曜 00:00 は UTC の日曜 15:00。
      expect(new Date(starts[i]!).getUTCDay()).toBe(0);
      if (i > 0) expect(starts[i]! - starts[i - 1]!).toBe(7 * 86_400_000);
    }
    // 最後の週は現在を含む。
    expect(Date.now() - starts[7]!).toBeGreaterThanOrEqual(0);
    expect(Date.now() - starts[7]!).toBeLessThan(7 * 86_400_000);

    const client = new Client({ connectionString: TEST_DB });
    await client.connect();
    const ids: string[] = [];
    try {
      const insert = async (task: string, createdAt: number) => {
        const res = await client.query<{ id: string }>(
          `INSERT INTO runs (site_id, task, requested_by, result, steps, created_at)
           SELECT 'site-c', $1, id, '{}'::jsonb, '[]'::jsonb, $2 FROM users
            WHERE email = 'manager@example.com'
           RETURNING id`,
          [task, new Date(createdAt)],
        );
        ids.push(res.rows[0]!.id);
      };
      // 月曜 00:00 JST ちょうどはその週、1秒前（日曜 23:59:59 JST）は前の週。
      await insert('asbuilt', starts[4]!);
      await insert('safety', starts[4]! - 1000);
      // 30日より前は種類別の件数に入らない（週次の8週には入る）。
      await insert('safety', Date.now() - 40 * 86_400_000);

      const after = await activity();
      const delta = after.weeklyRuns.map((w, i) => w.count - before.weeklyRuns[i]!.count);
      expect(delta[4]).toBe(1);
      expect(delta[3]).toBe(1);
      expect(delta.reduce((a, b) => a + b, 0)).toBe(3);
      expect(after.runsByTask30d.asbuilt - before.runsByTask30d.asbuilt).toBe(1);
      expect(after.runsByTask30d.safety - before.runsByTask30d.safety).toBe(1);

      const boot = await app.inject({
        method: 'GET',
        url: '/api/bootstrap',
        headers: auth(cookie),
      });
      expect(boot.json().dashboard.activity).toEqual(after);
    } finally {
      await client.query('DELETE FROM runs WHERE id = ANY($1::uuid[])', [ids]);
      await client.end();
    }
  });

  describe('production auth hardening', () => {
    let strict: FastifyInstance;
    beforeAll(async () => {
      const strictConfig = loadConfig({
        databaseUrl: TEST_DB,
        nodeEnv: 'test',
        appOrigin: 'http://127.0.0.1:7440',
        cookieSecure: false,
        sessionTtlHours: 8,
        staticDir: '/nonexistent-for-api-tests',
        corsOrigins: ['https://spatial-agent-studio-preview.pages.dev'],
        accessRoles: { 'manager@example.com': ['agent'] },
        accessRoleDomains: {},
        demoLogin: false,
        requireOriginAuth: true,
        accessEmailLogin: false,
      });
      strict = await buildApp(strictConfig);
      await strict.ready();
    });
    afterAll(async () => {
      await strict.close();
    });

    it('rejects auth calls without an Origin header', async () => {
      const res = await strict.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { email: 'manager@example.com', password: 'x' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('ORIGIN_REQUIRED');
    });

    it('rejects demo-account password login', async () => {
      const res = await strict.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { origin: 'https://spatial-agent-studio-preview.pages.dev' },
        payload: { email: 'manager@example.com', password: 'SasManager!2026' },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json().error.code).toBe('DEMO_LOGIN_DISABLED');
    });

    it('accepts a verified Access JWT and rejects a missing one', async () => {
      const { generateKeyPairSync, sign } = await import('node:crypto');
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
      const jwtConfig = loadConfig({
        databaseUrl: TEST_DB,
        nodeEnv: 'test',
        appOrigin: 'http://127.0.0.1:7440',
        cookieSecure: false,
        sessionTtlHours: 8,
        staticDir: '/nonexistent-for-api-tests',
        corsOrigins: ['https://spatial-agent-studio-preview.pages.dev'],
        accessRoles: { 'jwt-user@example.org': ['agent'] },
        accessRoleDomains: {},
        requireOriginAuth: true,
        accessEmailLogin: false,
        requireAccessJwt: true,
        accessJwt: { teamDomain: 'https://team.example.com', aud: 'aud-1', keys: [jwk as never] },
      });
      const jwtApp = await buildApp(jwtConfig);
      await jwtApp.ready();
      const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
      const header = b64({ alg: 'RS256', kid: 'k1' });
      const payload = b64({
        iss: 'https://team.example.com',
        aud: ['aud-1'],
        email: 'jwt-user@example.org',
        exp: Math.floor(Date.now() / 1000) + 300,
      });
      const signature = sign(
        'RSA-SHA256',
        Buffer.from(`${header}.${payload}`),
        privateKey,
      ).toString('base64url');
      const origin = { origin: 'https://spatial-agent-studio-preview.pages.dev' };

      const ok = await jwtApp.inject({
        method: 'POST',
        url: '/api/auth/access',
        headers: { ...origin, 'cf-access-jwt-assertion': `${header}.${payload}.${signature}` },
        payload: {},
      });
      expect(ok.statusCode).toBe(200);

      const missing = await jwtApp.inject({
        method: 'POST',
        url: '/api/auth/access',
        headers: origin,
        payload: {},
      });
      expect(missing.statusCode).toBe(401);
      expect(missing.json().error.code).toBe('ACCESS_JWT_REQUIRED');
      await jwtApp.close();
    });

    it('records the Access user id (sub), never the email, on human audit events', async () => {
      const { generateKeyPairSync, sign } = await import('node:crypto');
      const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
      const jwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
      const subApp = await buildApp(
        loadConfig({
          databaseUrl: APP_DB,
          nodeEnv: 'test',
          appOrigin: 'http://127.0.0.1:7440',
          cookieSecure: false,
          sessionTtlHours: 8,
          staticDir: '/nonexistent-for-api-tests',
          corsOrigins: ['https://spatial-agent-studio-preview.pages.dev'],
          accessRoles: {
            'sub-user@example.org': ['agent'],
            'field-a@example.org': ['field'],
            'field-b@example.org': ['field'],
          },
          accessRoleDomains: {},
          requireOriginAuth: true,
          accessEmailLogin: false,
          requireAccessJwt: true,
          accessJwt: { teamDomain: 'https://team.example.com', aud: 'aud-1', keys: [jwk as never] },
        }),
      );
      await subApp.ready();
      const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
      const jwt = (sub: unknown, email = 'sub-user@example.org') => {
        const header = b64({ alg: 'RS256', kid: 'k1' });
        const payload = b64({
          iss: 'https://team.example.com',
          aud: ['aud-1'],
          email,
          sub,
          exp: Math.floor(Date.now() / 1000) + 300,
        });
        const signature = sign(
          'RSA-SHA256',
          Buffer.from(`${header}.${payload}`),
          privateKey,
        ).toString('base64url');
        return `${header}.${payload}.${signature}`;
      };
      const origin = { origin: 'https://spatial-agent-studio-preview.pages.dev' };
      const SUB = '6f1c2b8e-3d4a-4b5c-9e7f-0a1b2c3d4e5f';
      const db = new Client({ connectionString: TEST_DB });
      await db.connect();
      try {
        const start = (
          await db.query<{ max: string }>('SELECT max(seq)::text AS max FROM audit_events')
        ).rows[0]!.max;

        const login = await subApp.inject({
          method: 'POST',
          url: '/api/auth/access',
          headers: { ...origin, 'cf-access-jwt-assertion': jwt(SUB) },
          payload: {},
        });
        expect(login.statusCode).toBe(200);
        expect(JSON.stringify(login.json())).not.toContain(SUB); // 画面へは返さない
        const cookie = String(login.headers['set-cookie']).split(';')[0]!;

        const run = await subApp.inject({
          method: 'POST',
          url: '/api/sites/site-c/runs',
          headers: { ...origin, cookie },
          payload: { task: 'asbuilt' },
        });
        expect(run.statusCode).toBe(201);
        const decide = await subApp.inject({
          method: 'POST',
          url: `/api/approvals/${run.json().run.approval.id}/decision`,
          headers: { ...origin, cookie },
          payload: { decision: 'reject', note: '記録の確認' },
        });
        expect(decide.statusCode).toBe(200);

        // 承認も同じく本人IDが付く。メモで本人IDを偽装することはできない。
        const run2 = await subApp.inject({
          method: 'POST',
          url: '/api/sites/site-c/runs',
          headers: { ...origin, cookie },
          payload: { task: 'asbuilt' },
        });
        const approvalId = run2.json().run.approval.id as string;
        const spoof = await subApp.inject({
          method: 'POST',
          url: `/api/approvals/${approvalId}/decision`,
          headers: { ...origin, cookie },
          payload: { decision: 'approve', note: '確認済 / 本人ID: someone-else' },
        });
        expect(spoof.statusCode).toBe(400);
        const approve = await subApp.inject({
          method: 'POST',
          url: `/api/approvals/${approvalId}/decision`,
          headers: { ...origin, cookie },
          payload: { decision: 'approve' },
        });
        expect(approve.statusCode).toBe(200);

        // 同じ共通アカウント（現場担当者）の2人が拒否されたら、本人ごとに DENY が残る。
        const FIELD_A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
        const FIELD_B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
        for (const [sub, email] of [
          [FIELD_A, 'field-a@example.org'],
          [FIELD_B, 'field-b@example.org'],
        ] as const) {
          const fieldLogin = await subApp.inject({
            method: 'POST',
            url: '/api/auth/access',
            headers: { ...origin, 'cf-access-jwt-assertion': jwt(sub, email) },
            payload: {},
          });
          expect(fieldLogin.statusCode).toBe(200);
          const fieldCookie = String(fieldLogin.headers['set-cookie']).split(';')[0]!;
          const auditView = await subApp.inject({
            method: 'GET',
            url: '/api/audit',
            headers: { ...origin, cookie: fieldCookie },
          });
          expect(auditView.statusCode).toBe(403);
          const deny = await subApp.inject({
            method: 'POST',
            url: `/api/approvals/${approvalId}/decision`,
            headers: { ...origin, cookie: fieldCookie },
            payload: { decision: 'reject' },
          });
          expect(deny.statusCode).toBe(403);
        }

        const logout = await subApp.inject({
          method: 'POST',
          url: '/api/auth/logout',
          headers: { ...origin, cookie },
        });
        expect(logout.statusCode).toBe(204);

        // sub の形が想定外（空白・記号）なら本人IDとして使わない。
        const odd = await subApp.inject({
          method: 'POST',
          url: '/api/auth/access',
          headers: { ...origin, 'cf-access-jwt-assertion': jwt('bad sub<script>') },
          payload: {},
        });
        expect(odd.statusCode).toBe(200);

        const events = await db.query<{ type: string; detail: string }>(
          'SELECT type, detail FROM audit_events WHERE seq > $1 ORDER BY seq',
          [start],
        );
        const byType = (t: string) => events.rows.filter((e) => e.type === t).map((e) => e.detail);
        for (const type of ['RUN_REQUESTED', 'REJECTED', 'APPROVED', 'LOGOUT']) {
          expect(byType(type).some((d) => d.endsWith(` / 本人ID: ${SUB}`))).toBe(true);
        }
        const denies = byType('DENY');
        for (const sub of [FIELD_A, FIELD_B]) {
          expect(
            denies.filter((d) => d.startsWith('監査ログの閲覧権限なし') && d.endsWith(sub)),
          ).toHaveLength(1);
          expect(
            denies.filter((d) => d.startsWith('承認権限なし') && d.endsWith(sub)),
          ).toHaveLength(1);
        }
        expect(events.rows.some((e) => e.detail.includes('someone-else'))).toBe(false);
        const logins = byType('ACCESS_LOGIN').filter((d) => d.startsWith('Access認証: agent'));
        expect(logins).toHaveLength(2);
        expect(logins[0]).toBe(`Access認証: agent / 本人ID: ${SUB}`);
        expect(logins[1]).toBe('Access認証: agent');
        expect(events.rows.some((e) => /@example\.org/.test(e.detail))).toBe(false);
        expect(events.rows.some((e) => e.detail.includes('<script>'))).toBe(false);
      } finally {
        await db.end();
        await subApp.close();
      }
    });

    it('refuses to mint a session from an unverified Access email', async () => {
      const res = await strict.inject({
        method: 'POST',
        url: '/api/auth/access',
        headers: { origin: 'https://spatial-agent-studio-preview.pages.dev' },
        payload: { email: 'manager@example.com' },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('ACCESS_EMAIL_LOGIN_DISABLED');
    });
  });

  it('narrates through the AI gateway (demo) and audits the call', async () => {
    const cookie = await login('manager@example.com', 'SasManager!2026');
    const res = await app.inject({
      method: 'POST',
      url: '/api/ai/narrate',
      headers: auth(cookie),
      payload: { siteId: 'site-a', task: 'asbuilt' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.narration.headline.length).toBeGreaterThan(0);
    expect(body.narration.notes.length).toBeGreaterThan(0);
    expect(body.meta.live).toBe(false);

    const audit = await app.inject({
      method: 'GET',
      url: '/api/audit?limit=50',
      headers: auth(cookie),
    });
    const types = audit.json().events.map((e: { type: string }) => e.type);
    expect(types).toContain('AI_CALL');
  });

  it('rejects an invalid narrate payload and an unknown site', async () => {
    const cookie = await login('manager@example.com', 'SasManager!2026');
    const bad = await app.inject({
      method: 'POST',
      url: '/api/ai/narrate',
      headers: auth(cookie),
      payload: { siteId: 'site-a', task: 'unknown' },
    });
    expect(bad.statusCode).toBe(400);

    const missing = await app.inject({
      method: 'POST',
      url: '/api/ai/narrate',
      headers: auth(cookie),
      payload: { siteId: 'no-such-site', task: 'asbuilt' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('runs the API with the least-privilege role sas_api', async () => {
    const client = new Client({ connectionString: APP_DB });
    await client.connect();
    try {
      const me = await client.query<{ current_user: string; rolsuper: boolean }>(
        'SELECT current_user, rolsuper FROM pg_roles WHERE rolname = current_user',
      );
      expect(me.rows[0]).toEqual({ current_user: 'sas_api', rolsuper: false });
      const denied = /permission denied/;
      await expect(
        client.query("UPDATE audit_events SET detail = 'x' WHERE seq = 1"),
      ).rejects.toThrow(denied);
      await expect(client.query('DELETE FROM audit_events WHERE seq = 1')).rejects.toThrow(denied);
      await expect(client.query('TRUNCATE audit_events')).rejects.toThrow(denied);
      await expect(client.query("UPDATE users SET role = 'manager'")).rejects.toThrow(denied);
      await expect(client.query('DELETE FROM approvals')).rejects.toThrow(denied);
      // 承認・却下で更新するのは status / decided_by / decided_at だけ（判定の中身は書き換えられない）。
      await expect(client.query("UPDATE approvals SET verdict = 'x'")).rejects.toThrow(denied);
      await expect(client.query('CREATE TEMP TABLE sas_api_tmp (id int)')).rejects.toThrow(denied);
      await expect(client.query('SELECT * FROM schema_migrations')).rejects.toThrow(denied);
      await expect(client.query('CREATE TABLE sas_api_probe (id int)')).rejects.toThrow(denied);
    } finally {
      await client.end();
    }
  });

  it('keeps the audit log append-only at the database level', async () => {
    const client = new Client({ connectionString: TEST_DB });
    await client.connect();
    try {
      await expect(
        client.query("UPDATE audit_events SET detail = 'tampered' WHERE seq = 1"),
      ).rejects.toThrow(/append-only/);
      await expect(client.query('DELETE FROM audit_events WHERE seq = 1')).rejects.toThrow(
        /append-only/,
      );
    } finally {
      await client.end();
    }
  });

  it('does not fork the audit chain while another transaction is still open', async () => {
    const first = new Client({ connectionString: TEST_DB });
    const second = new Client({ connectionString: TEST_DB });
    await first.connect();
    await second.connect();
    try {
      await first.query('BEGIN');
      await appendAudit(first, 'SYSTEM', 'TEST_CHAIN', 'first, not yet committed');

      await second.query('BEGIN');
      const concurrent = appendAudit(second, 'SYSTEM', 'TEST_CHAIN', 'second').then(() =>
        second.query('COMMIT'),
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      await first.query('COMMIT');
      await concurrent;

      expect((await verifyAuditChain(first)).ok).toBe(true);
    } finally {
      await first.end();
      await second.end();
    }
  });

  it('refuses TRUNCATE on the audit log', async () => {
    const client = new Client({ connectionString: TEST_DB });
    await client.connect();
    try {
      await client.query('BEGIN');
      await expect(client.query('TRUNCATE audit_events')).rejects.toThrow(/append-only/);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });

  it('rejects a NUL character in a decision note without stalling the audit log', async () => {
    const cookie = await login('manager@example.com', 'SasManager!2026');
    const bad = await app.inject({
      method: 'POST',
      url: '/api/approvals/00000000-0000-4000-8000-000000000000/decision',
      headers: auth(cookie),
      payload: { decision: 'approve', note: 'a\u0000b' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('reports malformed requests as 4xx rather than 500', async () => {
    const broken = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(broken.statusCode).toBe(400);

    const huge = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ email: 'a'.repeat(1024 * 1024 + 1) }),
    });
    expect(huge.statusCode).toBe(413);
  });

  describe('approval list pagination', () => {
    type Page = { approvals: Array<{ id: string; status: string }>; nextCursor?: string };
    const client = new Client({ connectionString: TEST_DB });
    const inserted: string[] = [];
    let cookie: string;

    beforeAll(async () => {
      cookie = await login('manager@example.com', 'SasManager!2026');
      const run = await app.inject({
        method: 'POST',
        url: '/api/sites/site-a/runs',
        headers: auth(cookie),
        payload: { task: 'asbuilt' },
      });
      expect(run.statusCode).toBe(201);
      await client.connect();
      // 230件を追加する。5件ずつ同時刻にし、時刻の差は 1µs にして
      // ミリ秒への丸めが起きると抜けや重複が出る並びを作る。
      const result = await client.query<{ id: string }>(
        `INSERT INTO approvals
           (run_id, site_id, title, summary, risk, task, verdict, verdict_tone, metrics, findings,
            requested_by, created_at)
         SELECT run_id, site_id, title, summary, risk, task, verdict, verdict_tone, metrics,
                findings, requested_by,
                date_trunc('second', now()) - interval '1 minute' + ((n / 5) * interval '1 microsecond')
           FROM (SELECT * FROM approvals WHERE id = $1) AS source,
                generate_series(0, 229) AS n
         RETURNING id`,
        [run.json().run.approval.id],
      );
      inserted.push(...result.rows.map((row) => row.id));
    });

    afterAll(async () => {
      await client.query('DELETE FROM approvals WHERE id = ANY($1::uuid[])', [inserted]);
      await client.end();
    });

    const get = (query: string) =>
      app.inject({ method: 'GET', url: `/api/approvals${query}`, headers: auth(cookie) });

    it.each(['all', 'pending'])(
      'walks every %s approval exactly once in (created_at, id) order, 100 per page',
      async (status) => {
        const expected = await client.query<{ id: string }>(
          `SELECT id FROM approvals
            WHERE $1 = 'all' OR status = $1
            ORDER BY created_at DESC, id DESC`,
          [status],
        );
        const seen: string[] = [];
        let cursor: string | undefined;
        do {
          const res = await get(`?status=${status}${cursor ? `&cursor=${cursor}` : ''}`);
          expect(res.statusCode).toBe(200);
          const body = res.json() as Page;
          expect(body.approvals.length).toBeLessThanOrEqual(100);
          seen.push(...body.approvals.map((a) => a.id));
          cursor = body.nextCursor;
          expect(seen.length).toBeLessThanOrEqual(expected.rows.length);
        } while (cursor);
        expect(expected.rows.length).toBeGreaterThan(200);
        expect(seen).toEqual(expected.rows.map((row) => row.id));
      },
    );

    it('omits nextCursor when there is no further page', async () => {
      const body = (await get('?status=rejected')).json() as Page;
      expect(body.approvals.length).toBeLessThan(100);
      expect(Object.keys(body)).toEqual(['approvals']);
    });

    it('rejects malformed cursors with 400', async () => {
      const encode = (text: string) => Buffer.from(text).toString('base64url');
      const id = '00000000-0000-4000-8000-000000000000';
      const valid = encode(`2026-01-01T00:00:00.000000Z|${id}`);
      expect((await get(`?cursor=${valid}`)).statusCode).toBe(200);
      const bad = [
        '',
        'not*base64',
        'a'.repeat(201),
        encode('garbage'),
        encode(`2026-01-01T00:00:00.000Z|${id}`),
        encode(`2026-02-30T00:00:00.000000Z|${id}`),
        encode(`2026-01-01T24:00:00.000000Z|${id}`),
        encode(`2026-13-01T00:00:00.000000Z|${id}`),
        encode(`0000-01-01T00:00:00.000000Z|${id}`),
        encode('2026-01-01T00:00:00.000000Z|not-a-uuid'),
        encode(`2026-01-01T00:00:00.000000Z|${id}'; DROP TABLE approvals;--`),
        `${valid}&cursor=${valid}`,
      ];
      for (const cursor of bad) {
        const res = await get(`?cursor=${cursor}`);
        expect(res.statusCode, cursor).toBe(400);
        expect(res.json().error.code).toBe('INVALID_QUERY');
      }
    });
  });

  it('applies the error handler when the static UI is served, as in production', async () => {
    const staticDir = mkdtempSync(path.join(tmpdir(), 'sas-static-'));
    writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html>');
    const served = await buildApp({ ...config, staticDir });
    try {
      await served.ready();
      const res = await served.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { 'content-type': 'application/json' },
        payload: '{not json',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        error: { code: 'BAD_REQUEST', message: 'リクエストが不正です。' },
      });
      expect(res.headers['cache-control']).toBe('no-store');
      const page = await served.inject({ method: 'GET', url: '/index.html' });
      expect(page.statusCode).toBe(200);
      expect(page.headers['cache-control']).not.toBe('no-store');
    } finally {
      await served.close();
      rmSync(staticDir, { recursive: true, force: true });
    }
  });
});
