import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../scripts/offsite-backup.sh');
const DB = 'spatial_agent_studio_prod';

// wrangler の代わり。r2 object put/get をローカルのディレクトリで再現し、呼び出しを記録する。
// FAKE_FAIL に put / get を入れるとその操作だけ失敗、FAKE_CORRUPT=1 で取り戻す内容を壊す。
// R2 のバケットロックを模して、既にあるキーへの put は拒否する。.env を読む挙動も模す。
const FAKE_WRANGLER = `#!/usr/bin/env bash
if [ -n "\${CLOUDFLARE_API_TOKEN:-}\${CF_API_TOKEN:-}\${CLOUDFLARE_API_KEY:-}" ]; then echo token >> "$FAKE_LOG.env"; fi
{ printf '%s\\0' "$@"; printf '\\036'; } >> "$FAKE_LOG"
[ "$1 $2" = "r2 object" ] || exit 9
op="$3"; target="$4"; shift 4
file=""; remote=0
while [ $# -gt 0 ]; do
  case "$1" in --file) file="$2"; shift 2 ;; --remote) remote=1; shift ;; *) shift ;; esac
done
[ "$remote" = 1 ] || exit 8
if [ -f .env ]; then echo dotenv >> "$FAKE_LOG.env"; fi
case " \${FAKE_FAIL:-} " in *" $op "*) exit 1 ;; esac
obj="$FAKE_R2/$target"
case "$op" in
  put) [ ! -e "$obj" ] || exit 1; mkdir -p "$(dirname "$obj")"; cp "$file" "$obj" ;;
  get) cp "$obj" "$file" || exit 1; if [ -n "\${FAKE_CORRUPT:-}" ]; then echo x >> "$file"; fi ;;
  *) exit 7 ;;
esac
`;

let dir: string;
let r2: string;
let log: string;
let backups: string;
let audits: string;
let state: string;
let identity: string;
let recipients: string;

