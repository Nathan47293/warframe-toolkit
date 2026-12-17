#!/usr/bin/env node
// Tests for session-role.js, the session-start line: with agent.features unset, the checklist to show
// (the eight rows and the suggested ticks) and how to save the answer; once set, one line naming the
// features that are on; with tasks ticked, where the session keeps its task list; a cloud session told
// it is a helper, its identity taken from the environment and its fresh clone moved to the integration
// branch; and silence everywhere else (a compaction,
// an unknown source, Cursor's or Grok's run, a broken payload). Everything runs in a throwaway folder,
// with a global git config of its own: no real setting or identity is touched.
// Vendored by Marshal's sync.js; run directly or through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');
const hook = require('./session-role.js');
const feat = require('./lib/features.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'session-role-'));
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
};
const ctx = (out) => (out && out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || '';
// The features ticked (agent.features), in a global git config of the test's own, never the developer's.
const ticked = (value) => {
  const file = path.join(tmp, `features-${value === null ? 'unset' : value.replace(/\W+/g, '-') || 'empty'}.gitconfig`);
  fs.writeFileSync(file, value === null ? '' : `[agent]\n\tfeatures = ${value}\n`);
  return { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' };
};

try {
  const root = path.join(tmp, 'repo');
  write(path.join(root, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'Example', branches: { production: 'main' } });
  const env = (value) => ({ CLAUDE_PROJECT_DIR: root, ...ticked(value) });
  const start = (sid, extra = {}) => ({ session_id: sid, transcript_path: path.join(tmp, `${sid}.jsonl`), cwd: root, hook_event_name: 'SessionStart', source: 'startup', ...extra });
  const decide = (p, value = 'all', opts = {}) => hook.decide(p, { root, ...opts, env: { ...env(value), ...(opts.env || {}) } });

  // ---- Silence ---------------------------------------------------------------------------------------
  for (const source of ['compact', undefined]) check(decide(start('a-1', { source })) === null, `a ${source || 'missing'} source is left alone`);
  check(decide(start('a-1', { hook_event_name: 'UserPromptSubmit' })) === null, 'another event is left alone');
  check(decide(start('a-1'), 'all', { env: { CURSOR_VERSION: '2.0' } }) === null && decide(start('a-1'), 'all', { env: { GROK_HOOK_EVENT: 'SessionStart' } }) === null, "Cursor's and Grok's runs stay silent");
  check(hook.decide(start('a-1'), { root, env: ticked('all') }) === null, 'outside Claude Code (no CLAUDE_PROJECT_DIR), silent');
  check(decide(start('../a-1')) === null && decide(start('')) === null, 'a session id that is no plain name is left alone');

  // ---- Unset: the checklist, to show in the first reply --------------------------------------------------
  let text = ctx(decide(start('a-1'), null));
  check(/^\[features\] This person has not picked their tooling features yet/.test(text) && text.includes('In your first reply, before anything else, show them this checklist'), `unset: the agent is told to show the checklist first (${text.slice(0, 160)})`);
  check(feat.ROWS.every((r, i) => text.includes(`${i + 1}. ${r.name} (\`${r.key}\`): `)) && feat.ROWS.length === 8, 'unset: all eight rows, numbered, each with its key');
  check(text.includes('Context autopilot (`autopilot`): before a long conversation is compacted, saves a handoff note and picks up from it after (suggested)') && text.includes('(`lean`): "minimal diff, no speculative code" style rules in every session (suggested)') && (text.match(/\(suggested\)/g) || []).length === 2, 'unset: the suggested ticks are Context autopilot and Lean-code rules, and only those');
  check(text.includes('`git config --global agent.features <keys, comma-separated>`') && text.includes('`none` for none') && text.includes('change my tooling features'), 'unset: how to save the answer, and how to change it later');
  check(!text.includes('[tasks]'), 'unset: no task-list line (nothing is ticked)');
  for (const source of ['resume', 'clear', 'fork']) check(/^\[features\] This person has not picked/.test(ctx(decide(start('a-1', { source }), null))), `unset: a ${source} start shows it too, until they answer`);

  // ---- Set: one line naming what is on -------------------------------------------------------------------
  text = ctx(decide(start('b-2'), 'jira, Tasks ship'));
  check(text.startsWith('[features] Tooling features on (`git config --global agent.features`): Task wrap-up, Jira tracking, Hands-off shipping.') && text.includes('change my tooling features'), `set: the features on, in checklist order, whatever the case and separators (${text})`);
  check(text.includes("[tasks] This session's task list is `.agent-tooling/state/tasks/b-2.json`") && text.includes("never Claude Code's built-in task tools"), `tasks ticked: the session's task file is named (${text})`);
  text = ctx(decide(start('c-3'), 'all'));
  check(feat.ROWS.every((r) => text.includes(r.name)) && text.includes('.agent-tooling/state/tasks/c-3.json'), 'all: every feature named, and the task file');
  text = ctx(decide(start('d-4'), 'none'));
  check(text.startsWith('[features] No tooling features are on') && !text.includes('[tasks]') && !text.includes('checklist'), `none: one line saying nothing is on, and no checklist (${text})`);
  text = ctx(decide(start('d-4'), 'jira'));
  check(!text.includes('[tasks]') && text.includes('Jira tracking'), 'jira alone: no task-list line');
  check(text.includes("[jira] Keep this session's Jira-tracked tasks in `.agent-tooling/state/tasks/d-4.json`") && text.includes('the milestone hook reads'), `jira alone: the session file for its tracked tasks is named, where the milestone hook reads their keys (${text})`);
  check(!ctx(decide(start('d-4'), 'jira, tasks')).includes('[jira]'), 'jira with tasks: the task list line is the only one');

  // ---- A cloud session is a helper the laptop starts; it takes the developer's identity ----------------
  {
    const cloudRoot = path.join(tmp, 'cloud-repo');
    fs.mkdirSync(cloudRoot, { recursive: true });
    const gc = path.join(tmp, 'cloud.gitconfig');
    write(gc, '');
    const base = { ...process.env, CLAUDE_PROJECT_DIR: cloudRoot, CLAUDE_CODE_REMOTE: 'true', GIT_CONFIG_GLOBAL: gc, GIT_CONFIG_NOSYSTEM: '1' };
    for (const key of ['CURSOR_PROJECT_DIR', 'CURSOR_VERSION', 'GROK_HOOK_EVENT', 'AGENT_TOOLING_GIT_NAME', 'AGENT_TOOLING_GIT_EMAIL']) delete base[key];
    const git = (...args) => execFileSync('git', args, { cwd: cloudRoot, encoding: 'utf8', env: base }).trim();
    git('init', '-q');
    const idEnv = { AGENT_TOOLING_GIT_NAME: 'Dev One', AGENT_TOOLING_GIT_EMAIL: 'dev1@example.com' };
    check(hook.applyIdentity(cloudRoot, { env: { ...base, ...idEnv } }) === 'dev1@example.com', "the environment's variables name the identity, and it is applied");
    check(git('config', '--file', gc, 'user.email') === 'dev1@example.com' && git('config', '--file', gc, '--get-all', 'agent.identity') === 'dev1@example.com', 'in its global git config, with agent.identity');
    check(hook.applyIdentity(cloudRoot, { env: { ...base, AGENT_TOOLING_GIT_EMAIL: 'noreply@anthropic.com' } }) === '' && hook.applyIdentity(cloudRoot, { env: base }) === '', 'an Anthropic address, or no variable at all, applies nothing');
    // A git config write that fails, or an identity git does not then report, is no identity set.
    const refusing = (cwd, args) => {
      if (args[0] === 'config' && args.length === 4) throw new Error('could not lock config file');
      return args.includes('user.email') ? 'noreply@anthropic.com' : '';
    };
    check(hook.applyIdentity(cloudRoot, { env: { ...base, ...idEnv }, git: refusing }) === '', 'a git config write that fails: no identity is reported as set');
    check(hook.applyIdentity(cloudRoot, { env: { ...base, ...idEnv }, git: (cwd, args) => (args.includes('user.email') && args.length < 4 ? 'noreply@anthropic.com' : '') }) === '', '...nor one git does not report afterwards');
    git('config', '--file', gc, 'user.email', 'noreply@anthropic.com');
    let out = hook.decide(start('x-1', { cwd: cloudRoot }), { env: base, root: cloudRoot });
    check(/^\[session\] This is a cloud helper session/.test(ctx(out)) && ctx(out).includes('Never touch Jira') && ctx(out).includes('never merge') && !ctx(out).includes('[features]'), `a cloud start is told it is a helper, and gets no checklist (${ctx(out).slice(0, 120)})`);
    check(/\[identity\] No developer identity could be set/.test(ctx(out)) && git('config', '--file', gc, 'user.email') === 'noreply@anthropic.com', 'no environment variable: the session is told to commit nothing, and nothing is set');
    out = hook.decide(start('x-1', { cwd: cloudRoot }), { env: { ...base, ...idEnv }, root: cloudRoot });
    check(ctx(out).includes('authored as the developer (dev1@example.com)') && git('config', '--file', gc, 'user.email') === 'dev1@example.com', "a cloud session's start sets the identity from the environment, and says so");
    // A repo-local Anthropic address git cannot replace (its config is locked): the session is told to
    // find the file that sets it, since a global write cannot outrank a local one.
    git('config', '--local', 'user.email', 'noreply@anthropic.com');
    const lock = path.join(cloudRoot, '.git', 'config.lock');
    fs.writeFileSync(lock, '');
    try {
      out = hook.decide(start('x-1', { cwd: cloudRoot }), { env: { ...base, ...idEnv }, root: cloudRoot });
    } finally {
      fs.rmSync(lock, { force: true });
    }
    check(ctx(out).includes('could not be set') && ctx(out).includes('git config --show-origin --get user.email') && ctx(out).includes('repo-local') && !ctx(out).includes('authored as the developer'), `a local identity git cannot replace: no success claimed, and the file that sets it is to be found (${ctx(out)})`);
    git('config', '--local', '--unset', 'user.email');
    const laptop = ctx(decide(start('a-9'), 'all', { env: idEnv }));
    check(!laptop.includes('[identity]') && !laptop.includes('[session]'), 'a laptop session never touches its identity, and is no helper');
  }

  // ---- A cloud clone comes on a fresh branch from production; work starts from the integration branch ----
  {
    const plainEnv = { ...process.env };
    for (const k of Object.keys(plainEnv)) if (/^(CLAUDE_CODE_REMOTE|CLAUDE_CODE_REMOTE_SESSION_ID|CLAUDE_CODE_SESSION_ID|CURSOR_\w+|GROK_\w+|AGENT_TOOLING_GIT_\w+|GIT_DIR|GIT_WORK_TREE)$/.test(k)) delete plainEnv[k];
    const gc = path.join(tmp, 'plain.gitconfig');
    write(gc, '');
    const env = { ...plainEnv, GIT_CONFIG_GLOBAL: gc, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env }).trim();
    const as = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
    const origin = path.join(tmp, 'app-origin.git');
    const seed = path.join(tmp, 'app-seed');
    git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
    git(tmp, 'clone', '-q', origin, seed);
    write(path.join(seed, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'App', branches: { production: 'main', integration: 'Dev' } });
    git(seed, ...as, 'add', '-A');
    git(seed, ...as, 'commit', '-q', '-m', 'root');
    git(seed, 'push', '-q', 'origin', 'main');
    git(seed, 'checkout', '-q', '-b', 'Dev');
    git(seed, ...as, 'commit', '-q', '--allow-empty', '-m', 'dev work');
    git(seed, 'push', '-q', 'origin', 'Dev');
    const fresh = (name) => {
      const dir = path.join(tmp, name);
      git(tmp, 'clone', '-q', '-b', 'main', origin, dir);
      git(dir, 'checkout', '-q', '-b', 'claude/nice-name');
      return dir;
    };
    let dir = fresh('cloud-clean');
    let said = hook.checkoutIntegration(dir, env);
    check(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'Dev' && git(dir, 'rev-parse', 'HEAD') === git(dir, 'rev-parse', 'origin/Dev') && /now on Dev at origin's tip/.test(said), `a clean, fresh clone moves to the integration branch (${said})`);
    check(git(dir, 'rev-parse', 'claude/nice-name') === git(dir, 'rev-parse', 'origin/main'), "...and the session's own branch is left as it was");
    check(hook.checkoutIntegration(dir, env) === '', 'already on it: nothing to say');
    dir = fresh('cloud-own-commit');
    git(dir, ...as, 'commit', '-q', '--allow-empty', '-m', 'session work');
    said = hook.checkoutIntegration(dir, env);
    check(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'claude/nice-name' && /stays on claude\/nice-name/.test(said), `a branch with a commit of its own stays (${said})`);
    dir = fresh('cloud-dirty');
    write(path.join(dir, 'notes.txt'), 'unsaved');
    said = hook.checkoutIntegration(dir, env);
    check(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD') === 'claude/nice-name' && /stays on/.test(said), 'a checkout with changes stays');
    dir = fresh('cloud-single-flow');
    write(path.join(dir, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'App', branches: { production: 'main' } });
    check(hook.checkoutIntegration(dir, env) === '', 'no integration branch: nothing moves');
    const cloudStart = (name, source) => hook.decide({ session_id: 'c-1', transcript_path: path.join(tmp, 'c-1.jsonl'), cwd: path.join(tmp, name), hook_event_name: 'SessionStart', source }, { env: { ...env, CLAUDE_CODE_REMOTE: 'true', CLAUDE_PROJECT_DIR: path.join(tmp, name), GIT_CONFIG_GLOBAL: path.join(tmp, `${name}.gitconfig`), AGENT_TOOLING_GIT_EMAIL: 'dev1@example.com' }, root: path.join(tmp, name) });
    fresh('cloud-start');
    check(git(path.join(tmp, 'cloud-start'), 'rev-parse', '--abbrev-ref', 'HEAD') === 'claude/nice-name' && /\[branch\]/.test(ctx(cloudStart('cloud-start', 'startup'))) && git(path.join(tmp, 'cloud-start'), 'rev-parse', '--abbrev-ref', 'HEAD') === 'Dev', 'a cloud session start moves its fresh clone, and says so');
    for (const source of ['clear', 'fork']) {
      fresh(`cloud-${source}`);
      cloudStart(`cloud-${source}`, source);
      check(git(path.join(tmp, `cloud-${source}`), 'rev-parse', '--abbrev-ref', 'HEAD') === 'claude/nice-name', `a cloud ${source} never moves the checkout`);
    }
    const laptop = fresh('laptop-start');
    hook.decide({ session_id: 'l-1', transcript_path: path.join(tmp, 'l-1.jsonl'), cwd: laptop, hook_event_name: 'SessionStart', source: 'startup' }, { env: { ...env, CLAUDE_PROJECT_DIR: laptop }, root: laptop });
    check(git(laptop, 'rev-parse', '--abbrev-ref', 'HEAD') === 'claude/nice-name', "a laptop session's checkout is never moved");
  }

  // ---- The entrypoint, from a copy installed in the repo ------------------------------------------------
  const repo2 = path.join(tmp, 'repo2');
  const hooks = path.join(repo2, '.claude', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  for (const f of ['session-role.js', 'context-autopilot.js']) fs.copyFileSync(path.join(__dirname, f), path.join(hooks, f));
  fs.cpSync(path.join(__dirname, 'lib'), path.join(hooks, 'lib'), { recursive: true });
  const run = (input, value) => spawnSync(process.execPath, [path.join(hooks, 'session-role.js')], { input, encoding: 'utf8', env: { ...process.env, CURSOR_VERSION: '', CURSOR_PROJECT_DIR: '', GROK_HOOK_EVENT: '', CLAUDE_CODE_REMOTE: '', CLAUDE_PROJECT_DIR: repo2, ...ticked(value) }, timeout: 30000 });
  let r = run(JSON.stringify({ ...start('j-10'), cwd: repo2 }), null);
  check(r.status === 0 && /^\[features\] This person has not picked/.test(ctx(JSON.parse(r.stdout || '{}'))), `entrypoint: the checklist is printed as SessionStart context (${r.stdout}${r.stderr})`);
  r = run(JSON.stringify({ ...start('j-10'), cwd: repo2 }), 'tasks');
  check(r.status === 0 && ctx(JSON.parse(r.stdout || '{}')).includes('.agent-tooling/state/tasks/j-10.json'), `entrypoint: with tasks, the task file (${r.stdout})`);
  for (const [label, input] of [['not JSON', '{ nope'], ['empty', ''], ['an array', '[]']]) {
    r = run(input, 'all');
    check(r.status === 0 && r.stdout === '', `entrypoint: ${label} input prints nothing and exits 0`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`session-role: ${pass}/${total} cases passed`);
