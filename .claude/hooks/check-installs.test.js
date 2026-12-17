#!/usr/bin/env node
// Tests for check-installs.js: the install notice at a Claude Code session's start or resume when a
// package-lock.json has no node_modules beside it, and silence everywhere else (installed, no lock,
// a compaction or a clear, Cursor's or Grok's run of the same hook, a broken payload). Vendored by
// Marshal's sync.js; run directly or through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const hook = require('./check-installs.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'installs-'));
try {
  const root = path.join(tmp, 'repo');
  fs.mkdirSync(root, { recursive: true });
  const env = { CLAUDE_PROJECT_DIR: root };
  const start = { session_id: 's-1', transcript_path: path.join(tmp, 's-1.jsonl'), cwd: root, hook_event_name: 'SessionStart', source: 'startup' };
  const notice = (out) => (out && out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || '';

  check(hook.decide(start, { env, root }) === null, 'no package-lock.json: nothing to say');
  fs.writeFileSync(path.join(root, 'package-lock.json'), '{}');
  let out = hook.decide(start, { env, root });
  check(out && out.hookSpecificOutput.hookEventName === 'SessionStart' && /run `npm ci` from the repo root/.test(notice(out)), `a lock with no node_modules: the agent is told to run npm ci first (${JSON.stringify(out)})`);
  check(/^Dependencies are not installed/.test(notice(hook.decide({ ...start, source: 'resume' }, { env, root }))), 'a resumed session is told too');
  for (const source of ['compact', 'clear', undefined]) {
    check(hook.decide({ ...start, source }, { env, root }) === null, `a ${source || 'missing'} source is left alone (the autopilot owns a compaction's start)`);
  }
  check(hook.decide({ ...start, hook_event_name: 'UserPromptSubmit' }, { env, root }) === null, 'another event is left alone');
  check(hook.decide(start, { env: { ...env, CURSOR_VERSION: '2.0' }, root }) === null && hook.decide(start, { env: { ...env, GROK_HOOK_EVENT: 'SessionStart' }, root }) === null, "Cursor's and Grok's runs of the hook stay silent");
  check(hook.decide(start, { env: {}, root }) === null, 'outside Claude Code (no CLAUDE_PROJECT_DIR), silent');
  fs.mkdirSync(path.join(root, 'node_modules'));
  check(hook.decide(start, { env, root }) === null, 'installed: nothing to say');
  fs.rmSync(path.join(root, 'node_modules'), { recursive: true });

  // A linked worktree (its .git is a file) has no node_modules of its own, and needs no notice.
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: ../main/.git/worktrees/repo');
  check(hook.decide(start, { env, root }) === null, 'a linked worktree (.git is a file): nothing to say');
  fs.rmSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(root, '.git'));
  check(/npm ci/.test(notice(hook.decide(start, { env, root }))), 'a main checkout (.git is a folder) with no node_modules is still told');
  fs.rmSync(path.join(root, '.git'), { recursive: true });
  // A worktree under the checkout (agent-worktrees/<run>-<task>): Node resolves the parent's packages.
  const nested = path.join(root, 'agent-worktrees', 'run-task');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'package-lock.json'), '{}');
  check(/npm ci/.test(notice(hook.decide(start, { env: { CLAUDE_PROJECT_DIR: nested }, root: nested }))), 'a nested checkout with no node_modules anywhere above is told');
  fs.mkdirSync(path.join(root, 'node_modules'));
  check(hook.decide(start, { env: { CLAUDE_PROJECT_DIR: nested }, root: nested }) === null, "a parent checkout's node_modules resolves: nothing to say");
  fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
  fs.rmSync(path.join(root, 'agent-worktrees'), { recursive: true });

  // The entrypoint, from a copy installed in the repo: JSON on stdout, exit 0, silent on bad input.
  const hooks = path.join(root, '.claude', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  for (const f of ['check-installs.js', 'context-autopilot.js']) fs.copyFileSync(path.join(__dirname, f), path.join(hooks, f));
  const run = (input) => spawnSync(process.execPath, [path.join(hooks, 'check-installs.js')], { input, encoding: 'utf8', env: { ...process.env, CURSOR_VERSION: '', CURSOR_PROJECT_DIR: '', GROK_HOOK_EVENT: '', CLAUDE_PROJECT_DIR: root }, timeout: 30000 });
  let res = run(JSON.stringify(start));
  check(res.status === 0 && /npm ci/.test(notice(JSON.parse(res.stdout || '{}'))), `entrypoint: the notice is printed as SessionStart context (${res.stdout}${res.stderr})`);
  for (const [label, input] of [['not JSON', '{ nope'], ['empty', ''], ['an array', '[]']]) {
    res = run(input);
    check(res.status === 0 && res.stdout === '', `entrypoint: ${label} input prints nothing and exits 0`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`check-installs: ${pass}/${total} cases passed`);
