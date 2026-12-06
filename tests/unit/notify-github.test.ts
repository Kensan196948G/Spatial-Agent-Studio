import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(__dirname, '../../scripts/notify-github.sh');
const UNIT = 'spatial-agent-studio-health-prod.service';
const TITLE = `[監視] ${UNIT} が失敗`;

// gh の代わり。引数を NUL 区切り・呼び出しを RS(\\x1e) 区切りで記録し、決まった応答を返す。
// FAKE_FAIL に "create" などの操作名を入れると、その操作だけ失敗する。
const FAKE_GH = `#!/usr/bin/env bash
if [ -n "\${GITHUB_TOKEN:-}\${GH_TOKEN:-}" ]; then echo token >> "$FAKE_LOG.env"; fi
{ printf '%s\\0' "$@"; printf '\\036'; } >> "$FAKE_LOG"
op="$1 $2"
case " \${FAKE_FAIL:-} " in *" $2 "*|*" all "*) exit 1 ;; esac
case "$op" in
  "issue create") echo "https://github.com/o/r/issues/\${FAKE_NUMBER:-123}" ;;
  "issue list") echo "\${FAKE_LIST:-[]}" ;;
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

/** gh の呼び出しを、引数の配列として返す。 */
const calls = (): string[][] =>
  existsSync(log)
    ? readFileSync(log, 'utf8')
        .split('\x1e')
        .filter(Boolean)
        .map((line) => line.split('\0').filter((a) => a !== ''))
    : [];
const ops = () => calls().map((c) => `${c[0]} ${c[1]}`);
const statePath = () => path.join(stateDir, `${UNIT}.state`);
const state = () => readFileSync(statePath(), 'utf8');
const arg = (call: string[], flag: string) => call[call.indexOf(flag) + 1];
/** 状態ファイルの時刻を過去へずらす（間隔の経過を再現する）。 */
function age(seconds: number) {
  const text = state().replace(
    /^(first|last|commented|closed)=(\d+)$/gm,
    (_m, k: string, v: string) => `${k}=${Number(v) === 0 ? 0 : Number(v) - seconds}`,
  );
  writeFileSync(statePath(), text);
}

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
  it('opens one issue on the first failure with only unit, result kind and time', () => {
    const res = run('exit-code');
    expect(res.status).toBe(0);
    expect(ops()).toEqual(['issue list', 'label create', 'issue create']);
    const create = calls()[2]!;
    expect(arg(create, '--title')).toBe(TITLE);
    expect(arg(create, '--label')).toBe('ops-alert');
    const body = arg(create, '--body')!;
    expect(body).toMatch(
      new RegExp(
        `^監視ジョブ \`${UNIT}\` が失敗しました。\\n\\n- 時刻: \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d JST\\n- 結果: exit-code\\n\\n詳細はホストで \`journalctl --user -u ${UNIT} -n 50\` を確認してください。\\n`,
      ),
    );
    expect(body).not.toContain('終了'); // 終了コード（脆弱性の有無などの意味を持つ）は書かない
    expect(body).not.toContain(hostname());
    expect(state()).toMatch(/^repo=o\/r\nissue=123\n/);
  });

  it('creates the label only once', () => {
    run('exit-code');
    run('success', { SAS_ALERT_RECOVER: '0' });
    run('exit-code', { SAS_ALERT_REOPEN: '0' });
    expect(ops().filter((o) => o === 'label create')).toHaveLength(1);
  });

  it('counts repeated failures quietly and backs off comments (1h, 2h, ...)', () => {
    run('exit-code');
    const n = calls().length;
    run('exit-code');
    expect(calls().length).toBe(n); // 間隔内は gh を呼ばない
    expect(state()).toContain('count=2');

    age(3600);
    run('exit-code');
    expect(ops().slice(n)).toEqual(['issue view', 'issue comment']);
    expect(arg(calls().at(-1)!, '--body')).toMatch(/累計 3 回、結果: exit-code/);
    expect(state()).toContain('comments=1');

    age(3600); // 次は2時間あける
    const m = calls().length;
    run('exit-code');
    expect(calls().length).toBe(m);
    age(3600);
    run('exit-code');
    expect(ops().slice(m)).toEqual(['issue view', 'issue comment']);
  });

  it('does not close while failures and successes alternate quickly', () => {
    run('exit-code');
    run('success');
    expect(ops()).not.toContain('issue close');
    expect(state()).toContain('issue=123');
  });

  it('closes after the recovery period and reopens the same issue on a later failure', () => {
    run('exit-code');
    age(900);
    run('success');
    const close = calls().at(-1)!;
    expect(`${close[0]} ${close[1]} ${close[2]}`).toBe('issue close 123');
    expect(arg(close, '--comment')).toMatch(/回復しました（失敗 1 回/);
    expect(state()).toMatch(/closed=[1-9]/);

    run('exit-code');
    expect(ops().filter((o) => o === 'issue create')).toHaveLength(1);
    expect(calls().at(-1)!.slice(0, 3)).toEqual(['issue', 'reopen', '123']);
    expect(state()).toContain('closed=0');
  });

  it('forgets a closed issue after the reopen period and opens a new one', () => {
    run('exit-code');
    age(900);
    run('success');
    age(21600);
    run('success');
    expect(existsSync(statePath())).toBe(false);
    run('exit-code', { FAKE_NUMBER: '124' });
    expect(ops().filter((o) => o === 'issue create')).toHaveLength(2);
  });

  it('keeps the state and retries when closing fails', () => {
    run('exit-code');
    age(900);
    run('success', { FAKE_FAIL: 'close' });
    expect(state()).toContain('closed=0');
    run('success');
    expect(state()).toMatch(/closed=[1-9]/);
  });

  it('keeps the comment schedule when commenting fails', () => {
    run('exit-code');
    age(3600);
    run('exit-code', { FAKE_FAIL: 'comment' });
    expect(state()).toContain('comments=0');
    run('exit-code');
    expect(ops().at(-1)).toBe('issue comment');
    expect(state()).toContain('comments=1');
  });

  it('reuses only an open issue whose title matches exactly when the state was lost', () => {
    const list = JSON.stringify([
      { number: 5, title: `[監視] ${UNIT.replace('-prod', '')} が失敗` },
      { number: 77, title: TITLE },
    ]);
    run('exit-code', { FAKE_LIST: list });
    expect(ops()).not.toContain('issue create');
    expect(state()).toContain('issue=77');
  });

  it('opens a new issue when the previous one was closed by hand', () => {
    run('exit-code');
    age(3600);
    run('exit-code', { FAKE_STATE: 'CLOSED', FAKE_NUMBER: '124' });
    expect(ops().filter((o) => o === 'issue create')).toHaveLength(2);
    expect(state()).toMatch(/issue=124\nfirst=\d+\nlast=\d+\ncount=1\n/);
  });

  it('drops the state when the target repository changed', () => {
    run('exit-code');
    age(900);
    run('success', { SAS_ALERT_REPO: 'other/repo' });
    expect(ops()).not.toContain('issue close');
  });

  it('never fails the job when gh fails, and retries on the next failure', () => {
    const res = run('timeout', { FAKE_FAIL: 'all' });
    expect(res.status).toBe(0);
    expect(existsSync(statePath())).toBe(false);
    run('timeout');
    expect(arg(calls().at(-1)!, '--body')).toContain('- 結果: timeout');
    expect(state()).toContain('issue=123');
  });

  it('ignores tampered state values and invalid settings', () => {
    run('exit-code');
    writeFileSync(
      statePath(),
      state().replace('count=1', 'count=08').replace('issue=123', 'issue=1;rm -rf x'),
    );
    expect(run('exit-code', { SAS_ALERT_COMMENT_INTERVAL: 'abc' }).status).toBe(0);
    expect(state()).toMatch(/issue=123\n/); // 不正な番号は捨て、開いた Issue を探し直して起票
    expect(state()).toContain('count=1');
  });

  it('ignores invalid unit names, a missing result, a bad repo and the disable switch', () => {
    expect(run('exit-code', {}, '../x;rm').status).toBe(0);
    expect(run('').status).toBe(0);
    expect(run('exit-code', { SAS_ALERT_REPO: 'o/r --x' }).status).toBe(0);
    expect(run('exit-code', { SAS_ALERT_DISABLE: '1' }).status).toBe(0);
    expect(calls()).toEqual([]);
  });

  it('waits longer before closing each time the same issue is reopened', () => {
    run('exit-code');
    age(900);
    run('success'); // 閉じる
    run('exit-code'); // 開き直し（1回目）
    expect(state()).toContain('reopens=1');
    age(900);
    run('success');
    expect(state()).toContain('closed=0'); // 30分待つ
    age(900);
    run('success');
    expect(state()).toMatch(/closed=[1-9]/);
    expect(ops().filter((o) => o === 'issue close')).toHaveLength(2);
  });

  it('keeps the closed issue and opens no new one when reopening fails', () => {
    run('exit-code');
    age(900);
    run('success');
    run('exit-code', { FAKE_FAIL: 'reopen' });
    expect(ops().filter((o) => o === 'issue create')).toHaveLength(1);
    expect(state()).toMatch(/issue=123\n/);
    run('exit-code');
    expect(calls().at(-1)!.slice(0, 3)).toEqual(['issue', 'reopen', '123']);
  });

  it('creates the label again for another repository or after a failed create', () => {
    run('exit-code', { FAKE_FAIL: 'create' });
    run('exit-code');
    run('exit-code', { SAS_ALERT_REPO: 'other/repo' });
    const labels = calls().filter((c) => c[0] === 'label');
    expect(labels.map((c) => arg(c, '-R'))).toEqual(['o/r', 'o/r', 'other/repo']);
  });

  it('keeps comments at least 60 seconds apart even if the interval is set to 0', () => {
    run('exit-code');
    const n = calls().length;
    run('exit-code', { SAS_ALERT_COMMENT_INTERVAL: '0' });
    expect(calls().length).toBe(n);
    age(60);
    run('exit-code', { SAS_ALERT_COMMENT_INTERVAL: '0' });
    expect(ops().at(-1)).toBe('issue comment');
  });

  it('ignores GITHUB_TOKEN / GH_TOKEN from the environment and uses the stored gh login', () => {
    run('exit-code', { GITHUB_TOKEN: 'x', GH_TOKEN: 'y' });
    expect(ops()).toContain('issue create');
    expect(existsSync(`${log}.env`)).toBe(false);
  });

  it('does nothing on success when no issue is open', () => {
    expect(run('success').status).toBe(0);
    expect(calls()).toEqual([]);
  });
});
