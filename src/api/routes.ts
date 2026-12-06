import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { AppConfig } from './config';
import { accessRoleSummary, resolveAccessRoles } from './config';
import { appendAudit, verifyAuditChain } from './audit';
import { TASK_LABEL, buildRun } from './agent';
import {
  CURSOR_TIME_SQL,
  encodeApprovalCursor,
  parseApprovalCursor,
  type ApprovalCursor,
} from './approval-cursor';
import {
  clearSessionCookie,
  createSession,
  destroySession,
  accessSubject,
  findSession,
  isAllowedOrigin,
  mapUser,
  requestToken,
  setSessionCookie,
} from './auth';
import { verifyPassword } from './password';
import { AccessJwtError, verifyAccessJwt } from './access-jwt';
import { AiGateway, AiPolicyError } from './ai/gateway';
import { aiModeOf, createAiProvider } from './ai/provider';
import { getBuildInfo } from './build-info';
import { FixedWindowStore, clientIpKey } from './rate-limit';
import {
  mapApproval,
  mapAudit,
  mapReport,
  mapSiteSummary,
  type ApprovalRow,
  type AuditRow,
  type ReportRow,
  type SiteRow,
} from './mappers';
import type {
  Approval,
  ApprovalStatus,
  AuditEvent,
  AuditVerifyResult,
  Bootstrap,
  Dashboard,
  Report,
  Run,
  RunResult,
  RunStep,
  SiteDetail,
  SiteSummary,
  TaskKind,
  User,
} from '../shared/types';

type Deps = { pool: Pool; config: AppConfig };

const approvalSelect = (extraColumns = '') => `
  SELECT a.*, s.name AS site_name,
         u.name AS requested_by_name, u.role AS requested_by_role,
         d.name AS decided_by_name${extraColumns}
    FROM approvals a
    JOIN sites s ON s.id = a.site_id
    JOIN users u ON u.id = a.requested_by
    LEFT JOIN users d ON d.id = a.decided_by
`;

const APPROVAL_SELECT = approvalSelect();
/** 承認一覧の1ページの件数（上限）。 */
const APPROVAL_PAGE_SIZE = 100;

const REPORT_SELECT = `
  SELECT r.*, s.name AS site_name, u.name AS created_by_name
    FROM reports r
    JOIN sites s ON s.id = r.site_id
    JOIN users u ON u.id = r.created_by
`;

const SITE_SELECT = `
  SELECT s.*,
         (SELECT count(*) FROM approvals a WHERE a.site_id = s.id AND a.status = 'pending') AS pending_approvals,
         (SELECT max(r.created_at) FROM runs r WHERE r.site_id = s.id) AS last_run_at,
         (SELECT v.progress FROM site_versions v WHERE v.site_id = s.id ORDER BY v.version_date DESC LIMIT 1) AS progress,
         (SELECT v.version_date FROM site_versions v WHERE v.site_id = s.id ORDER BY v.version_date DESC LIMIT 1) AS version_date
    FROM sites s
`;

function sendError(
  reply: FastifyReply,
  status: number,
  code: string,
  message: string,
): FastifyReply {
  return reply.code(status).send({ error: { code, message } });
}

async function audit(
  pool: Pool,
  actor: string,
  type: string,
  detail: string,
): Promise<AuditEvent | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 監査の欠落を避けるため、単発追記はロック待ちで打ち切らない
    // （ロック保持側はプール既定の statement / idle タイムアウトで解放される）。
    await client.query('SET LOCAL lock_timeout = 0');
    await client.query('SET LOCAL statement_timeout = 0');
    const event = await appendAudit(client, actor, type, detail);
    await client.query('COMMIT');
    return event;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('[audit] append failed:', (error as Error).message);
    return null;
  } finally {
    client.release();
  }
}

async function authGuard(pool: Pool, req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const token = requestToken(req);
  if (!token) {
    sendError(reply, 401, 'UNAUTHENTICATED', 'ログインが必要です。');
    return;
  }
  const session = await findSession(pool, token);
  if (!session) {
    clearSessionCookie(reply);
    sendError(reply, 401, 'SESSION_EXPIRED', 'セッションが切れました。再ログインしてください。');
    return;
  }
  req.user = session.user;
  req.actorSubject = session.subject;
}

/**
 * 人の操作の監査記録に、Access の利用者ID（本人ID）を付ける（承認事項4）。
 * 共通アカウントでも誰の操作かを Access の管理画面で特定できるようにする。メールアドレスは書かない。
 */
function withSubject(detail: string, subject: string | null): string {
  return subject ? `${detail} / 本人ID: ${subject}` : detail;
}