function sh(cmd: string, args: string[]) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${cmd} failed: ${res.stderr}`);
  return res.stdout;
}

/** 元ファイルと .sha256 を作る（backup-db.sh / export-audit.sh と同じ形式）。mtime で新旧を決める。 */
function source(dirPath: string, name: string, body: string, mtime: number) {
  const file = path.join(dirPath, name);
  writeFileSync(file, body);
  writeFileSync(`${file}.sha256`, sh('sha256sum', [file]));
  utimesSync(file, mtime, mtime);
  return file;
}

function run(env: Record<string, string> = {}, db = DB) {
  return spawnSync('bash', [SCRIPT, db], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      WRANGLER_BIN: path.join(dir, 'wrangler'),
      FAKE_LOG: log,
      FAKE_R2: r2,
      OFFSITE_BUCKET: 'test-bucket',
      OFFSITE_RECIPIENTS: recipients,
      BACKUP_DIR: backups,
      AUDIT_OUT_DIR: audits,
      OFFSITE_STATE_DIR: state,
      ...env,
    },
  });
}

const calls = (): string[][] =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\x1e')
        .filter(Boolean)
        .map((c) => c.split('\0').filter((a) => a !== ''))
    : [];
const puts = () => calls().filter((c) => c[2] === 'put');
const stateLine = () => readFileSync(path.join(state, `offsite-${DB}.txt`), 'utf8');
/** R2 上のオブジェクト（<種類>/<名前>.<送信時刻>.age）を探す。 */
const objects = (kind: string, name: string) =>
  existsSync(path.join(r2, 'test-bucket', kind))
    ? readdirSync(path.join(r2, 'test-bucket', kind))
        .filter((f) =>
          new RegExp(`^${name.replace(/\./g, '\\.')}\\.\\d{8}T\\d{15}Z\\.age$`).test(f),
        )
        .map((f) => path.join(r2, 'test-bucket', kind, f))
    : [];
const decrypt = (file: string) =>
  spawnSync('age', ['-d', '-i', identity, file], { encoding: 'utf8' }).stdout;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sas-offsite-'));
  r2 = path.join(dir, 'r2');
  log = path.join(dir, 'wrangler.log');
  backups = path.join(dir, 'backups');
  audits = path.join(dir, 'audits');
  state = path.join(dir, 'state');
  mkdirSync(backups);
  mkdirSync(audits);
  writeFileSync(path.join(dir, 'wrangler'), FAKE_WRANGLER);
  chmodSync(path.join(dir, 'wrangler'), 0o755);
  identity = path.join(dir, 'key.txt');
  sh('age-keygen', ['-o', identity]);
  mkdirSync(path.join(dir, 'config'));
  recipients = path.join(dir, 'config', 'offsite-age.pub');
  writeFileSync(recipients, sh('age-keygen', ['-y', identity]));
  const t = Date.now() / 1000;
  source(backups, `${DB}-20261201T000000Z.dump`, 'old dump', t - 7200);
  source(backups, `${DB}-20261202T000000Z.dump`, 'PGDMP new dump', t - 60);
  source(backups, 'spatial_agent_studio_preview-20261202T000000Z.dump', 'staging', t);
  source(audits, `audit-${DB}-20261202T000000Z.csv`, 'seq,actor\n1,本人ID\n', t - 30);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('scripts/offsite-backup.sh', () => {
  it('encrypts the latest prod dump and audit CSV, uploads them and checks the round trip', () => {
    const res = run();
    expect(res.status, res.stderr).toBe(0);
    const [db] = objects('db', `${DB}-20261202T000000Z.dump`);
    const [audit] = objects('audit', `audit-${DB}-20261202T000000Z.csv`);
    expect(db && audit).toBeTruthy();
    expect(decrypt(db!)).toBe('PGDMP new dump');
    expect(decrypt(audit!)).toBe('seq,actor\n1,本人ID\n');
    // 平文は送らない
    expect(readFileSync(db!, 'latin1')).not.toContain('PGDMP');
    expect(readFileSync(audit!, 'utf8')).not.toContain('本人ID');
    expect(calls().map((c) => c[2])).toEqual(['put', 'get', 'put', 'get']);
    expect(calls().every((c) => c.includes('--remote'))).toBe(true);
    expect(stateLine()).toMatch(/^\S+Z OK bucket=test-bucket sent=2 skipped=0\n$/);
  });

  it('does not upload the same files again', () => {
    run();
    const n = calls().length;
    const res = run();
    expect(res.status).toBe(0);
    expect(calls().length).toBe(n);
    expect(stateLine()).toContain('OK bucket=test-bucket sent=0 skipped=2');
  });

  it('uploads only what changed', () => {
    run();
    source(backups, `${DB}-20261203T000000Z.dump`, 'newer dump', Date.now() / 1000);
    expect(run().status).toBe(0);
    expect(puts().at(-1)![3]).toMatch(
      new RegExp(`^test-bucket/db/${DB}-20261203T000000Z\\.dump\\.\\d{8}T\\d{15}Z\\.age$`),
    );
    expect(stateLine()).toContain('sent=1 skipped=1');
  });

  it('refuses a dump whose sha256 does not match and sends nothing for it', () => {
    writeFileSync(path.join(backups, `${DB}-20261202T000000Z.dump`), 'tampered');
    const res = run();
    expect(res.status).toBe(1);
    expect(puts()).toEqual([]);
    expect(stateLine()).toMatch(/ NG db の sha256 が一致しません/);
  });

  it('ignores outputs without a .sha256 (still being written)', () => {
    writeFileSync(path.join(backups, `${DB}-20261204T000000Z.dump`), 'partial');
    expect(run().status).toBe(0);
    expect(puts()[0]![3]).toContain(`test-bucket/db/${DB}-20261202T000000Z.dump.`);
  });

  it('stops when the recipients file is missing, holds a secret key or has junk', () => {
    const cases: Array<[string, RegExp]> = [
      ['', /公開鍵ファイルがありません/],
      [readFileSync(identity, 'utf8'), /秘密鍵が含まれています/],
      ['not-a-key\n', /公開鍵（age1...）が見つかりません/],
      [`${readFileSync(recipients, 'utf8')}extra\n`, /解釈できない行/],
    ];
    const original = readFileSync(recipients, 'utf8');
    for (const [content, message] of cases) {
      if (content) writeFileSync(recipients, content);
      else rmSync(recipients);
      const res = run();
      expect(res.status).toBe(1);
      expect(stateLine()).toMatch(message);
      writeFileSync(recipients, original);
    }
    expect(calls()).toEqual([]);
  });

  it('fails, records NG and retries next time when the upload fails', () => {
    const res = run({ FAKE_FAIL: 'put' });
    expect(res.status).toBe(1);
    expect(stateLine()).toMatch(/ NG db を送れません/);
    expect(existsSync(path.join(state, `offsite-${DB}-db.sha256`))).toBe(false);
    expect(run().status).toBe(0);
    expect(stateLine()).toContain('sent=2');
  });

  it('fails when the object read back differs or cannot be read', () => {
    expect(run({ FAKE_CORRUPT: '1' }).status).toBe(1);
    expect(stateLine()).toMatch(/ NG db の送信内容が一致しません/);
    expect(run({ FAKE_FAIL: 'get' }).status).toBe(1);
    expect(stateLine()).toMatch(/ NG db を取り戻せません/);
  });

  it('resends under a new key after a failed check, because locked objects cannot be overwritten', () => {
    expect(run({ FAKE_CORRUPT: '1' }).status).toBe(1);
    const res = run();
    expect(res.status, res.stderr).toBe(0);
    const sent = objects('db', `${DB}-20261202T000000Z.dump`);
    expect(sent).toHaveLength(2);
    expect(stateLine()).toContain('sent=2');
  });

  it('records NG instead of leaving RUNNING when it stops on an unexpected error', () => {
    chmodSync(path.join(backups, `${DB}-20261202T000000Z.dump.sha256`), 0o000);
    const res = run();
    expect(res.status).not.toBe(0);
    expect(stateLine()).toMatch(/ NG /);
    expect(stateLine()).not.toMatch(/ RUNNING /);
  });

  it('fails with a clear reason when a source directory is missing', () => {
    rmSync(backups, { recursive: true });
    expect(run().status).toBe(1);
    expect(stateLine()).toMatch(/ NG db のディレクトリがありません/);
  });

  it('stops when a private age key is left in the config directory', () => {
    writeFileSync(path.join(dir, 'config', 'offsite-age.key'), readFileSync(identity));
    expect(run().status).toBe(1);
    expect(stateLine()).toMatch(/秘密鍵があります/);
    expect(calls()).toEqual([]);
  });

  it('runs wrangler outside the checkout so a stray .env cannot inject credentials', () => {
    writeFileSync(path.join(dir, '.env'), 'CLOUDFLARE_API_TOKEN=x\n');
    const res = spawnSync('bash', [SCRIPT, DB], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dir,
        WRANGLER_BIN: path.join(dir, 'wrangler'),
        FAKE_LOG: log,
        FAKE_R2: r2,
        OFFSITE_BUCKET: 'test-bucket',
        OFFSITE_RECIPIENTS: recipients,
        BACKUP_DIR: backups,
        AUDIT_OUT_DIR: audits,
        OFFSITE_STATE_DIR: state,
      },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(`${log}.env`)).toBe(false);
  });

  it('uses the stored wrangler login, not API token variables from the environment', () => {
    run({ CLOUDFLARE_API_TOKEN: 'x', CF_API_TOKEN: 'y', CLOUDFLARE_API_KEY: 'z' });
    expect(puts()).toHaveLength(2);
    expect(existsSync(`${log}.env`)).toBe(false);
  });

  it('fails when there is no audit CSV to send', () => {
    rmSync(audits, { recursive: true });
    mkdirSync(audits);
    expect(run().status).toBe(1);
    expect(stateLine()).toMatch(/ NG audit の元ファイルがありません/);
  });

  it('rejects unknown databases and bad bucket names before doing anything', () => {
    expect(run({}, 'other_db').status).toBe(2);
    expect(run({ OFFSITE_BUCKET: 'Bad/Bucket' }).status).toBe(2);
    expect(calls()).toEqual([]);
  });
});
