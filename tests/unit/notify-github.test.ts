import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../scripts/notify-github.sh');
const UNIT = 'spatial-agent-studio-health-prod.service';

// gh の代わりに、受け取った引数を記録して決まった応答を返す。
const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG"
[ "\${FAKE_FAIL:-0}" = "1" ] && exit 1
case "$1 $2" in
  "issue create") echo "https://github.com/o/r/issues/\${FAKE_NUMBER:-123}" ;;
  "issue list") [ -n "\${FAKE_OPEN:-}" ] && echo "$FAKE_OPEN" ;;
  "issue view") echo "\${FAKE_STATE:-OPEN}" ;;
esac
exit 0
`;

let dir: string;
let log: string;
let stateDir: string;

function run(result: string, env: Record<string, string> = {}, unit = UNIT) {
  return spawnSync('bash', [SCRIPT, unit], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: dir,
      GH_BIN: path.join(dir, 'gh'),
      FAKE_LOG: log,
      SAS_ALERT_REPO: 'o/r',
      SAS_ALERT_STATE_DIR: stateDir,
      SERVICE_RESULT: result,
      EXIT_CODE: 'exited',
      EXIT_STATUS: result === 'success' ? '0' : '1',
      ...env,
    },
  });
}

const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
const statePath = () => path.join(stateDir, `${UNIT}.state`);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'sas-notify-'));
  log = path.join(dir, 'gh.log');
  stateDir = path.join(dir, 'state');
  writeFileSync(path.join(dir, 'gh'), FAKE_GH);
  chmodSync(path.join(dir, 'gh'), 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('scripts/notify-github.sh', () => {
  it('opens one issue on the first failure without logs or host details', () => {
    const res = run('exit-code');
    expect(res.status).toBe(0);
    const text = readFileSync(log, 'utf8');
    expect(text).toContain(`issue create -R o/r --title [監視] ${UNIT} が失敗 --label ops-alert`);
    expect(text).toContain('結果: exit-code / 終了: exited 1');
    expect(text).not.toContain(hostname());
    expect(calls().filter((l) => l.startsWith('issue create'))).toHaveLength(1);
    expect(readFileSync(statePath(), 'utf8')).toContain('issue=123');
  });

  it('counts repeated failures quietly and comments at most once per interval', () => {
    run('exit-code');
    const before = calls().length;
    run('exit-code');
    expect(calls().length).toBe(before); // 間隔内は gh を呼ばない
    expect(readFileSync(statePath(), 'utf8')).toContain('count=2');

    run('exit-code', { SAS_ALERT_COMMENT_INTERVAL: '0' });
    const after = calls().slice(before);
    expect(after[0]).toBe('issue view 123 -R o/r --json state --jq .state');
    expect(after[1]).toMatch(/^issue comment 123 -R o\/r --body .*累計 3 回/);
  });

  it('closes the issue on recovery and forgets the state', () => {
    run('exit-code');
    run('success');
    expect(calls().at(-1)).toMatch(/^issue close 123 -R o\/r --comment .*回復しました（失敗 1 回/);
    expect(existsSync(statePath())).toBe(false);
  });

  it('does nothing on success when no issue is open', () => {
    expect(run('success').status).toBe(0);
    expect(calls()).toEqual([]);
  });

  it('reuses an open issue with the same title when the state file was lost', () => {
    run('exit-code', { FAKE_OPEN: '77' });
    expect(calls().some((l) => l.startsWith('issue create'))).toBe(false);
    expect(readFileSync(statePath(), 'utf8')).toContain('issue=77');
  });

  it('opens a new issue when the previous one was closed by hand', () => {
    run('exit-code');
    run('exit-code', { SAS_ALERT_COMMENT_INTERVAL: '0', FAKE_STATE: 'CLOSED', FAKE_NUMBER: '124' });
    expect(calls().filter((l) => l.startsWith('issue create'))).toHaveLength(2);
    expect(readFileSync(statePath(), 'utf8')).toMatch(/issue=124\s+first=\d+\s+count=1/);
  });

  it('never fails the job when gh fails, and retries on the next failure', () => {
    const res = run('exit-code', { FAKE_FAIL: '1' });
    expect(res.status).toBe(0);
    expect(existsSync(statePath())).toBe(false);
    run('exit-code');
    expect(readFileSync(statePath(), 'utf8')).toContain('issue=123');
  });

  it('ignores invalid unit names, a missing result and the disable switch', () => {
    expect(run('exit-code', {}, '../x;rm').status).toBe(0);
    expect(run('', {}).status).toBe(0);
    expect(run('exit-code', { SAS_ALERT_DISABLE: '1' }).status).toBe(0);
    expect(calls()).toEqual([]);
  });
});
