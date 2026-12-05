import fs from 'node:fs';
import path from 'node:path';
import { loadAiConfig, type AiConfig } from './ai/provider';
import type { AccessJwtConfig } from './access-jwt';
import type { RateLimits } from './rate-limit';

export type RoleKey = 'field' | 'agent' | 'hq' | 'it';

export const ROLE_KEYS: RoleKey[] = ['field', 'agent', 'hq', 'it'];

export type RoleMap = Record<string, RoleKey[]>;

export type AppConfig = {
  port: number;
  databaseUrl: string;
  appOrigin: string;
  nodeEnv: string;
  cookieSecure: boolean;
  sessionTtlHours: number;
  staticDir: string;
  corsOrigins: string[];
  /** Cloudflare Access のメールアドレス → 許可ロール（先頭が既定ロール）。 */
  accessRoles: Record<string, RoleKey[]>;
  /** メールドメイン → 許可ロール（個別指定が無い場合のフォールバック）。 */
  accessRoleDomains: Record<string, RoleKey[]>;
  /** 割当ファイル（1行1件）。指定時はこのファイルが env より優先される。 */
  accessRolesFile?: string;
  /** 実AI（LLM）プロバイダの設定。キー未設定なら demo。 */
  ai: AiConfig;
  /** デモアカウント（@example.com）のパスワードログインを許可するか。本番は false。 */
  demoLogin: boolean;
  /** /api/auth/* で Origin ヘッダを必須にするか。本番は true。 */
  requireOriginAuth: boolean;
  /** /api/auth/access（Accessメールでのセッション発行）を許可するか。本番は false。 */
  accessEmailLogin: boolean;
  /** Access JWT を必須にするか（本番は true）。teamDomain/aud が揃っている場合のみ有効。 */
  requireAccessJwt: boolean;
  /** Access JWT の検証設定（未設定なら JWT 検証は行わない）。 */
  accessJwt?: AccessJwtConfig;
  /** IPごとの1分あたりの上限（/api/*。auth は /api/auth/* の別枠）。 */
  rateLimit: RateLimits;
};

/** 画面操作や E2E（同一IPから多数のログイン）で当たらない余裕を持たせた既定値。 */
export const DEFAULT_RATE_LIMITS: RateLimits = { apiPerMinute: 1200, authPerMinute: 120 };

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

const BOOLEAN_ENV = [
  'SAS_DEMO_LOGIN',
  'SAS_REQUIRE_ORIGIN_AUTH',
  'SAS_ACCESS_EMAIL_LOGIN',
  'SAS_REQUIRE_ACCESS_JWT',
];

/**
 * 起動時の整合チェック。誤記が黙って緩い側へ解釈されるのを防ぐ。
 * エラー文には変数名だけを含め、値は出さない。
 */
export function validateConfig(
  config: Pick<AppConfig, 'requireAccessJwt' | 'accessJwt'>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const invalid = BOOLEAN_ENV.filter(
    (name) => !['', 'true', 'false', undefined].includes(env[name]),
  );
  if (invalid.length > 0) {
    throw new Error(`${invalid.join(', ')} must be "true" or "false" (or unset)`);
  }
  if (config.requireAccessJwt && !(config.accessJwt?.teamDomain && config.accessJwt.aud)) {
    throw new Error(
      'SAS_REQUIRE_ACCESS_JWT=true requires SAS_ACCESS_TEAM_DOMAIN and SAS_ACCESS_AUD',
    );
  }
}

/**
 * `SAS_ACCESS_ROLES` は `{"user@example.com":["agent","hq","it"]}` 形式のJSON。
 * メールアドレスは公開リポジトリへ入れないため、コードではなく環境変数で渡す。
 */
export function parseAccessRoles(raw: string | undefined): Record<string, RoleKey[]> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, RoleKey[]> = {};
    for (const [email, roles] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(roles)) continue;
      const clean = roles.filter((r): r is RoleKey => ROLE_KEYS.includes(r as RoleKey));
      const key = email.trim().toLowerCase();
      if (key && clean.length > 0) out[key] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

/** `SAS_ACCESS_ROLE_DOMAINS` は `{"example.co.jp":["field"]}` 形式のJSON。 */
export function parseAccessRoleDomains(raw: string | undefined): Record<string, RoleKey[]> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, RoleKey[]> = {};
    for (const [domain, roles] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(roles)) continue;
      const clean = roles.filter((r): r is RoleKey => ROLE_KEYS.includes(r as RoleKey));
      const key = domain.trim().toLowerCase().replace(/^@/, '');
      if (key && clean.length > 0) out[key] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function loadDotEnv(): void {
  try {
    process.loadEnvFile('.env');
  } catch {
    // optional
  }
}

/**
 * ロール割当ファイルの形式（1行1件）。
 *   email,role1,role2,...
 *   @domain,role1,role2,...   ← ドメイン単位のフォールバック
 * `#` 始まりの行と空行は無視する。メールは小文字に正規化して扱う。
 */