const loginSchema = z.object({
  email: z.string().trim().email().max(200),
  password: z.string().min(1).max(200),
});
const accessSchema = z.object({ email: z.string().trim().email().max(200) });
const aiNarrateSchema = z.object({
  siteId: z.string().trim().min(1).max(64),
  task: z.enum(['asbuilt', 'safety']),
});
// runs / approvals / reports の id は uuid。形式不正をDBへ渡すと 22P02（500）になるため先に弾く。
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: string): boolean => UUID_RE.test(value);
const runSchema = z.object({ task: z.enum(['asbuilt', 'safety']) });
const decisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  // PostgreSQL の text は NUL を保存できないため、DB に渡す前に拒否する。
  note: z
    .string()
    .trim()
    .max(500)
    .refine((value) => !value.includes('\u0000'))
    // 監査記録の末尾に付く「本人ID」を、メモで偽装させない。
    .refine((value) => !value.includes('本人ID'))
    .optional(),
});

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const AUDIT_DENY_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

/** /api/system/info の稼働時間表示用。プロセス起動時刻で固定。 */
const startedAt = new Date();

function attemptKey(req: FastifyRequest, email: string): string {
  return `${clientIpKey(req.ip)}|${email.toLowerCase()}`;
}

/** 直近8週（月曜始まり・Asia/Tokyo）と直近30日の実行件数。runs の件数のみで、推計値は作らない。 */
async function loadActivity(pool: Pool): Promise<Dashboard['activity']> {
  const weekly = await pool.query<{ week_start: string; count: number }>(
    `WITH weeks AS (
       SELECT date_trunc('week', now() AT TIME ZONE 'Asia/Tokyo') - make_interval(weeks => n) AS start
         FROM generate_series(0, 7) AS n
     )
     SELECT to_char(w.start, 'YYYY-MM-DD') AS week_start, count(r.id)::int AS count
       FROM weeks w
       LEFT JOIN runs r
         ON r.created_at >= w.start AT TIME ZONE 'Asia/Tokyo'
        AND r.created_at < (w.start + interval '7 days') AT TIME ZONE 'Asia/Tokyo'
      GROUP BY w.start
      ORDER BY w.start ASC`,
  );
  const byTask = await pool.query<{ asbuilt: number; safety: number }>(
    `SELECT count(*) FILTER (WHERE task = 'asbuilt')::int AS asbuilt,
            count(*) FILTER (WHERE task = 'safety')::int AS safety
       FROM runs
      WHERE created_at > now() - interval '30 days'`,
  );
  return {
    weeklyRuns: weekly.rows.map((row) => ({ weekStart: row.week_start, count: row.count })),
    runsByTask30d: {
      asbuilt: byTask.rows[0]?.asbuilt ?? 0,
      safety: byTask.rows[0]?.safety ?? 0,
    },
  };
}

/** recent（最新の監査記録）は監査ログを閲覧できる利用者にだけ返す。 */
async function buildDashboard(pool: Pool, user: User): Promise<Dashboard> {
  const siteResult = await pool.query<SiteRow>(`${SITE_SELECT} ORDER BY s.id ASC`);
  const sites: SiteSummary[] = siteResult.rows.map(mapSiteSummary);

  const pendingResult = await pool.query<ApprovalRow>(
    `${APPROVAL_SELECT} WHERE a.status = 'pending' ORDER BY a.created_at DESC LIMIT 5`,
  );
  const pending = pendingResult.rows.map(mapApproval);

  const kpiResult = await pool.query<{ drafts: string; alerts: string }>(
    `SELECT
       (SELECT count(*) FROM approvals WHERE created_at > now() - interval '7 days') AS drafts,
       (SELECT count(*) FROM runs
         WHERE task = 'safety'
           AND result->'scan'->>'verdict' = 'intruded'
           AND created_at > now() - interval '7 days') AS alerts`,
  );
  const drafts = Number(kpiResult.rows[0]?.drafts ?? 0);
  const alerts = Number(kpiResult.rows[0]?.alerts ?? 0);
  const pendingCount = sites.reduce((sum, s) => sum + s.pendingApprovals, 0);

  const recent = user.canViewAudit
    ? (
        await pool.query<AuditRow>(
          'SELECT seq, actor, type, detail, prev_hash, hash, created_at FROM audit_events ORDER BY seq DESC LIMIT 12',
        )
      ).rows.map(mapAudit)
    : [];

  return {
    sites,
    kpis: {
      activeSites: sites.filter((s) => s.status === 'active').length,
      pendingApprovals: pendingCount,
      draftsThisWeek: drafts,
      alertsThisWeek: alerts,
      savedHours: Math.round((drafts * 1.4 + pendingCount * 0.5) * 10) / 10,
    },
    recent,
    pending,
    activity: await loadActivity(pool),
  };
}

async function loadApprovalById(pool: Pool, id: string): Promise<Approval | null> {
  const result = await pool.query<ApprovalRow>(`${APPROVAL_SELECT} WHERE a.id = $1`, [id]);
  const row = result.rows[0];
  return row ? mapApproval(row) : null;
}

