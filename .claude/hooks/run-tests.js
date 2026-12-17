#!/usr/bin/env node
// Runs every Marshal suite in this repo: each *.test.js under .claude/hooks/ and
// .claude/scripts/. One CI line, so adding a suite never needs a CI change (a CI step that named
// suites by path once kept running the old set while a new one was never run). Vendored by
// Marshal's sync.js.
//   node .claude/hooks/run-tests.js
// A repo's PR CI can run a subset through three env switches (unset, every suite runs):
// CI_SKIP_WORKTREE=1, CI_AGENT_FAST=1 and CI_AGENT_MINIMAL=1.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dirs = [__dirname, path.join(__dirname, '..', 'scripts')];
let suites = dirs.flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join(d, f)) : []));
// ponytail: a repo that runs worktree.test.js as its own CI step (or only on a main push) drops it here.
if (process.env.CI_SKIP_WORKTREE === '1') {
  suites = suites.filter((s) => !s.endsWith(`${path.sep}worktree.test.js`));
}
// ponytail: on PR/dev CI skip ssm-run (SSM guard matrix); the full matrix still runs on a main push.
if (process.env.CI_AGENT_FAST === '1') {
  suites = suites.filter((s) => !s.endsWith(`${path.sep}ssm-run.test.js`));
}
// ponytail: PR CI keeps git-policy, destructive-sql and registration only; every suite runs on a main push.
const MINIMAL = new Set(['check-destructive-sql.test.js', 'check-git-policy.test.js', 'registration.test.js']);
if (process.env.CI_AGENT_MINIMAL === '1') {
  suites = suites.filter((s) => MINIMAL.has(path.basename(s)));
}
if (!suites.length) {
  console.error('run-tests: no suites found (expected .claude/hooks/*.test.js)');
  process.exit(1);
}
// A suite run inside a Claude Code cloud session must not inherit its cloud marker: the guards would
// answer every ask with a one-time code, and the suites pin the local answers (a suite that wants the
// cloud sets it itself).
const SUITE_ENV = { ...process.env };
delete SUITE_ENV.CLAUDE_CODE_REMOTE;
delete SUITE_ENV.CLAUDE_CODE_REMOTE_SESSION_ID;
let failed = 0;
for (const s of suites) {
  const rel = path.relative(path.join(__dirname, '..', '..'), s).split(path.sep).join('/');
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [s], { encoding: 'utf8', timeout: 300000, env: SUITE_ENV });
  const ok = r.status === 0;
  if (!ok) failed++;
  const last = ((r.stdout || '').trim().split('\n').pop() || '').trim();
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${rel}  ${last}  (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (!ok) console.log(`${(r.stdout || '').slice(-2000)}\n${(r.stderr || '').slice(-4000)}`);
}
console.log(`run-tests: ${suites.length - failed}/${suites.length} suites passed`);
process.exit(failed ? 1 : 0);
