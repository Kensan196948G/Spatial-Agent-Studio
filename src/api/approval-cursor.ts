/**
 * 承認一覧のページング用カーソル。`(created_at, id)` を base64url で包む。
 * pg が返す Date はミリ秒までのため、時刻は DB 側で作ったマイクロ秒の文字列をそのまま持つ。
 */
export type ApprovalCursor = { createdAt: string; id: string };

/** DB 側でカーソル用の時刻を作る式（UTC・マイクロ秒）。parse が受け付ける形式と一致させる。 */
export const CURSOR_TIME_SQL = `to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const BASE64URL_RE = /^[A-Za-z0-9_-]{1,200}$/;
const PAYLOAD_RE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d{6}Z\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

export function encodeApprovalCursor({ createdAt, id }: ApprovalCursor): string {
  return Buffer.from(`${createdAt}|${id}`, 'utf8').toString('base64url');
}

/** 不正なら null。DB がエラー（500）にする値（実在しない日時など）もここで落とす。 */
export function parseApprovalCursor(value: unknown): ApprovalCursor | null {
  if (typeof value !== 'string' || !BASE64URL_RE.test(value)) return null;
  const match = PAYLOAD_RE.exec(Buffer.from(value, 'base64url').toString('utf8'));
  if (!match) return null;
  const [payload, seconds, id] = match as unknown as [string, string, string];
  // PostgreSQL は西暦0年を受け付けない。
  if (seconds.startsWith('0000')) return null;
  const date = new Date(`${seconds}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== seconds) return null;
  return { createdAt: payload.slice(0, payload.indexOf('|')), id };
}
