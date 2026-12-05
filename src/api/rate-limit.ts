/**
 * メモリ内の固定窓カウンタとレート制限（外部依存なし・単一プロセス前提）。
 *
 * 保持キー数に上限を設け、超えた場合は最も古い窓から捨てる（メモリを有界にする）。
 */
import { isIPv6 } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const MAX_TRACKED_KEYS = 10_000;

export type WindowEntry = { count: number; startedAt: number };

export class FixedWindowStore {
  // 窓を開始した順に並ぶ（期限切れは作り直して末尾へ入れる）ので、先頭が常に最古。
  private readonly entries = new Map<string, WindowEntry>();

  constructor(
    readonly windowMs: number,
    private readonly maxKeys: number = MAX_TRACKED_KEYS,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** 有効な窓があれば返す。 */
  get(key: string): WindowEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.startedAt >= this.windowMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  /** 1回分を数える。 */
  hit(key: string): WindowEntry {
    const current = this.get(key);
    if (current) {
      current.count += 1;
      return current;
    }
    while (this.entries.size >= this.maxKeys) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    const entry = { count: 1, startedAt: Date.now() };
    this.entries.set(key, entry);
    return entry;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }
}

/** IPv6 表記（省略形・末尾の IPv4 表記を含む）を8個の16bit値に展開する。isIPv6 を通った文字列専用。 */
function expandIpv6(address: string): number[] {
  const hex = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a, b, c, d) => {
    const high = (Number(a) << 8) | Number(b);
    const low = (Number(c) << 8) | Number(d);
    return `${high.toString(16)}:${low.toString(16)}`;
  });
  const [head = '', tail] = hex.split('::');
  const parse = (part: string): number[] =>
    part ? part.split(':').map((group) => parseInt(group, 16)) : [];
  const left = parse(head);
  if (tail === undefined) return left;
  const right = parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/**
 * 接続元IPを数える単位に揃える。
 * IPv6 は利用者1人に /64 が割り当てられるのが普通なので /64 に集約し、
 * IPv4-mapped（::ffff:a.b.c.d）は IPv4 と同じ枠にする。
 */
export function clientIpKey(ip: string): string {
  const address = ip.split('%')[0] ?? '';
  if (!isIPv6(address)) return address;
  const groups = expandIpv6(address);
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [high = 0, low = 0] = groups.slice(6);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
  }
  const prefix = groups.slice(0, 4).map((g) => g.toString(16));
  return `${prefix.join(':')}::/64`;
}

/**
 * Fastify の trustProxy 判定。信頼するのは「接続元がループバック」の1ホップだけ。
 * cloudflared は 127.0.0.1 から接続し、X-Forwarded-For の末尾は Cloudflare が足した実クライアントIPになるため、
 * req.ip はその末尾になる。クライアントが自分で付けた先頭側の値は使われない。
 */
export function trustLoopbackHop(address: string, hop: number): boolean {
  return hop === 0 && /^(::1|(::ffff:)?127\.\d+\.\d+\.\d+)$/i.test(address ?? '');
}

/** ルート定義があればそれを、無ければ（404など）URLのパス部分を使う。 */
export function requestPath(req: FastifyRequest): string {
  const route = req.routeOptions?.url;
  if (route?.startsWith('/api/')) return route;
  return req.url.split('?')[0] ?? '';
}

export type RateLimits = { apiPerMinute: number; authPerMinute: number };

/**
 * /api/*（/api/health を除く）に IP（IPv6 は /64）単位の固定窓レート制限を掛ける。/api/auth/* は別枠で厳しくする。
 * 超過時は監査ログへ書かない（大量アクセスで追記専用テーブルを膨らませないため）。
 * CORS ヘッダが 429 にも付くよう、@fastify/cors の登録後に呼ぶこと。
 */
export function registerRateLimit(app: FastifyInstance, limits: RateLimits): void {
  const api = new FixedWindowStore(RATE_LIMIT_WINDOW_MS);
  const auth = new FixedWindowStore(RATE_LIMIT_WINDOW_MS);

  app.addHook('onRequest', async (req, reply) => {
    if (req.method === 'OPTIONS') return;
    const path = requestPath(req);
    if (!path.startsWith('/api/') || path === '/api/health') return;
    const isAuth = path.startsWith('/api/auth/');
    const store = isAuth ? auth : api;
    const limit = isAuth ? limits.authPerMinute : limits.apiPerMinute;
    const entry = store.hit(clientIpKey(req.ip));
    if (entry.count <= limit) return;
    const retryAfter = Math.max(
      1,
      Math.ceil((entry.startedAt + store.windowMs - Date.now()) / 1000),
    );
    return reply
      .code(429)
      .header('Retry-After', String(retryAfter))
      .send({
        error: {
          code: 'RATE_LIMITED',
          message: 'リクエストが多すぎます。しばらく待ってから再試行してください。',
        },
      });
  });
}