async function loadReports(pool: Pool, siteId?: string): Promise<Report[]> {
  const result = siteId
    ? await pool.query<ReportRow>(
        `${REPORT_SELECT} WHERE r.site_id = $1 ORDER BY r.created_at DESC LIMIT 50`,
        [siteId],
      )
    : await pool.query<ReportRow>(`${REPORT_SELECT} ORDER BY r.created_at DESC LIMIT 50`);
  return result.rows.map(mapReport);
}

function mapRunRow(
  row: {
    id: string;
    site_id: string;
    task: TaskKind;
    status: 'completed';
    result: RunResult;
    steps: RunStep[];
    created_at: Date | string;
    requested_by_name: string;
    requested_by_role: 'manager' | 'staff';
  },
  approval: Approval | null,
): Run {
  return {
    id: row.id,
    siteId: row.site_id,
    task: row.task,
    status: row.status,
    createdBy: { name: row.requested_by_name, role: row.requested_by_role },
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(row.created_at).toISOString(),
    result: row.result,
    steps: row.steps,
    approval,
  };
}

export function registerRoutes(app: FastifyInstance, deps: Deps): void {
  const { pool, config } = deps;
  const guard = (req: FastifyRequest, reply: FastifyReply): Promise<void> =>
    authGuard(pool, req, reply);

  // 本番では /api/auth/* に Origin を必須化（Originなしの機械的アクセスを拒否）
  const authOriginBlocked = (req: FastifyRequest): boolean =>
    config.requireOriginAuth && !req.headers.origin;

  // 実AI（LLM）はゲートウェイ経由。キー未設定なら demo プロバイダで動作する。
  const aiGateway = new AiGateway(createAiProvider(config.ai), config.ai);

  // ログイン失敗回数（IP＋メール単位）。キー数は有界。
  const loginAttempts = new FixedWindowStore(LOGIN_WINDOW_MS);
  const build = getBuildInfo();
  const aiMode = aiModeOf(config.ai);

  // ---------- health ----------
  app.get('/api/health', async (_req, reply) => {
    try {
      await pool.query('SELECT 1');
      return {
        ok: true,
        db: 'up',
        ...build,
        time: new Date().toISOString(),
        aiMode,
      };
    } catch {
      return reply.code(503).send({ ok: false, db: 'down', ...build });
    }
  });

  // ---------- auth ----------
  app.post('/api/auth/login', async (req, reply) => {
    if (authOriginBlocked(req)) {
      return sendError(reply, 403, 'ORIGIN_REQUIRED', 'Originヘッダが必要です。');
    }
    if (!isAllowedOrigin(req, config)) {
      return sendError(reply, 403, 'ORIGIN_FORBIDDEN', '許可されていないOriginです。');
    }
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        'INVALID_BODY',
        'メールアドレスとパスワードを入力してください。',
      );
    }
    const { email, password } = parsed.data;
    // 本番ではデモアカウント（@example.com）のパスワードログインを無効化する
    if (!config.demoLogin && email.toLowerCase().endsWith('@example.com')) {
      await audit(pool, 'SYSTEM', 'DEMO_LOGIN_DISABLED', 'デモアカウントのログインは無効です');
      return sendError(
        reply,
        401,
        'DEMO_LOGIN_DISABLED',
        'デモアカウントのログインは本番では無効です。',
      );
    }
    const key = attemptKey(req, email);
    if ((loginAttempts.get(key)?.count ?? 0) >= LOGIN_MAX_ATTEMPTS) {
      await audit(pool, 'SYSTEM', 'LOGIN_THROTTLED', `試行回数超過: ${email}`);
      return sendError(
        reply,
        429,
        'TOO_MANY_ATTEMPTS',
        '試行回数が上限に達しました。10分後に再試行してください。',
      );
    }

    const result = await pool.query<{
      id: string;
      email: string;
      name: string;
      role: 'manager' | 'staff';
      password_hash: string;
    }>('SELECT id, email, name, role, password_hash FROM users WHERE email = $1', [
      email.toLowerCase(),
    ]);
    const row = result.rows[0];
    if (!row || !verifyPassword(password, row.password_hash)) {
      loginAttempts.hit(key);
      await audit(pool, 'SYSTEM', 'LOGIN_FAILED', `認証失敗: ${email.toLowerCase()}`);
      return sendError(
        reply,
        401,
        'INVALID_CREDENTIALS',
        'メールアドレスまたはパスワードが正しくありません。',
      );
    }
    loginAttempts.delete(key);
    const { token, expiresAt } = await createSession(pool, row.id, config.sessionTtlHours);
    const maxAge = Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    setSessionCookie(reply, token, config, maxAge);
    await audit(pool, `HUMAN:${row.name}`, 'LOGIN', 'ログイン');
    return { user: mapUser(row), token };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    if (!isAllowedOrigin(req, config)) {
      return sendError(reply, 403, 'ORIGIN_FORBIDDEN', '許可されていないOriginです。');
    }
    const token = requestToken(req);
    if (token) {
      const session = await findSession(pool, token);
      await destroySession(pool, token);
      if (session) {
        await audit(
          pool,
          `HUMAN:${session.user.name}`,
          'LOGOUT',
          withSubject('ログアウト', session.subject),
        );
      }
    }
    clearSessionCookie(reply);
    return reply.code(204).send();
  });

  app.get('/api/auth/me', { preHandler: guard }, async (req) => ({ user: req.user as User }));

  /**
   * Cloudflare Access 通過後のサインイン。
   *
   * Access が本人確認を行い、SPA は同Originの /cdn-cgi/access/get-identity から
   * メールアドレスを取得してこのエンドポイントへ渡す。どのロールを許すかは
   * 環境変数 `SAS_ACCESS_ROLES`（個別）／`SAS_ACCESS_ROLE_DOMAINS`（ドメイン）で決まり、
   * 未登録のメールは拒否する。実在のメールアドレスはリポジトリに置かない。
   */
  app.post('/api/auth/access', async (req, reply) => {
    if (authOriginBlocked(req)) {
      return sendError(reply, 403, 'ORIGIN_REQUIRED', 'Originヘッダが必要です。');
    }
    if (!isAllowedOrigin(req, config)) {
      return sendError(reply, 403, 'ORIGIN_FORBIDDEN', '許可されていないOriginです。');
    }
    // Access の JWT を検証して email を得る（本番の正規経路）。
    // 本文のメールは Access 未検証でも任意の人物になれてしまうため、既定では使わない。
    let email: string;
    let subject: string | null = null;
    if (config.requireAccessJwt) {
      const jwtConfig = config.accessJwt;
      if (!jwtConfig) {
        return sendError(
          reply,
          503,
          'ACCESS_JWT_NOT_CONFIGURED',
          'Access JWT の設定がありません。',
        );
      }
      const token = req.headers['cf-access-jwt-assertion'];
      if (!token || Array.isArray(token)) {
        await audit(pool, 'SYSTEM', 'ACCESS_JWT_REQUIRED', 'Access JWTがありません');
        return sendError(reply, 401, 'ACCESS_JWT_REQUIRED', 'Accessの認証情報がありません。');
      }
      try {
        const claims = await verifyAccessJwt(token, jwtConfig);
        email = claims.email;
        subject = accessSubject(claims.sub);
      } catch (error) {
        const code = error instanceof AccessJwtError ? error.code : 'ACCESS_JWT_INVALID';
        await audit(pool, 'SYSTEM', 'ACCESS_JWT_REJECTED', `Access JWT検証失敗: ${code}`);
        return sendError(reply, 401, code, 'Accessの認証情報を検証できませんでした。');
      }
    } else {
      // 互換モード（プレビュー/開発）。本番では SAS_ACCESS_EMAIL_LOGIN=false で無効化する。
      if (!config.accessEmailLogin) {
        await audit(
          pool,
          'SYSTEM',
          'ACCESS_EMAIL_LOGIN_DISABLED',
          'Accessメールログインは無効です',
        );
        return sendError(
          reply,
          503,
          'ACCESS_EMAIL_LOGIN_DISABLED',
          'この環境ではAccessメールによるログインは無効です。',
        );
      }
      const parsed = accessSchema.safeParse(req.body);
      if (!parsed.success) {
        return sendError(reply, 400, 'INVALID_BODY', 'メールアドレスを指定してください。');
      }
      email = parsed.data.email.toLowerCase();
    }
    const roles = resolveAccessRoles(config, email);
    if (!roles || roles.length === 0) {
      await audit(pool, 'SYSTEM', 'ACCESS_ROLE_UNMAPPED', 'Accessメールにロールが未設定');
      return sendError(
        reply,
        403,
        'ROLE_NOT_MAPPED',
        'このアカウントにはロールが割り当てられていません。管理者に連絡してください。',
      );
    }
    // 承認できるのは現場代理人（agent）だけ。hq / it のみの割当には承認権限を付けない。
    const accountEmail = roles.includes('agent') ? 'manager@example.com' : 'staff@example.com';
    const result = await pool.query<{
      id: string;
      email: string;
      name: string;
      role: 'manager' | 'staff';
    }>('SELECT id, email, name, role FROM users WHERE email = $1', [accountEmail]);
    const row = result.rows[0];
    if (!row) {
      return sendError(reply, 500, 'DEMO_USER_MISSING', 'デモアカウントが初期化されていません。');
    }
    const { token, expiresAt } = await createSession(
      pool,
      row.id,
      config.sessionTtlHours,
      roles,
      subject,
    );
    const maxAge = Math.max(1, Math.floor((expiresAt.getTime() - Date.now()) / 1000));
    setSessionCookie(reply, token, config, maxAge);
    await audit(
      pool,
      `HUMAN:${row.name}`,
      'ACCESS_LOGIN',
      withSubject(`Access認証: ${roles.join('/')}`, subject),
    );
    return { user: mapUser(row, roles), token, roles, defaultRole: roles[0] };
  });

  app.get('/api/bootstrap', { preHandler: guard }, async (req) => {
    const user = req.user as User;
    const dashboard = await buildDashboard(pool, user);
    const bootstrap: Bootstrap = { user, dashboard };
    return bootstrap;
  });

  // ---------- dashboard / sites ----------
  app.get('/api/dashboard', { preHandler: guard }, async (req) =>
    buildDashboard(pool, req.user as User),
  );

  app.get('/api/sites', { preHandler: guard }, async () => {
    const result = await pool.query<SiteRow>(`${SITE_SELECT} ORDER BY s.id ASC`);
    return { sites: result.rows.map(mapSiteSummary) };
  });

  app.get('/api/sites/:id', { preHandler: guard }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const siteResult = await pool.query<SiteRow>(`${SITE_SELECT} WHERE s.id = $1`, [id]);
    const row = siteResult.rows[0];
    if (!row) return sendError(reply, 404, 'SITE_NOT_FOUND', '現場が見つかりません。');
    const versionResult = await pool.query<{
      version_date: Date | string;
      progress: string;
      is_latest: boolean;
    }>(
      `SELECT version_date, progress, is_latest FROM site_versions
        WHERE site_id = $1 ORDER BY version_date ASC`,
      [id],
    );
    const detail: SiteDetail = {
      ...mapSiteSummary(row),
      model: row.model,
      versions: versionResult.rows.map((v) => ({
        date:
          v.version_date instanceof Date
            ? v.version_date.toISOString().slice(0, 10)
            : String(v.version_date).slice(0, 10),
        label: '',
        progress: Number(v.progress),
        isLatest: v.is_latest,
      })),
    };
    detail.versions = detail.versions.map((v) => ({
      ...v,
      label: `${Number(v.date.slice(5, 7))}/${v.date.slice(8, 10)}`,
    }));
    return detail;
  });

  app.get('/api/sites/:id/reports', { preHandler: guard }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const site = await pool.query('SELECT 1 FROM sites WHERE id = $1', [id]);
    if (!site.rowCount) return sendError(reply, 404, 'SITE_NOT_FOUND', '現場が見つかりません。');
    return { reports: await loadReports(pool, id) };
  });

  // ---------- AI run (demo orchestrator + deterministic engine) ----------
  app.post('/api/sites/:id/runs', { preHandler: guard }, async (req, reply) => {
    if (!isAllowedOrigin(req, config)) {
      return sendError(reply, 403, 'ORIGIN_FORBIDDEN', '許可されていないOriginです。');
    }
    const parsed = runSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        'INVALID_BODY',
        'task は asbuilt または safety を指定してください。',
      );
    }
    const user = req.user as User;
    const { id } = req.params as { id: string };
    const task = parsed.data.task;
    const siteResult = await pool.query<SiteRow>('SELECT * FROM sites WHERE id = $1', [id]);
    const site = siteResult.rows[0];
    if (!site) return sendError(reply, 404, 'SITE_NOT_FOUND', '現場が見つかりません。');

    const built = buildRun(task, { id: site.id, name: site.name, model: site.model });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const runResult = await client.query<{ id: string; created_at: Date }>(
        `INSERT INTO runs (site_id, task, status, requested_by, result, steps)
         VALUES ($1, $2, 'completed', $3, $4, $5)
         RETURNING id, created_at`,
        [site.id, task, user.id, JSON.stringify(built.result), JSON.stringify(built.steps)],
      );
      const runRow = runResult.rows[0]!;
      const approvalResult = await client.query<{
        id: string;
        created_at: Date;
      }>(
        `INSERT INTO approvals
           (run_id, site_id, title, summary, risk, task, verdict, verdict_tone, metrics, findings, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id, created_at`,
        [
          runRow.id,
          site.id,
          built.approval.title,
          built.approval.summary,
          built.approval.risk,
          task,
          built.approval.verdict,
          built.approval.verdictTone,
          JSON.stringify(built.approval.metrics),
          built.approval.findings,
          user.id,
        ],
      );
      const approvalRow = approvalResult.rows[0]!;

      const events: AuditEvent[] = [];
      events.push(
        await appendAudit(
          client,
          `HUMAN:${user.name}`,
          'RUN_REQUESTED',
          withSubject(`${site.name} / ${TASK_LABEL[task]}`, req.actorSubject),
        ),
      );
      events.push(
        await appendAudit(
          client,
          'AI:計算エンジン（デモ）',
          'RUN_COMPLETED',
          `${TASK_LABEL[task]} / 判定 ${built.approval.verdict}`,
        ),
      );
      events.push(
        await appendAudit(
          client,
          'SYSTEM',
          'APPROVAL_REQUESTED',
          `${built.approval.title}（影響度: ${built.approval.risk}）`,
        ),
      );
      await client.query('COMMIT');

      const approval: Approval = {
        id: approvalRow.id,
        runId: runRow.id,
        siteId: site.id,
        siteName: site.name,
        title: built.approval.title,
        summary: built.approval.summary,
        risk: built.approval.risk,
        status: 'pending',
        requestedBy: { name: user.name, role: user.role },
        decidedBy: null,
        decidedAt: null,
        createdAt: approvalRow.created_at.toISOString(),
        task,
        verdict: built.approval.verdict,
        verdictTone: built.approval.verdictTone,
        metrics: built.approval.metrics,
        findings: built.approval.findings,
      };
      const run: Run = {
        id: runRow.id,
        siteId: site.id,
        task,
        status: 'completed',
        createdBy: { name: user.name, role: user.role },
        createdAt: runRow.created_at.toISOString(),
        result: built.result,
        steps: built.steps,
        approval,
      };
      return reply.code(201).send({ run, auditEvents: events });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/api/runs/:id', { preHandler: guard }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id)) return sendError(reply, 404, 'RUN_NOT_FOUND', '実行結果が見つかりません。');
    const result = await pool.query<{
      id: string;
      site_id: string;
      task: TaskKind;
      status: 'completed';
      result: RunResult;
      steps: RunStep[];
      created_at: Date;
      requested_by_name: string;
      requested_by_role: 'manager' | 'staff';
    }>(
      `SELECT r.id, r.site_id, r.task, r.status, r.result, r.steps, r.created_at,
              u.name AS requested_by_name, u.role AS requested_by_role
         FROM runs r JOIN users u ON u.id = r.requested_by
        WHERE r.id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return sendError(reply, 404, 'RUN_NOT_FOUND', '実行結果が見つかりません。');
    const approvalResult = await pool.query<ApprovalRow>(
      `${APPROVAL_SELECT} WHERE a.run_id = $1 ORDER BY a.created_at DESC LIMIT 1`,
      [id],
    );
    const approval = approvalResult.rows[0] ? mapApproval(approvalResult.rows[0]) : null;
    return { run: mapRunRow(row, approval) };
  });

  // ---------- approvals ----------
  app.get('/api/approvals', { preHandler: guard }, async (req, reply) => {
    const query = req.query as { status?: string; cursor?: unknown };
    const status = query.status ?? 'pending';
    if (!['pending', 'approved', 'rejected', 'all'].includes(status)) {
      return sendError(
        reply,
        400,
        'INVALID_QUERY',
        'status は pending/approved/rejected/all です。',
      );
    }
    let cursor: ApprovalCursor | null = null;
    if (query.cursor !== undefined) {
      cursor = parseApprovalCursor(query.cursor);
      if (!cursor) return sendError(reply, 400, 'INVALID_QUERY', 'cursor が不正です。');
    }
    const params: string[] = [];
    const where: string[] = [];
    if (status !== 'all') {
      params.push(status as ApprovalStatus);
      where.push(`a.status = $${params.length}`);
    }
    if (cursor) {
      params.push(cursor.createdAt, cursor.id);
      where.push(
        `(a.created_at, a.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
      );
    }
    // 次ページの有無を知るため、上限より1件多く取る。
    const result = await pool.query<ApprovalRow & { cursor_time: string }>(
      `${approvalSelect(`, ${CURSOR_TIME_SQL} AS cursor_time`)}
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY a.created_at DESC, a.id DESC
        LIMIT ${APPROVAL_PAGE_SIZE + 1}`,
      params,
    );
    const rows = result.rows.slice(0, APPROVAL_PAGE_SIZE);
    const approvals = rows.map(mapApproval);
    const last = rows[rows.length - 1];
    if (result.rows.length <= APPROVAL_PAGE_SIZE || !last) return { approvals };
    return {
      approvals,
      nextCursor: encodeApprovalCursor({ createdAt: last.cursor_time, id: last.id }),
    };
  });

  app.get('/api/approvals/:id', { preHandler: guard }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!isUuid(id))
      return sendError(reply, 404, 'APPROVAL_NOT_FOUND', '承認依頼が見つかりません。');
    const approval = await loadApprovalById(pool, id);
    if (!approval) return sendError(reply, 404, 'APPROVAL_NOT_FOUND', '承認依頼が見つかりません。');
    return { approval };
  });

  app.post('/api/approvals/:id/decision', { preHandler: guard }, async (req, reply) => {
    if (!isAllowedOrigin(req, config)) {
      return sendError(reply, 403, 'ORIGIN_FORBIDDEN', '許可されていないOriginです。');
    }
    const parsed = decisionSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        'INVALID_BODY',
        'decision は approve または reject を指定してください。',
      );
    }
    const user = req.user as User;
    const { id } = req.params as { id: string };
    if (!isUuid(id))
      return sendError(reply, 404, 'APPROVAL_NOT_FOUND', '承認依頼が見つかりません。');
    const { decision, note } = parsed.data;

    if (!user.canApprove) {
      await audit(
        pool,
        `HUMAN:${user.name}`,
        'DENY',
        withSubject(`承認権限なし: approval ${id}`, req.actorSubject),
      );
      return sendError(
        reply,
        403,
        'FORBIDDEN',
        '承認・却下は現場代理人（承認権限あり）のみ実行できます。',
      );
    }

    let committedReport: Report | null = null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query<ApprovalRow>(
        `${APPROVAL_SELECT} WHERE a.id = $1 FOR UPDATE OF a`,
        [id],
      );
      const row = current.rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'APPROVAL_NOT_FOUND', '承認依頼が見つかりません。');
      }
      if (row.status !== 'pending') {
        await client.query('ROLLBACK');
        return sendError(reply, 409, 'ALREADY_DECIDED', 'この承認依頼はすでに判断済みです。');
      }

      const status: ApprovalStatus = decision === 'approve' ? 'approved' : 'rejected';
      await client.query(
        'UPDATE approvals SET status = $1, decided_by = $2, decided_at = now() WHERE id = $3',
        [status, user.id, id],
      );

      let report: Report | null = null;
      if (decision === 'approve') {
        const reportResult = await client.query<{ id: string }>(
          `INSERT INTO reports (site_id, run_id, approval_id, title, verdict, verdict_tone, metrics, findings, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           RETURNING id`,
          [
            row.site_id,
            row.run_id,
            row.id,
            row.title.replace('（ドラフト）を確定', '').replace('を確認', ''),
            row.verdict,
            row.verdict_tone,
            JSON.stringify(row.metrics),
            row.findings,
            user.id,
          ],
        );
        const reportId = reportResult.rows[0]!.id;
        await appendAudit(
          client,
          `HUMAN:${user.name}`,
          'APPROVED',
          withSubject(
            `${row.title} / ${row.site_name}${note ? ` / メモ: ${note}` : ''}`,
            req.actorSubject,
          ),
        );
        await appendAudit(client, 'SYSTEM', 'REPORT_CREATED', `${row.title} / report ${reportId}`);
        const reportRow = await client.query<ReportRow>(`${REPORT_SELECT} WHERE r.id = $1`, [
          reportId,
        ]);
        report = reportRow.rows[0] ? mapReport(reportRow.rows[0]) : null;
      } else {
        await appendAudit(
          client,
          `HUMAN:${user.name}`,
          'REJECTED',
          withSubject(
            `${row.title} / ${row.site_name}${note ? ` / 理由: ${note}` : ''}`,
            req.actorSubject,
          ),
        );
      }

      await client.query('COMMIT');
      committedReport = report;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
    // 接続を返してから再取得する（保持したまま取得するとプール枯渇時に確定済みが 500 になる）。
    const approval = await loadApprovalById(pool, id);
    return { approval, report: committedReport };
  });

  // ---------- reports ----------
  app.get('/api/reports', { preHandler: guard }, async () => ({
    reports: await loadReports(pool),
  }));

  // ---------- audit ----------
  // 監査ログの閲覧は、画面に「監査ログ」を持つロール（現場代理人・本社・IT）に限る。
  // 拒否の監査記録は利用者×経路ごとに一定時間に1件とし、連打で監査ログ（追記専用）を膨らませない。
  const auditDenials = new FixedWindowStore(AUDIT_DENY_WINDOW_MS);
  const auditViewGuard = async (
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<FastifyReply | void> => {
    await guard(req, reply);
    if (reply.sent || !req.user) return reply;
    const user = req.user as User;
    if (user.canViewAudit) return;
    const route = req.routeOptions.url ?? '/api/audit';
    // 共通アカウントでも、本人ごとに拒否を記録する（Access の本人IDが無い場合はアカウント単位）。
    const key = `${user.id}:${req.actorSubject ?? ''}:${route}`;
    if (auditDenials.hit(key).count === 1) {
      const recorded = await audit(
        pool,
        `HUMAN:${user.name}`,
        'DENY',
        withSubject(`監査ログの閲覧権限なし: ${route}`, req.actorSubject),
      );
      if (!recorded) auditDenials.delete(key); // 記録できなかった場合は次の拒否で記録し直す
    } else {
      req.log.warn({ route }, 'audit view denied (not recorded again within window)');
    }
    sendError(reply, 403, 'FORBIDDEN', '監査ログは現場代理人・本社・IT部門のみ閲覧できます。');
    return reply;
  };

  app.get('/api/audit', { preHandler: auditViewGuard }, async (req) => {
    const query = req.query as { limit?: string };
    const limit = Math.min(500, Math.max(1, Number(query.limit ?? 200) || 200));
    const events = await pool.query<AuditRow>(
      'SELECT seq, actor, type, detail, prev_hash, hash, created_at FROM audit_events ORDER BY seq DESC LIMIT $1',
      [limit],
    );
    const client = await pool.connect();
    let verify: AuditVerifyResult;
    try {
      verify = await verifyAuditChain(client);
    } finally {
      client.release();
    }
    return { events: events.rows.map(mapAudit), verify };
  });

  app.get('/api/audit/verify', { preHandler: auditViewGuard }, async () => {
    const client = await pool.connect();
    try {
      return { verify: await verifyAuditChain(client) };
    } finally {
      client.release();
    }
  });

  /**
   * AIによる文章生成（数値は計算エンジンの結果のみ。
   * AIの出力は文章に限定し、判定・数値の算出は行わない）。
   */
  app.post('/api/ai/narrate', { preHandler: guard }, async (req, reply) => {
    if (!isAllowedOrigin(req, config)) {
      return sendError(reply, 403, 'ORIGIN_FORBIDDEN', '許可されていないOriginです。');
    }
    const parsed = aiNarrateSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'INVALID_BODY', 'siteId と task を指定してください。');
    }
    const { siteId, task } = parsed.data;
    const siteResult = await pool.query<SiteRow>('SELECT * FROM sites WHERE id = $1', [siteId]);
    const site = siteResult.rows[0];
    if (!site) return sendError(reply, 404, 'SITE_NOT_FOUND', '現場が見つかりません。');

    // 数値・判定は決定的な計算エンジンから取得（AIには文章化だけをさせる）
    const built = buildRun(task, { id: site.id, name: site.name, model: site.model });
    try {
      const { narration, meta } = await aiGateway.narrate({
        siteName: site.name,
        task: TASK_LABEL[task],
        verdict: built.approval.verdict,
        metrics: built.approval.metrics,
      });
      await audit(
        pool,
        `AI:${meta.provider}`,
        'AI_CALL',
        `${meta.model} site=${site.id} task=${task} tokens=${meta.usage.inputTokens + meta.usage.outputTokens} latency=${meta.latencyMs}ms live=${meta.live}`,
      );
      return { narration, meta };
    } catch (error) {
      if (error instanceof AiPolicyError) {
        await audit(pool, 'SYSTEM', 'AI_BLOCKED', `${error.code} site=${site.id} task=${task}`);
        const status =
          error.code === 'AI_RATE_LIMITED' || error.code === 'AI_BUDGET_EXCEEDED'
            ? 429
            : error.code === 'AI_UPSTREAM_FAILED'
              ? 502
              : 422;
        return sendError(reply, status, error.code, error.message);
      }
      throw error;
    }
  });

  /**
   * システム設定画面向けの環境情報。秘密情報（接続文字列・実メールアドレス）は返さない。
   */
  app.get('/api/system/info', { preHandler: guard }, async (req) => {
    // 監査チェーンの検証結果は /api/audit/verify と同じ扱い（閲覧できるロールにだけ返す）。
    const canViewAudit = (req.user as User).canViewAudit;
    const client = await pool.connect();
    try {
      const counts = await pool.query<{
        sites: number;
        users: number;
        approvals: number;
        reports: number;
        audit_events: number;
        database: string;
      }>(`
        SELECT
          (SELECT count(*) FROM sites)::int AS sites,
          (SELECT count(*) FROM users)::int AS users,
          (SELECT count(*) FROM approvals)::int AS approvals,
          (SELECT count(*) FROM reports)::int AS reports,
          (SELECT count(*) FROM audit_events)::int AS audit_events,
          current_database() AS database
      `);
      const verify = canViewAudit ? await verifyAuditChain(client) : null;
      const row = counts.rows[0]!;
      return {
        version: build.version,
        nodeEnv: config.nodeEnv,
        aiMode,
        startedAt: startedAt.toISOString(),
        uptimeSec: Math.round(process.uptime()),
        session: { ttlHours: config.sessionTtlHours, cookieSecure: config.cookieSecure },
        access: {
          ...accessRoleSummary(config),
          roles: ['field', 'agent', 'hq', 'it'],
        },
        ai: {
          ...aiGateway.usage(),
          maxTokensPerCall: config.ai.maxTokensPerCall,
          maxCallsPerMinute: config.ai.maxCallsPerMinute,
        },
        db: { up: true, name: row.database },
        counts: {
          sites: row.sites,
          users: row.users,
          approvals: row.approvals,
          reports: row.reports,
          auditEvents: row.audit_events,
        },
        audit: verify,
        cors: { origins: new Set([config.appOrigin, ...config.corsOrigins]).size },
      };
    } finally {
      client.release();
    }
  });
}