export function parseRoleLines(raw: string): RoleMap {
  const out: RoleMap = {};
  for (const line of raw.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const [emailPart, ...roleParts] = text.split(',');
    const key = (emailPart || '').trim().toLowerCase();
    if (!key.includes('@')) continue;
    const roles = roleParts
      .map((r) => r.trim().toLowerCase())
      .filter((r): r is RoleKey => ROLE_KEYS.includes(r as RoleKey));
    if (roles.length > 0) out[key] = roles;
  }
  return out;
}

const fileCache = new Map<string, { mtimeMs: number; size: number; map: RoleMap }>();

/** 割当ファイルを読む。更新時刻が変わったときだけ再読込する（編集後は再起動不要）。 */
export function readRoleFile(file: string): RoleMap | null {
  try {
    const st = fs.statSync(file);
    const cached = fileCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.map;
    const map = parseRoleLines(fs.readFileSync(file, 'utf8'));
    fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, map });
    return map;
  } catch {
    return null;
  }
}

/** email に許可されたロール。ファイルがあれば個別指定 → ドメイン → env の順で解決する。 */
export function resolveAccessRoles(config: AppConfig, email: string): RoleKey[] | undefined {
  const key = email.trim().toLowerCase();
  const domain = key.split('@')[1] || '';
  if (config.accessRolesFile) {
    const fromFile = readRoleFile(config.accessRolesFile);
    if (fromFile) {
      const hit = fromFile[key] ?? fromFile[`@${domain}`];
      if (hit) return hit;
    }
  }
  return config.accessRoles[key] ?? config.accessRoleDomains[domain];
}

export function accessRoleSummary(config: AppConfig): {
  mode: 'file' | 'env';
  mappedAddresses: number;
  mappedDomains: number;
} {
  if (config.accessRolesFile) {
    const fromFile = readRoleFile(config.accessRolesFile);
    if (fromFile) {
      const keys = Object.keys(fromFile);
      return {
        mode: 'file',
        mappedAddresses: keys.filter((k) => !k.startsWith('@')).length,
        mappedDomains: keys.filter((k) => k.startsWith('@')).length,
      };
    }
  }
  return {
    mode: 'env',
    mappedAddresses: Object.keys(config.accessRoles).length,
    mappedDomains: Object.keys(config.accessRoleDomains).length,
  };
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  loadDotEnv();
  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const localSocketUrl = 'postgresql:///spatial_agent_studio?host=/var/run/postgresql';
  const databaseUrl =
    overrides.databaseUrl ??
    process.env.DATABASE_URL ??
    (nodeEnv === 'production' ? undefined : localSocketUrl);
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is required in production (see .env.example)');
  }
  const config: AppConfig = {
    port: overrides.port ?? Number(process.env.PORT ?? 7440),
    databaseUrl,
    appOrigin: overrides.appOrigin ?? process.env.APP_ORIGIN ?? 'http://127.0.0.1:5174',
    nodeEnv,
    cookieSecure:
      overrides.cookieSecure ??
      (process.env.COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production'),
    sessionTtlHours: overrides.sessionTtlHours ?? Number(process.env.SESSION_TTL_HOURS ?? 8),
    staticDir: overrides.staticDir ?? path.resolve('dist/web'),
    corsOrigins:
      overrides.corsOrigins ??
      (process.env.CORS_ORIGINS ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    accessRoles: overrides.accessRoles ?? parseAccessRoles(process.env.SAS_ACCESS_ROLES),
    accessRoleDomains:
      overrides.accessRoleDomains ?? parseAccessRoleDomains(process.env.SAS_ACCESS_ROLE_DOMAINS),
    accessRolesFile: overrides.accessRolesFile ?? (process.env.SAS_ACCESS_ROLES_FILE || undefined),
    ai: overrides.ai ?? loadAiConfig(),
    demoLogin: overrides.demoLogin ?? (process.env.SAS_DEMO_LOGIN ?? 'true') !== 'false',
    requireOriginAuth:
      overrides.requireOriginAuth ?? (process.env.SAS_REQUIRE_ORIGIN_AUTH ?? 'false') === 'true',
    accessEmailLogin:
      overrides.accessEmailLogin ?? (process.env.SAS_ACCESS_EMAIL_LOGIN ?? 'true') !== 'false',
    requireAccessJwt:
      overrides.requireAccessJwt ?? (process.env.SAS_REQUIRE_ACCESS_JWT ?? 'false') === 'true',
    accessJwt:
      overrides.accessJwt ??
      (process.env.SAS_ACCESS_TEAM_DOMAIN && process.env.SAS_ACCESS_AUD
        ? {
            teamDomain: process.env.SAS_ACCESS_TEAM_DOMAIN,
            aud: process.env.SAS_ACCESS_AUD,
          }
        : undefined),
    rateLimit: overrides.rateLimit ?? {
      apiPerMinute: positiveInt(
        process.env.SAS_RATE_LIMIT_API_PER_MINUTE,
        DEFAULT_RATE_LIMITS.apiPerMinute,
      ),
      authPerMinute: positiveInt(
        process.env.SAS_RATE_LIMIT_AUTH_PER_MINUTE,
        DEFAULT_RATE_LIMITS.authPerMinute,
      ),
    },
  };
  validateConfig(config);
  return config;
}
