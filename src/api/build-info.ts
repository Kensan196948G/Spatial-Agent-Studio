/**
 * 稼働中のコードを識別する情報。起動時に1回だけ読み、取得できなくても起動は止めない。
 * 起動後に checkout が更新されても、返すのはプロセスが読み込んだ時点の値になる。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type BuildInfo = { version: string; commit: string | null };

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export function readCommit(cwd: string = ROOT): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd,
      timeout: 5000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return /^[0-9a-f]{4,40}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

export function readVersion(root: string = ROOT): string {
  try {
    const pkg = JSON.parse(readFileSync(`${root}/package.json`, 'utf8')) as { version?: unknown };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

let cached: BuildInfo | undefined;

export function getBuildInfo(): BuildInfo {
  cached ??= { version: readVersion(), commit: readCommit() };
  return cached;
}
