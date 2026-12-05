#!/usr/bin/env node
/**
 * Local CI runner for Spatial Agent Studio.
 *
 * Why this exists:
 *   The DeepSeek Harness self-evolution policy classifies `.github/workflows/**`
 *   as DEPLOY=critical and denies AI writes there. This runner is the policy-safe
 *   CI equivalent: it executes the real verification suite on this host and posts
 *   a GitHub commit status (`ci/local-verify`) that main's ruleset requires.
 *
 * It is not a fake check: every configured command must exit 0 before success is
 * posted. Logs are kept in /tmp; a small JSON summary is written under
 * docs/progress/evidence/.
 *
 * Usage:
 *   pnpm ci:local            # current HEAD
 *   pnpm ci:local <sha>      # same, asserting that <sha> is the checked-out HEAD
 *
 * A status is posted only for what was actually tested: <sha> must equal HEAD and
 * the working tree must be clean before and after the run. Use CI_LOCAL_SKIP_STATUS=1
 * to run against uncommitted changes without posting.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CONTEXT = 'ci/local-verify';
const SUMMARY_DIR = join(process.cwd(), 'docs', 'progress', 'evidence');
mkdirSync(SUMMARY_DIR, { recursive: true });

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

function resolveRepo() {
  const url = git(['remote', 'get-url', 'origin']);
  const match = url.match(/github\.com[/:]([^/]+)\/(.+?)(?:\.git)?$/);
  if (!match) throw new Error(`Cannot resolve GitHub repository from origin: ${url}`);
  return `${match[1]}/${match[2].replace(/\.git$/, '')}`;
}

const repo = process.env.GITHUB_REPOSITORY ?? resolveRepo();
const postStatus = process.env.CI_LOCAL_SKIP_STATUS !== '1';
const requested = (process.argv[2] ?? 'HEAD').toLowerCase();
if (requested !== 'head' && !/^[0-9a-f]{7,40}$/.test(requested)) {
  throw new Error(`Invalid commit SHA: ${requested}`);
}
const sha = git(['rev-parse', 'HEAD']);
if (requested !== 'head' && !sha.startsWith(requested)) {
  throw new Error(`Commit ${requested} is not the checked-out HEAD (${sha})`);
}

/** Why the checkout no longer matches `sha`, or null when it still does. */
function checkoutDrift() {
  const head = git(['rev-parse', 'HEAD']);
  if (head !== sha) return `HEAD moved to ${head}`;
  const dirty = git(['status', '--porcelain', '--untracked-files=normal']);
  return dirty ? `working tree is not clean:\n${dirty}` : null;
}

if (postStatus) {
  const drift = checkoutDrift();
  if (drift) {
    console.error(`[ci-local] refusing to run: ${drift}`);
    process.exit(1);
  }
}

const steps = [
  { name: 'format', script: 'format:check', timeout: 120_000 },
  { name: 'typecheck', script: 'typecheck', timeout: 120_000 },
  { name: 'lint', script: 'lint', timeout: 120_000 },
  { name: 'unit', script: 'test:unit', timeout: 120_000 },
  { name: 'api-integration', script: 'test:api', timeout: 180_000 },
  { name: 'e2e', script: 'test:e2e', timeout: 900_000 },
  { name: 'secret-scan', script: 'secret-scan', timeout: 120_000 },
  // Merge gate: no unresolved high / critical advisories (dev dependencies included).
  { name: 'dependency-audit', script: 'audit:high', timeout: 120_000 },
];

const startedAt = new Date().toISOString();
const results = [];
let failedStep = null;

console.log(`[ci-local] repo=${repo} sha=${sha}`);
console.log(`[ci-local] context=${CONTEXT} steps=${steps.map((s) => s.name).join(',')}`);

for (const step of steps) {
  const t0 = Date.now();
  console.log(`\n[ci-local] >>> ${step.name}`);
  const run = spawnSync('pnpm', ['run', step.script], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: step.timeout,
    env: { ...process.env, CI: '1' },
  });
  const durationMs = Date.now() - t0;
  const ok = run.status === 0 && !run.error;
  results.push({
    name: step.name,
    ok,
    exitCode: run.status,
    durationMs,
    error: run.error ? String(run.error.message) : null,
  });
  console.log(
    `[ci-local] <<< ${step.name}: ${ok ? 'PASS' : 'FAIL'} (${(durationMs / 1000).toFixed(1)}s, exit=${run.status})`,
  );
  if (!ok) {
    failedStep = step.name;
    const out = `${run.stdout ?? ''}\n${run.stderr ?? ''}`.trim();
    console.error(out.slice(-8000));
    break;
  }
}

const drift = postStatus ? checkoutDrift() : null;
if (drift) {
  console.error(`[ci-local] checkout changed during the run: ${drift}`);
  failedStep ??= 'checkout-drift';
}

const state = failedStep ? 'failure' : 'success';
const description = failedStep
  ? `failed: ${failedStep}`.slice(0, 140)
  : 'format/typecheck/lint/unit/api/e2e/secret-scan/audit passed'.slice(0, 140);
const targetUrl = `https://github.com/${repo}/commit/${sha}`;
const finishedAt = new Date().toISOString();

const summary = {
  repo,
  sha,
  context: CONTEXT,
  state,
  failedStep,
  description,
  startedAt,
  finishedAt,
  targetUrl,
  steps: results,
};
const summaryPath = join(SUMMARY_DIR, `ci-local-${sha.slice(0, 7)}.json`);
writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
console.log(`\n[ci-local] summary=${summaryPath}`);

if (!postStatus) {
  console.log('[ci-local] status posting skipped (CI_LOCAL_SKIP_STATUS=1)');
} else {
  const args = [
    'api',
    `repos/${repo}/statuses/${sha}`,
    '-X',
    'POST',
    '-f',
    `state=${state}`,
    '-f',
    `context=${CONTEXT}`,
    '-f',
    `description=${description}`,
    '-f',
    `target_url=${targetUrl}`,
  ];
  const posted = spawnSync('gh', args, { encoding: 'utf8' });
  if (posted.status !== 0) {
    console.error('[ci-local] failed to post GitHub status:');
    console.error(`${posted.stdout ?? ''}\n${posted.stderr ?? ''}`.trim().slice(-4000));
    process.exitCode = 1;
  } else {
    console.log(`[ci-local] GitHub status posted: ${state} (${CONTEXT}) on ${sha}`);
  }
}

if (state !== 'success') process.exitCode = 1;
console.log(`\n[ci-local] RESULT: ${state.toUpperCase()}`);
