import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from './config';
import type { User } from '../shared/types';

export const SESSION_COOKIE = 'sas_session';

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** 監査ログを閲覧できるロール（画面の「監査ログ」を持つロールと一致させる）。 */
export const AUDIT_VIEW_ROLES: readonly string[] = ['agent', 'hq', 'it'];

/**
 * @param roles Access で決まったロール。パスワードログイン（開発・テスト用）は null で、
 *              その場合はアカウントの role（manager / staff）で判定する。
 */
export async function createSession(
  pool: Pool,
  userId: string,
  ttlHours: number,
  roles: readonly string[] | null = null,
  subject: string | null = null,
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);
  await pool.query(
    'INSERT INTO sessions (token_hash, user_id, expires_at, roles, subject) VALUES ($1, $2, $3, $4, $5)',
    [hashToken(token), userId, expiresAt, roles ? [...roles] : null, subject],
  );
  await pool.query('DELETE FROM sessions WHERE expires_at < now()');
  return { token, expiresAt };
}

export async function destroySession(pool: Pool, token: string): Promise<void> {
  await pool.query('DELETE FROM sessions WHERE token_hash = $1', [hashToken(token)]);
}

export function mapUser(
  row: {
    id: string;
    email: string;
    name: string;
    role: 'manager' | 'staff';
  },
  roles: readonly string[] | null = null,
): User {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    canApprove: row.role === 'manager',
    canViewAudit: roles ? roles.some((r) => AUDIT_VIEW_ROLES.includes(r)) : row.role === 'manager',
  };
}

/** Access の利用者ID（JWT の sub）として受け入れる形。UUID を想定し、記号は最小限に限る。 */
const SUBJECT_PATTERN = /^[A-Za-z0-9._:-]{1,100}$/;

/** 検証済み JWT の sub を本人IDとして使える形なら返す（メールアドレスは使わない）。 */
export function accessSubject(sub: unknown): string | null {
  return typeof sub === 'string' && SUBJECT_PATTERN.test(sub) ? sub : null;
}

export type SessionInfo = { user: User; subject: string | null };

export async function findSession(pool: Pool, token: string): Promise<SessionInfo | null> {
  const res = await pool.query<{
    id: string;
    email: string;
    name: string;
    role: 'manager' | 'staff';
    roles: string[] | null;
    subject: string | null;
  }>(
    `SELECT u.id, u.email, u.name, u.role, s.roles, s.subject
       FROM sessions s
       JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  const row = res.rows[0];
  return row ? { user: mapUser(row, row.roles), subject: accessSubject(row.subject) } : null;
}


export function setSessionCookie(
  reply: FastifyReply,
  token: string,
  config: AppConfig,
  maxAgeSeconds: number,
): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
    maxAge: maxAgeSeconds,
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
}

export function requestToken(req: FastifyRequest): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const raw = req.cookies?.[SESSION_COOKIE];
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

/**
 * 許可Origin判定。Cloudflare Pages のデプロイ別サブドメイン
 * （<hash>.project.pages.dev）も、設定済み pages.dev プロジェクト配下なら許可する。
 */
export function isAllowedOriginValue(origin: string, allowed: Set<string>): boolean {
  if (allowed.has(origin)) return true;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:') return false;
    for (const candidate of allowed) {
      const base = new URL(candidate);
      if (
        base.protocol === 'https:' &&
        base.hostname.endsWith('.pages.dev') &&
        url.hostname.endsWith(`.${base.hostname}`)
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/** Same-origin / configured origin のみ許可（SameSite=Lax と併用） */
export function isAllowedOrigin(req: FastifyRequest, config: AppConfig): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  const allowed = new Set([
    config.appOrigin,
    ...config.corsOrigins,
    `http://127.0.0.1:${config.port}`,
    `http://localhost:${config.port}`,
    'http://127.0.0.1:5174',
    'http://localhost:5174',
  ]);
  return isAllowedOriginValue(origin, allowed);
}
