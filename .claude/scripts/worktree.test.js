#!/usr/bin/env node
// Tests for worktree.js in throwaway repositories with local bare origins: a run's lifecycle in both
// branch styles and across two repos, the .worktreeinclude copy, and the refusals that exist because
// of real losses (ignored data that would vanish with the worktree; deleting a branch whose work is not
// merged; commits on a detached HEAD) or because the run manifest is a file any agent can edit (it must
// never aim a deletion). Also: lib/merged.js's superseded check against real merges, the machine-wide
// suite lock, a lead's claim, the sweep (other agents' worktrees too), leveling a long-lived branch,
// and the working style's combined branch, made from the base and swept after its merge.
// Vendored by Marshal's sync.js; run directly or through .claude/hooks/run-tests.js.
//
// worktree.js runs through a small harness that stands in for GitHub (its `io.gh`) and keeps the
// suite lock inside this run's temp dir, so nothing here reaches GitHub or another suite's lock.
// The parts below share nothing, so they run at once, each in its own process, and the first one to
// fail stops the rest: a deliberately broken check (test/mutation.test.js) fails in the time its own
// part takes to reach it, not the whole suite's.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SCRIPT_DIR = __dirname;
const LIB = path.join(SCRIPT_DIR, '..', 'hooks', 'lib');
let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

// The suite's own git calls drop the caller's repository variables too (the list worktree.js clears),
// so a run from inside a git hook never touches the caller's repository.
const REPO_LOCAL_ENV = /^GIT_(?:DIR|WORK_TREE|IMPLICIT_WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|GRAFT_FILE|SHALLOW_FILE|NO_REPLACE_OBJECTS|REPLACE_REF_BASE|PREFIX|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i;
// Nor does a suite lock this suite itself runs under (AGENT_TOOLING_SUITE_OWNER) reach the suites it
// starts: they have their own lock.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !REPO_LOCAL_ENV.test(k) && !k.startsWith('WORKTREE_TEST_') && k !== 'AGENT_TOOLING_SUITE_OWNER'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

const g = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8', env: cleanEnv });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
// A commit (or any git command) as someone else.
const gAs = (who, cwd, ...args) => {
  const r = spawnSync('git', ['-c', `user.name=${who}`, '-c', `user.email=${who.toLowerCase()}@example.invalid`, ...args], { cwd, encoding: 'utf8', env: cleanEnv });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const tryIn = (cwd) => (args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: cleanEnv });
  return r.status === 0 ? r.stdout.trim() : null;
};
const posix = (p) => p.split(path.sep).join('/');
// The same place, however it is spelled (a short 8.3 temp path on Windows, slashes, case).
const same = (a, b) => {
  const norm = (p) => posix(fs.realpathSync.native(p)).toLowerCase();
  return norm(a) === norm(b);
};
const write = (dir, file, text) => fs.writeFileSync(path.join(dir, file), text);
const commitAll = (dir, msg) => {
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', msg);
  return g(dir, 'rev-parse', 'HEAD');
};
const lsRemote = (dir) => g(dir, 'ls-remote', '--heads', 'origin');
// A claim's age as worktree.js reports it: "was 95 s ago", and from two minutes on "was 2 min 26 s
// ago" (a loaded machine reaches that before the sweep's second run). It moves on between two runs.
const CLAIM_AGE = /was (?:\d+ min )?\d+ s ago/g;

// ---- The harness: worktree.js as a module, its io stood in for -----------------------------------
let tmp = null; // this part's own temp dir
let IO = null;
let GH_LOG = null;
let SUITE_LOCK = null;
let HARNESS = null;
// No PR anywhere, unless a test says otherwise.
const GH_DEFAULT = { 'api user': 't-gh', 'pr list --head': [], 'pr list --state open --base': [], 'pr list --state open --head': [], 'pr list --author @me': [], 'pr close': '' };
const setIo = (gh = {}, extra = {}) => fs.writeFileSync(IO, JSON.stringify({ gh: { ...GH_DEFAULT, ...gh }, ghLog: GH_LOG, suiteLock: SUITE_LOCK, pollMs: 100, ...extra }));
function setUp(dir) {
  tmp = dir;
  HARNESS = path.join(tmp, 'harness.js');
  IO = path.join(tmp, 'io.json');
  GH_LOG = path.join(tmp, 'gh.log');
  SUITE_LOCK = path.join(tmp, 'suite.lock');
  fs.writeFileSync(
    HARNESS,
    [
      "'use strict';",
      "const fs = require('node:fs');",
      'const wt = require(process.env.WT_SCRIPT);',
      "const cfg = JSON.parse(fs.readFileSync(process.env.WT_IO, 'utf8'));",
      '// gh: the longest matching prefix of the arguments answers; { error } throws, as a failing gh does.',
      'wt.io.gh = (args) => {',
      "  const k = args.join(' ');",
      "  if (cfg.ghLog) fs.appendFileSync(cfg.ghLog, JSON.stringify(args) + '\\n');",
      '  let best = null;',
      '  for (const p of Object.keys(cfg.gh)) if (k.startsWith(p) && (best === null || p.length > best.length)) best = p;',
      "  if (best === null) throw new Error('fake gh: no answer for ' + k);",
      '  const v = cfg.gh[best];',
      '  if (v && v.error) throw new Error(v.error);',
      "  return typeof v === 'string' ? v : JSON.stringify(v);",
      '};',
      'if (cfg.suiteLock) wt.io.suiteLock = cfg.suiteLock;',
      'if (cfg.pollMs) wt.io.pollMs = cfg.pollMs;',
      'if (cfg.claudeProjects) wt.io.claudeProjects = cfg.claudeProjects;',
      'if (cfg.heartbeatMs) wt.io.heartbeatMs = cfg.heartbeatMs;',
      'if (cfg.holdMs) wt.io.holdMs = cfg.holdMs;',
      "if (cfg.worktreeListFails) wt.io.worktreeList = () => null;",
      '// folders, by name, the file system refuses to read (EACCES), whether or not they are there.',
      'if (cfg.statEacces) {',
      "  const path = require('node:path');",
      '  const real = wt.io.stat;',
      '  wt.io.stat = (p) => {',
      "    if (cfg.statEacces.includes(path.basename(p))) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });",
      '    return real(p);',
      '  };',
      '}',
      '// a git that never forgets a worktree: every listing is the first one.',
      'if (cfg.worktreeListPinned) {',
      '  const real = wt.io.worktreeList;',
      '  let first = null;',
      '  wt.io.worktreeList = (top) => (first === null ? (first = real(top)) : first);',
      '}',
      '// run suffixes in this order, the last one repeated: a name clash on demand.',
      'if (cfg.runSuffixes) {',
      '  let n = 0;',
      '  wt.io.runSuffix = () => cfg.runSuffixes[Math.min(n++, cfg.runSuffixes.length - 1)];',
      '}',
      'wt.cli(process.argv.slice(2));',
    ].join('\n'),
  );
  setIo();
}
// The copy of worktree.js a repository has, or this one outside any.
const scriptIn = (cwd) => {
  const copy = path.join(cwd, '.claude', 'scripts', 'worktree.js');
  return fs.existsSync(copy) ? copy : path.join(SCRIPT_DIR, 'worktree.js');
};
const harnessEnv = (cwd, env = cleanEnv) => ({ ...env, WT_SCRIPT: scriptIn(cwd), WT_IO: IO });
const parse = (r) => {
  let json = null;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    json = null;
  }
  return { status: r.status, json, out: r.stdout, err: r.stderr };
};
// worktree.js in the checkout `cwd`, as the orchestrator runs it there.
const wtIn = (cwd, ...args) => parse(spawnSync(process.execPath, [HARNESS, ...args], { cwd, encoding: 'utf8', env: harnessEnv(cwd), timeout: 120000 }));
const wtWithin = (cwd, ms, ...args) => parse(spawnSync(process.execPath, [HARNESS, ...args], { cwd, encoding: 'utf8', env: harnessEnv(cwd), timeout: ms }));
// The same, started in the background (two suites at once).
const wtAsync = (cwd, ...args) =>
  new Promise((resolve) => {
    const p = spawn(process.execPath, [HARNESS, ...args], { cwd, env: harnessEnv(cwd), windowsHide: true });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (status) => resolve({ status, stdout, stderr }));
  });

// A repository with a local bare origin, the scripts where a consumer repo has them, and the session
// developer's identity (t@example.invalid) in its own config, which is what lib/merged.js reads.
function makeRepo(name, repoJson) {
  const origin = path.join(tmp, `${name}.git`);
  const work = path.join(tmp, name);
  g(tmp, 'init', '--bare', '-b', 'main', origin);
  g(tmp, 'clone', '-q', origin, work);
  g(work, 'config', 'user.email', 't@example.invalid');
  g(work, 'config', 'user.name', 't');
  g(work, 'config', 'core.autocrlf', 'false');
  // The developer's style, so a run here never depends on this machine's own global setting.
  g(work, 'config', 'agent.branchStyle', 'working');
  fs.mkdirSync(path.join(work, '.claude', 'scripts'), { recursive: true });
  fs.cpSync(LIB, path.join(work, '.claude', 'hooks', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(SCRIPT_DIR, 'worktree.js'), path.join(work, '.claude', 'scripts', 'worktree.js'));
  fs.mkdirSync(path.join(work, '.agent-tooling'));
  fs.writeFileSync(path.join(work, '.agent-tooling', 'repo.json'), JSON.stringify(repoJson));
  fs.writeFileSync(path.join(work, '.gitignore'), '.env\ndata/\nnode_modules/\n');
  fs.writeFileSync(path.join(work, '.worktreeinclude'), '# secrets a worktree needs\n.env\n');
  fs.writeFileSync(path.join(work, '.env'), `TOKEN=${name}\n`);
  g(work, 'add', '-A');
  g(work, 'commit', '-q', '-m', 'root');
  g(work, 'push', '-q', 'origin', 'main');
  return { origin, work };
}
// A task's commit, pushed on its branch; mergeIntoW merges it into the working branch checked out in
// `into`, pushed too (the orchestrator pushes W before it removes a task).
const commitIn = (dir, file, branch) => {
  fs.writeFileSync(path.join(dir, file), file);
  g(dir, 'add', file);
  g(dir, 'commit', '-q', '-m', file);
  g(dir, 'push', '-q', '-u', 'origin', branch);
};
const mergeIntoW = (branch, into) => {
  g(into, 'merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);
  g(into, 'push', '-q', 'origin', 'HEAD');
};

const PARTS = {
  // ---- lib/merged.js: superseded, against real merges ------------------------------------------------
  async superseded() {
    const merged = require(path.join(LIB, 'merged.js'));
    const sup = path.join(tmp, 'sup');
    g(tmp, 'init', '-q', '-b', 'main', sup);
    g(sup, 'config', 'core.autocrlf', 'false');
    const supGit = tryIn(sup);
    const isSuperseded = (tip, ref = 'refs/heads/main', dir = sup) => merged.superseded(tip, ref, tryIn(dir));
    write(sup, 'f.txt', 'x\ny\n');
    commitAll(sup, 'base');
    // Cherry-picked onto main, after main moved on.
    g(sup, 'checkout', '-q', '-b', 'picked');
    write(sup, 'a.txt', 'a\n');
    const picked = commitAll(sup, 'a');
    g(sup, 'checkout', '-q', 'main');
    write(sup, 'b.txt', 'b\n');
    commitAll(sup, 'b');
    g(sup, 'cherry-pick', picked);
    check(supGit(['merge-base', '--is-ancestor', picked, 'main']) === null && isSuperseded(picked), 'superseded: a cherry-picked branch is, though not an ancestor');
    // Squash-merged.
    g(sup, 'checkout', '-q', '-b', 'squashed');
    write(sup, 'c.txt', 'c\n');
    commitAll(sup, 'c');
    write(sup, 'd.txt', 'd\n');
    const squashed = commitAll(sup, 'd');
    g(sup, 'checkout', '-q', 'main');
    g(sup, 'merge', '-q', '--squash', 'squashed');
    g(sup, 'commit', '-q', '-m', 'squash');
    check(isSuperseded(squashed), 'superseded: a squash-merged branch is');
    // One real change of its own.
    g(sup, 'checkout', '-q', '-b', 'extra');
    write(sup, 'e.txt', 'e\n');
    const extra = commitAll(sup, 'e');
    g(sup, 'checkout', '-q', 'main');
    check(!isSuperseded(extra), 'superseded: a branch with a real change of its own is not');
    const pm = await merged.provablyMerged(picked, { tryGit: supGit, refs: ['refs/heads/main'], bases: [] });
    check(pm.merged && pm.via === 'refs/heads/main (superseded)', `provablyMerged takes superseded work as merged, and says so (${JSON.stringify(pm)})`);
    // A deletion that conflicts with a change (y dropped on the branch, y changed on main): only an
    // attribute could make that merge clean. `merge=union` does, and the result is main's own tree.
    g(sup, 'checkout', '-q', '-b', 'dropy');
    write(sup, 'f.txt', 'x\n');
    const dropy = commitAll(sup, 'drop y');
    g(sup, 'checkout', '-q', 'main');
    write(sup, 'f.txt', 'x\nY\n');
    commitAll(sup, 'Y');
    const unionAttrs = path.join(tmp, 'union.attributes');
    fs.writeFileSync(unionAttrs, '* merge=union\n');
    const mainTree = g(sup, 'rev-parse', 'main^{tree}');
    check((supGit(['-c', `core.attributesFile=${unionAttrs}`, 'merge-tree', '--write-tree', 'main', dropy]) || '').split('\n')[0] === mainTree, 'the trap is real: a union attribute makes a real change merge to the base tree');
    check(!isSuperseded(dropy), 'superseded: a conflicting change is not');
    g(sup, 'config', 'core.attributesFile', unionAttrs);
    check(!isSuperseded(dropy), `superseded: a configured attributes file cannot fake it (the null device, ${merged.NULL_DEVICE}, replaces it on this platform)`);
    g(sup, 'config', '--unset', 'core.attributesFile');
    write(sup, '.gitattributes', '* merge=union\n');
    check((supGit(['merge-tree', '--write-tree', 'main', dropy]) || '').split('\n')[0] === mainTree, "the trap is real: the checkout's .gitattributes applies too");
    check(!isSuperseded(dropy), "superseded: the checkout's .gitattributes cannot fake it");
    fs.rmSync(path.join(sup, '.gitattributes'));
    // info/attributes cannot be switched off from the command line, nor a merge driver once configured.
    fs.mkdirSync(path.join(sup, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(sup, '.git', 'info', 'attributes'), 'nothing.txt -diff\n');
    check(!isSuperseded(picked), 'superseded: never while info/attributes exists');
    fs.rmSync(path.join(sup, '.git', 'info', 'attributes'));
    g(sup, 'config', 'merge.keep.driver', 'true');
    check(!isSuperseded(picked), 'superseded: never while a merge driver is configured');
    g(sup, 'config', '--unset', 'merge.keep.driver');
    check(isSuperseded(picked), '...and again once neither is there');
    // A SHA-256 repository has its own empty tree.
    const sup256 = path.join(tmp, 'sup256');
    g(tmp, 'init', '-q', '--object-format=sha256', '-b', 'main', sup256);
    g(sup256, 'config', 'core.autocrlf', 'false');
    write(sup256, 'f.txt', 'x\n');
    commitAll(sup256, 'base');
    g(sup256, 'checkout', '-q', '-b', 'picked');
    write(sup256, 'a.txt', 'a\n');
    const picked256 = commitAll(sup256, 'a');
    g(sup256, 'checkout', '-q', 'main');
    write(sup256, 'b.txt', 'b\n');
    commitAll(sup256, 'b');
    g(sup256, 'cherry-pick', picked256);
    check(isSuperseded(picked256, 'refs/heads/main', sup256), 'superseded: in a SHA-256 repository too');
  },

  // ---- suite: one heavy test suite at a time -----------------------------------------------------------
  async suite() {
    const SLEEPER = path.join(tmp, 'sleeper.js');
    fs.writeFileSync(
      SLEEPER,
      [
        "const fs = require('node:fs');",
        'const [log, name, ms, code] = process.argv.slice(2);',
        "fs.appendFileSync(log, 'start ' + name + '\\n');",
        "setTimeout(() => { fs.appendFileSync(log, 'end ' + name + '\\n'); process.exit(Number(code || 0)); }, Number(ms));",
      ].join('\n'),
    );
    const SLOG = path.join(tmp, 'suite.log');
    const events = () => (fs.existsSync(SLOG) ? fs.readFileSync(SLOG, 'utf8').trim().split('\n') : []);
    const [s1, s2] = await Promise.all([wtAsync(tmp, 'suite', '--', 'node', SLEEPER, SLOG, 'one', '1500', '0'), wtAsync(tmp, 'suite', '--', 'node', SLEEPER, SLOG, 'two', '1500', '0')]);
    const order = events().map((l) => l.split(' ')[0]).join(',');
    check(s1.status === 0 && s2.status === 0 && order === 'start,end,start,end', `suite: two suites at once run one after the other (${order}; ${s1.stderr}${s2.stderr})`);
    check(/waiting for the suite lock/.test(s1.stderr + s2.stderr), `suite: the one that waits says so (${s1.stderr}${s2.stderr})`);
    check(!fs.existsSync(SUITE_LOCK), 'suite: the lock is released when the command ends');
    let r = wtIn(tmp, 'suite', '--', 'node', SLEEPER, SLOG, 'three', '10', '7');
    check(r.status === 7 && !fs.existsSync(SUITE_LOCK), `suite: exits with the command's own code, and releases the lock (${r.status})`);
    // A lock whose owner is gone (a killed suite) is taken over.
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    fs.mkdirSync(SUITE_LOCK);
    fs.writeFileSync(path.join(SUITE_LOCK, 'owner.json'), JSON.stringify({ pid: dead, at: Date.now() - 5000, cmd: 'npx jest', cwd: tmp }));
    r = wtWithin(tmp, 30000, 'suite', '--', 'node', SLEEPER, SLOG, 'four', '10', '0');
    check(r.status === 0 && r.err.includes('took over') && events().includes('end four'), `suite: a stale lock is taken over (${r.status}, ${r.err})`);
    // A live owner's lock is not.
    fs.mkdirSync(SUITE_LOCK);
    fs.writeFileSync(path.join(SUITE_LOCK, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now(), cmd: 'npx jest', cwd: tmp }));
    r = wtWithin(tmp, 5000, 'suite', '--', 'node', SLEEPER, SLOG, 'five', '10', '0');
    check(r.status !== 0 && !events().includes('start five') && fs.existsSync(path.join(SUITE_LOCK, 'owner.json')), `suite: a live suite's lock is never taken (${r.status}, ${r.err})`);
    check(r.err.includes(`pid ${process.pid} has held it`) && r.err.includes('npx jest'), `suite: the waiter names the holder and how long it has held the lock (${r.err})`);
    // ...unless --max-wait runs out first: exit 75 (lock busy), in time for a 10-minute shell call, and
    // the holder's lock stays as it was.
    r = wtWithin(tmp, 8000, 'suite', '--max-wait', '1', '--', 'node', SLEEPER, SLOG, 'busy', '10', '0');
    check(r.status === 75 && r.err.includes('lock busy') && !events().includes('start busy') && readJson(path.join(SUITE_LOCK, 'owner.json')).pid === process.pid, `suite: --max-wait gives up with exit 75, leaving the holder's lock alone (${r.status}, ${r.err})`);
    check(wtIn(tmp, 'suite', '--max-wait', 'soon', '--', 'node', SLEEPER).status === 2, 'suite: --max-wait takes whole seconds');
    // A lock whose pid answers but whose holder went quiet for three heartbeats (Windows gave a killed
    // suite's pid to another process) is taken over.
    const quiet = new Date(Date.now() - 5 * 60000);
    fs.utimesSync(path.join(SUITE_LOCK, 'owner.json'), quiet, quiet);
    r = wtWithin(tmp, 10000, 'suite', '--', 'node', SLEEPER, SLOG, 'quiet', '10', '0');
    check(r.status === 0 && r.err.includes('took over') && r.err.includes('quiet') && events().includes('end quiet'), `suite: a quiet holder's lock is taken over though its pid answers (${r.status}, ${r.err})`);
    fs.rmSync(SUITE_LOCK, { recursive: true, force: true });
    // The holder keeps owner.json fresh, so a waiter never takes a live lock as quiet (the case above
    // takes a quiet one). Proven without a race against the clock: the holder's owner.json, set five
    // minutes back, is touched again by its 200 ms heartbeat; 30 s allows for any load (a race of two
    // suites against a 600 ms quiet limit once flaked under load).
    const GO = path.join(tmp, 'go');
    const UNTIL = path.join(tmp, 'until.js');
    fs.writeFileSync(UNTIL, "const fs = require('node:fs'); setInterval(() => fs.existsSync(process.argv[2]) && process.exit(0), 50);");
    setIo({}, { heartbeatMs: 200 });
    const holder = wtAsync(tmp, 'suite', '--', 'node', UNTIL, GO);
    const OWNER = path.join(SUITE_LOCK, 'owner.json');
    const within = async (ms, cond) => {
      for (const end = Date.now() + ms; Date.now() < end; await new Promise((res) => setTimeout(res, 50))) if (cond()) return true;
      return false;
    };
    const held = await within(30000, () => fs.existsSync(OWNER));
    const away = new Date(Date.now() - 5 * 60000);
    if (held) fs.utimesSync(OWNER, away, away);
    const fresh = () => {
      try {
        return Date.now() - fs.statSync(OWNER).mtimeMs < 60000;
      } catch {
        return false; // the lock is gone: no heartbeat to see
      }
    };
    const beat = held && (await within(30000, fresh));
    fs.writeFileSync(GO, '');
    const h = await holder;
    setIo();
    check(held && beat && h.status === 0, `suite: the holder's heartbeat touches owner.json again while it holds the lock (held ${held}, beat ${beat}; ${h.stderr})`);
    // A suite inside a suite (a plan check already wrapped, wrapped again by its verifier) runs under
    // its parent's lock instead of waiting for it.
    r = wtWithin(tmp, 60000, 'suite', '--', process.execPath, HARNESS, 'suite', '--max-wait', '5', '--', 'node', SLEEPER, SLOG, 'nested', '10', '0');
    check(r.status === 0 && events().includes('end nested') && !fs.existsSync(SUITE_LOCK), `suite: a nested suite runs under its parent's lock, which is released once (${r.status}, ${r.err})`);
    check(wtIn(tmp, 'suite').status === 2, 'suite: a command is required');
  },

  // ---- A run's lifecycle in the working style -----------------------------------------------------------
  async working() {
    const { origin, work } = makeRepo('work', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(work, 'checkout', '-q', '-b', 'dev-branch');
    g(work, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wtWithEnv = (env, ...args) => parse(spawnSync(process.execPath, [HARNESS, ...args], { cwd: work, encoding: 'utf8', env: harnessEnv(work, env) }));
    const wt = (...args) => wtIn(work, ...args);
    const intoW = (branch) => mergeIntoW(branch, work);

    let r = wt('new-run', 'demo');
    check(r.status === 0 && /^demo-[0-9a-f]{4}$/.test(r.json.run) && r.json.destination === `wt/${r.json.run}/pr` && r.json.style === 'working', `new-run names the run, its style and destination, the run's combined branch (${JSON.stringify(r)})`);
    const run = r.json.run;

    // The run worktrees live in agent-worktrees/, which the clone's own info/exclude keeps out of git.
    const exclude = path.join(work, '.git', 'info', 'exclude');
    fs.appendFileSync(exclude, 'no-newline-at-the-end');
    r = wt('add', run, 'api');
    check(r.status === 0 && r.json.branch === `wt/${run}/api` && same(r.json.path, path.join(work, 'agent-worktrees', `${run}-api`)) && r.json.into === `wt/${run}/pr`, `add creates the worktree under agent-worktrees/, on its temp branch (${JSON.stringify(r)})`);
    const excluded = () => fs.readFileSync(exclude, 'utf8').split(/\r?\n/).filter((l) => l === '/agent-worktrees/').length;
    check(excluded() === 1 && fs.readFileSync(exclude, 'utf8').includes('no-newline-at-the-end\n/agent-worktrees/\n'), 'add lists agent-worktrees/ in info/exclude, on a line of its own');
    check(!g(work, 'status', '--porcelain').includes('agent-worktrees'), '...so git status never shows it');
    const dir = path.join(work, 'agent-worktrees', `${run}-api`);
    check(fs.readFileSync(path.join(dir, '.env'), 'utf8') === 'TOKEN=work\n', '.worktreeinclude files are copied in');
    check(g(work, 'worktree', 'list', '--porcelain').includes(`locked agent-run ${run} task api`), 'the worktree is locked, with the reason remove looks for');
    check(wt('add', run, 'api').status !== 0, 'a task cannot get a second worktree');
    check(wt('add', run, 'Bad_Name').status !== 0, 'task names are validated');

    // A lead's fresh claim (lib/claim.js): another agent may still be writing there.
    const claim = require(path.join(LIB, 'claim.js'));
    const apiGitDir = g(dir, 'rev-parse', '--absolute-git-dir');
    claim.writeClaim(apiGitDir, 'agent-7f3a');
    r = wt('remove', run, 'api');
    check(r.status !== 0 && r.err.includes('claimed by agent-7f3a') && r.err.includes(`release ${run} api`) && fs.existsSync(dir), `remove refuses while a lead's claim is fresh (${r.err.slice(0, 200)})`);
    claim.writeClaim(apiGitDir, 'agent-7f3a', Date.now() - claim.CLAIM_FRESH_MS - 1000);
    r = wt('release', run, 'api');
    check(r.status === 0 && r.json.released && r.json.heldBy === 'agent-7f3a' && !r.json.wasFresh && !fs.existsSync(path.join(apiGitDir, claim.FILE)), `release drops the claim and says who held it (${JSON.stringify(r).slice(0, 300)})`);
    check(wt('release', run, 'api').json.released === false, '...and says so when there is none');
    // release --worktree, for a worktree outside a run: a live owner keeps its claim unless the main
    // agent says it stopped it; a finished one (the last message in the transcript the claim records
    // ended its turn) lets go at once; a main checkout holds no claim.
    claim.writeClaim(apiGitDir, 'agent-7f3a');
    r = wt('release', '--worktree', dir);
    check(r.status !== 0 && r.err.includes('agent-7f3a still looks live') && r.err.includes('--stopped') && fs.existsSync(path.join(apiGitDir, claim.FILE)), `release --worktree refuses while the owner looks live (${r.err.slice(0, 200)})`);
    r = wt('release', '--worktree', dir, '--stopped');
    check(r.status === 0 && r.json.released && r.json.heldBy === 'agent-7f3a' && r.json.wasFresh && !fs.existsSync(path.join(apiGitDir, claim.FILE)), `release --worktree --stopped drops a live owner's claim (${JSON.stringify(r).slice(0, 300)})`);
    const session = path.join(tmp, 'projects', 'session-x');
    fs.mkdirSync(path.join(session, 'subagents'), { recursive: true });
    const handback = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_9', name: 'SubagentHandback', input: {} }] } };
    const ended = { type: 'user', toolEndsTurn: true, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'ok' }] } };
    fs.writeFileSync(path.join(session, 'subagents', 'agent-agent-7f3a.jsonl'), `${JSON.stringify(handback)}\n${JSON.stringify(ended)}\n`);
    claim.writeClaim(apiGitDir, 'agent-7f3a', Date.now(), `${session}.jsonl`);
    r = wt('release', '--worktree', dir);
    check(r.status === 0 && r.json.released && r.json.wasFresh === false && !fs.existsSync(path.join(apiGitDir, claim.FILE)), `release --worktree drops a finished owner's claim without --stopped (${JSON.stringify(r).slice(0, 300)})`);
    check(wt('release', '--worktree', dir).json.released === false, '...and says so when there is none');
    r = wt('release', '--worktree', work);
    check(r.status !== 0 && r.err.includes('main checkout'), `release --worktree refuses a main checkout (${r.err.slice(0, 200)})`);

    // HEAD: never anything but the task's branch, unless a surviving branch holds the detached commit.
    g(dir, 'checkout', '-q', '-b', 'fix/elsewhere');
    r = wt('remove', run, 'api');
    check(r.status !== 0 && r.err.includes('fix/elsewhere checked out'), `remove refuses a worktree on another branch (${r.err.slice(0, 200)})`);
    g(dir, 'checkout', '-q', '--detach');
    g(dir, 'commit', '-q', '--allow-empty', '-m', 'made on a detached HEAD');
    r = wt('remove', run, 'api');
    check(r.status !== 0 && r.err.includes('detached HEAD') && fs.existsSync(dir), `remove refuses a detached HEAD no surviving branch holds (${r.err.slice(0, 200)})`);
    g(dir, 'checkout', '-q', `wt/${run}/api`);

    // Hand-built ignored data in the worktree: removal must refuse until it is in the main checkout.
    fs.mkdirSync(path.join(dir, 'data'));
    fs.writeFileSync(path.join(dir, 'data', 'expected-v31.json'), '{"built":"by hand"}');
    r = wt('remove', run, 'api');
    check(r.status !== 0 && r.err.includes('expected-v31.json'), `remove refuses while ignored data would be lost (${r.err.slice(0, 200)})`);
    check(fs.existsSync(dir), '...and the worktree is still there');

    // Uncommitted work also refuses.
    fs.writeFileSync(path.join(dir, 'feature.txt'), 'wip');
    r = wt('remove', run, 'api');
    check(r.status !== 0 && r.err.includes('uncommitted'), 'remove refuses with uncommitted changes');
    g(dir, 'add', 'feature.txt');
    g(dir, 'commit', '-q', '-m', 'feature');
    g(dir, 'push', '-q', '-u', 'origin', `wt/${run}/api`);

    // The owner copies the data back by path; the branch is not merged yet, so it is kept.
    fs.mkdirSync(path.join(work, 'data'));
    fs.copyFileSync(path.join(dir, 'data', 'expected-v31.json'), path.join(work, 'data', 'expected-v31.json'));

    // A broken repo.json: which files are rebuildable and which branches last is unknown, so remove
    // refuses rather than judging on the defaults (a CodeRabbit review).
    const repoJson = path.join(work, '.agent-tooling', 'repo.json');
    const goodConfig = fs.readFileSync(repoJson, 'utf8');
    fs.writeFileSync(repoJson, '{ not json');
    r = wt('remove', run, 'api');
    check(r.status !== 0 && r.err.includes('could not be used') && fs.existsSync(dir), `remove refuses on a broken repo.json (${r.err.slice(0, 200)})`);
    fs.writeFileSync(repoJson, goodConfig);

    // The content comparison behind "already in the main checkout": streamed, stopping at the first
    // difference, within a byte budget (a CodeRabbit review: it read whole files into memory).
    const files = require(path.join(LIB, 'worktree-files.js'));
    const big = Buffer.alloc(3 * 1024 * 1024 + 5, 7);
    const fa = path.join(tmp, 'same-a.bin');
    const fb = path.join(tmp, 'same-b.bin');
    fs.writeFileSync(fa, big);
    fs.writeFileSync(fb, big);
    check(files.sameFile(fa, fb), 'sameFile: identical multi-chunk files are the same');
    big[big.length - 1] = 8;
    fs.writeFileSync(fb, big);
    check(!files.sameFile(fa, fb), 'sameFile: a difference in the last chunk is found');
    fs.writeFileSync(fb, big.subarray(0, big.length - 1));
    check(!files.sameFile(fa, fb), 'sameFile: a different size is not the same');
    const savedBudget = files.COMPARE.budget;
    files.COMPARE.budget = 1024;
    fs.writeFileSync(fb, fs.readFileSync(fa));
    check(!files.sameFile(fa, fb), 'sameFile: a file beyond the comparison budget is treated as at risk');
    files.COMPARE.budget = savedBudget;

    // The context autopilot's handoff notes are one session's scratch: never a reason to keep a worktree.
    check(files.isRebuildable('.agent-tooling/handoff/sess-1.md') && files.isRebuildable('.agent-tooling/handoff/sess-1.state.json'), 'isRebuildable: the autopilot handoff notes are disposable');
    check(files.isRebuildable('.agent-tooling\\handoff\\sess-1.md'), 'isRebuildable: with Windows separators too');
    check(!files.isRebuildable('pkg/.agent-tooling/handoff/sess-1.md') && !files.isRebuildable('handoff/sess-1.md'), 'isRebuildable: only at the worktree root, by the full prefix');

    // npm workspaces link packages into node_modules. On Windows `git worktree remove` exits 0 but leaves
    // those links, and the folders holding them, behind; a link out of the worktree loses only the link.
    const outside = path.join(tmp, 'link-target');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'kept');
    fs.mkdirSync(path.join(dir, 'node_modules', '@d'), { recursive: true });
    fs.symlinkSync(path.join(dir, 'data'), path.join(dir, 'node_modules', '@d', 'inside'), 'junction');
    fs.symlinkSync(outside, path.join(dir, 'node_modules', '@d', 'outside'), 'junction');

    r = wt('remove', run, 'api');
    check(r.status === 0 && !fs.existsSync(dir), `remove succeeds once the data is safe (${JSON.stringify(r)})`);
    check(fs.existsSync(path.join(outside, 'keep.txt')) && !r.json.leftover, `...with no workspace links left behind, and nothing deleted through them (${JSON.stringify(r.json.leftover)})`);
    check(r.json.localBranch.startsWith('kept') && r.json.remoteBranch.startsWith('kept'), 'an unmerged temp branch is kept, locally and on origin');

    // Second task: merged into W (pushed), so its branch goes, locally and on origin.
    r = wt('add', run, 'ui');
    const dir2 = path.join(work, 'agent-worktrees', `${run}-ui`);
    check(excluded() === 1, 'a second add does not repeat the info/exclude line');
    commitIn(dir2, 'ui.txt', `wt/${run}/ui`);
    intoW(`wt/${run}/ui`);
    // Merged, but a lead still claims it: cleanup waits, naming the claim; release lets it go.
    claim.writeClaim(g(dir2, 'rev-parse', '--absolute-git-dir'), 'agent-busy');
    r = wt('cleanup', run);
    const waitingUi = r.json && r.json.waiting.find((w) => w.task === 'ui');
    check(r.status === 0 && waitingUi && waitingUi.why.includes('claimed by agent-busy') && fs.existsSync(dir2), `cleanup leaves a claimed worktree waiting, with the reason (${JSON.stringify(r).slice(0, 300)})`);
    check(wt('release', run, 'ui').json.heldBy === 'agent-busy', 'release names the lead that held it');
    // Detached at a commit the working branch holds: nothing to lose, so the removal goes ahead.
    g(dir2, 'checkout', '-q', '--detach');
    r = wt('remove', run, 'ui');
    check(r.status === 0 && r.json.localBranch === 'deleted' && r.json.remoteBranch === 'deleted', `a merged temp branch is deleted locally and on origin, from a detached HEAD W holds (${JSON.stringify(r)})`);
    check(!lsRemote(work).includes(`wt/${run}/ui`), '...and is really gone from origin');

    // Merged, and removed by a caller whose environment points elsewhere: GIT_DIR (a git hook sets one)
    // at a decoy repository, and config injected through GIT_CONFIG_COUNT at a decoy push URL. Both
    // decoys hold a branch of the same name. The removal still acts on this repository and this origin
    // only (an adoption PR's review, 2026-10-13).
    r = wt('add', run, 'env');
    const dir4 = path.join(work, 'agent-worktrees', `${run}-env`);
    commitIn(dir4, 'env.txt', `wt/${run}/env`);
    intoW(`wt/${run}/env`);
    const decoyOrigin = path.join(tmp, 'decoy.git');
    const decoy = path.join(tmp, 'decoy');
    g(tmp, 'init', '--bare', '-b', 'main', decoyOrigin);
    g(tmp, 'clone', '-q', decoyOrigin, decoy);
    g(decoy, 'commit', '-q', '--allow-empty', '-m', 'decoy');
    g(decoy, 'branch', `wt/${run}/env`);
    g(decoy, 'push', '-q', 'origin', 'main', `wt/${run}/env`);
    r = wtWithEnv({ ...cleanEnv, GIT_DIR: path.join(decoy, '.git'), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.origin.pushurl', GIT_CONFIG_VALUE_0: decoyOrigin }, 'remove', run, 'env');
    check(
      r.status === 0 && !fs.existsSync(dir4) && r.json.localBranch === 'deleted' && r.json.remoteBranch === 'deleted',
      `remove with GIT_DIR and injected config pointing elsewhere still removes this run's worktree and branch (${JSON.stringify(r).slice(0, 300)})`,
    );
    check(!lsRemote(work).includes(`wt/${run}/env`), "...the branch is gone from this repository's origin");
    check(g(decoy, 'branch', '--list', `wt/${run}/env`) !== '' && g(tmp, 'ls-remote', '--heads', decoyOrigin).includes(`wt/${run}/env`), "...and the decoys' branches are untouched");

    // Merged, but origin's deletion is refused (a hook on origin): the worktree is gone by then, so the
    // removal is still recorded and the branch is reported as kept (an adoption PR's review, 2026-10-09).
    r = wt('add', run, 'docs');
    const dir3 = path.join(work, 'agent-worktrees', `${run}-docs`);
    commitIn(dir3, 'docs.txt', `wt/${run}/docs`);
    intoW(`wt/${run}/docs`);
    const hook = path.join(origin, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, '#!/bin/sh\necho "deletions refused here" >&2\nexit 1\n');
    fs.chmodSync(hook, 0o755);
    r = wt('remove', run, 'docs');
    fs.rmSync(hook);
    check(
      r.status === 0 && !fs.existsSync(dir3) && r.json.localBranch === 'deleted' && r.json.remoteBranch.startsWith('kept: deleting it on origin failed'),
      `a branch deletion that fails after the removal keeps the branch and says so (${JSON.stringify(r).slice(0, 300)})`,
    );
    check(wt('list', run).json[0].tasks.docs.status === 'removed', '...and the removal is still recorded');

    // Merged, but an open PR is based on it (a stacked child): deleting it on origin would close that PR.
    r = wt('add', run, 'parent');
    const dirB = path.join(work, 'agent-worktrees', `${run}-parent`);
    commitIn(dirB, 'parent.txt', `wt/${run}/parent`);
    intoW(`wt/${run}/parent`);
    setIo({ [`pr list --state open --base wt/${run}/parent`]: [{ number: 12 }] });
    r = wt('remove', run, 'parent');
    setIo();
    check(r.status === 0 && r.json.localBranch === 'deleted' && r.json.remoteBranch.includes('base of open PR #12') && lsRemote(work).includes(`wt/${run}/parent`), `the base of an open PR is kept on origin (${JSON.stringify(r).slice(0, 300)})`);

    // Merged locally only (W not pushed yet): the local branch goes, origin's copy waits for W on origin.
    r = wt('add', run, 'local');
    const dirL = path.join(work, 'agent-worktrees', `${run}-local`);
    commitIn(dirL, 'local.txt', `wt/${run}/local`);
    g(work, 'merge', '-q', '--no-ff', '-m', 'merge local', `wt/${run}/local`);
    r = wt('remove', run, 'local');
    check(r.status === 0 && r.json.localBranch === 'deleted' && r.json.remoteBranch.startsWith('kept') && r.json.remoteBranch.includes('not merged'), `merged only into the local W: local deleted, origin's kept (${JSON.stringify(r)})`);
    g(work, 'push', '-q', 'origin', 'dev-branch');

    // Origin moved after the merge (a commit pushed from the PR page): its live tip is not merged, so
    // origin's branch is kept even though the local one was merged. (An empty commit would change
    // nothing, so it would be superseded: this one carries a change.)
    r = wt('add', run, 'moved');
    const dirM = path.join(work, 'agent-worktrees', `${run}-moved`);
    commitIn(dirM, 'moved.txt', `wt/${run}/moved`);
    intoW(`wt/${run}/moved`);
    const other = path.join(tmp, 'other-clone');
    g(tmp, 'clone', '-q', origin, other);
    g(other, 'checkout', '-q', `wt/${run}/moved`);
    write(other, 'elsewhere.txt', 'pushed from elsewhere\n');
    commitAll(other, 'pushed from elsewhere');
    g(other, 'push', '-q', 'origin', `wt/${run}/moved`);
    r = wt('remove', run, 'moved');
    check(r.status === 0 && r.json.localBranch === 'deleted' && r.json.remoteBranch.includes('not merged') && lsRemote(work).includes(`wt/${run}/moved`), `origin's newer, unmerged tip is never deleted (${JSON.stringify(r)})`);

    // Origin unreachable: nothing is deleted there, and the reason says why.
    r = wt('add', run, 'offline');
    const dirO = path.join(work, 'agent-worktrees', `${run}-offline`);
    commitIn(dirO, 'offline.txt', `wt/${run}/offline`);
    intoW(`wt/${run}/offline`);
    g(work, 'remote', 'set-url', 'origin', path.join(tmp, 'no-such-origin.git'));
    r = wt('remove', run, 'offline');
    g(work, 'remote', 'set-url', 'origin', origin);
    check(r.status === 0 && r.json.localBranch === 'deleted' && r.json.remoteBranch.startsWith('kept: could not read'), `origin unreachable: its branch is kept, and said so (${JSON.stringify(r).slice(0, 300)})`);
  },

  // ---- Whose branch it is: origin keeps a merged branch any commit of which is a teammate's ---------
  async authorship() {
    const { work } = makeRepo('auth', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(work, 'checkout', '-q', '-b', 'dev-branch');
    g(work, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wt = (...args) => wtIn(work, ...args);
    const intoW = (branch) => mergeIntoW(branch, work);
    const run = wt('new-run', 'auth').json.run;
    let r;
    // A teammate's commit as origin's merged tip: theirs to delete, not this script's.
    r = wt('add', run, 'theirs');
    const dirT = path.join(work, 'agent-worktrees', `${run}-theirs`);
    fs.writeFileSync(path.join(dirT, 'theirs.txt'), 'theirs');
    g(dirT, 'add', 'theirs.txt');
    gAs('Mate', dirT, 'commit', '-q', '-m', 'theirs');
    g(dirT, 'push', '-q', '-u', 'origin', `wt/${run}/theirs`);
    intoW(`wt/${run}/theirs`);
    r = wt('remove', run, 'theirs');
    check(r.status === 0 && r.json.remoteBranch.startsWith('kept') && r.json.remoteBranch.includes('not you'), `a branch whose tip is a teammate's is kept on origin (${JSON.stringify(r)})`);
    // Yours at the tip, a teammate's below it (a fix pushed onto their branch): still theirs on origin
    // (2026-10-26: the sweep deleted a colleague's branch whose last commit was the developer's).
    r = wt('add', run, 'mixed');
    const dirX = path.join(work, 'agent-worktrees', `${run}-mixed`);
    fs.writeFileSync(path.join(dirX, 'mate.txt'), 'mate');
    g(dirX, 'add', 'mate.txt');
    gAs('Mate', dirX, 'commit', '-q', '-m', 'their work');
    commitIn(dirX, 'mine.txt', `wt/${run}/mixed`);
    intoW(`wt/${run}/mixed`);
    r = wt('remove', run, 'mixed');
    check(r.status === 0 && r.json.remoteBranch.startsWith('kept') && r.json.remoteBranch.includes('Mate') && lsRemote(work).includes(`wt/${run}/mixed`), `a merged branch whose tip is yours over a teammate's commit is kept on origin (${JSON.stringify(r)})`);
    // The base's own commits, merged into a branch (the pre-PR sync), are the base's: yours is deleted.
    gAs('Mate', work, 'commit', '-q', '--allow-empty', '-m', 'a teammate on the base');
    g(work, 'push', '-q', 'origin', 'dev-branch');
    r = wt('add', run, 'synced');
    const dirY = path.join(work, 'agent-worktrees', `${run}-synced`);
    write(dirY, 'synced.txt', 'synced');
    commitAll(dirY, 'synced');
    g(dirY, 'merge', '-q', '--no-edit', 'origin/dev-branch');
    g(dirY, 'push', '-q', '-u', 'origin', `wt/${run}/synced`);
    intoW(`wt/${run}/synced`);
    r = wt('remove', run, 'synced');
    check(r.status === 0 && r.json.remoteBranch === 'deleted', `...while yours that merged the base's commits in is deleted there (${JSON.stringify(r)})`);

  },

  // ---- The manifest, new runs, the per-task style, across repos ------------------------------------
  async styles() {
    const { work } = makeRepo('work', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(work, 'checkout', '-q', '-b', 'dev-branch');
    g(work, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wt = (...args) => wtIn(work, ...args);
    const wtWithEnv = (env, ...args) => parse(spawnSync(process.execPath, [HARNESS, ...args], { cwd: work, encoding: 'utf8', env: harnessEnv(work, env) }));
    let r = wt('new-run', 'demo');
    const run = r.json.run;

    // ---- The manifest is a file any agent can edit: it never aims a deletion -----------------------
    const manifest = path.join(work, '.git', 'agent-runs', `${run}.json`);
    const edit = (fn) => {
      const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      fn(m);
      fs.writeFileSync(manifest, JSON.stringify(m));
    };
    // Someone's long-lived branch, merged and checked out nowhere: only its missing temp prefix keeps it.
    g(work, 'branch', 'someones-branch');
    g(work, 'push', '-q', 'origin', 'someones-branch');
    r = wt('add', run, 'forged');
    const dirF = path.join(work, 'agent-worktrees', `${run}-forged`);
    edit((m) => {
      m.tasks.forged.branch = 'someones-branch';
    });
    g(dirF, 'checkout', '-q', '--detach');
    r = wt('remove', run, 'forged');
    check(r.status === 0 && r.json.localBranch.startsWith('kept') && g(work, 'branch', '--list', 'someones-branch') !== '' && lsRemote(work).includes('someones-branch'), `a manifest naming a long-lived branch deletes nothing (${JSON.stringify(r)})`);
    check(!fs.existsSync(dirF), "...while the run's own worktree is still removed");
    // A manifest pointing remove at some other worktree, one this script did not make.
    const stray = path.join(tmp, 'stray-worktree');
    g(work, 'worktree', 'add', '-q', '-b', 'wt/stray', stray);
    r = wt('add', run, 'aimed');
    edit((m) => {
      m.tasks.aimed.path = posix(path.relative(work, stray));
    });
    r = wt('remove', run, 'aimed');
    check(r.status !== 0 && r.err.includes('not under') && fs.existsSync(stray), `a manifest aimed at a worktree outside agent-worktrees removes nothing (${r.err.slice(0, 160)})`);
    edit((m) => {
      m.tasks.aimed.path = `agent-worktrees/${run}-api`;
    });
    fs.mkdirSync(path.join(work, 'agent-worktrees', `${run}-api`), { recursive: true });
    r = wt('remove', run, 'aimed');
    check(r.status !== 0 && r.err.includes('not the locked worktree'), `...and one this script did not lock for that task removes nothing either (${r.err.slice(0, 160)})`);
    // Locked for a task whose name merely starts with this one's: still not this task's worktree.
    const longer = path.join(work, 'agent-worktrees', `${run}-aimedx`);
    g(work, 'worktree', 'add', '-q', '-b', `wt/${run}/aimedx`, longer);
    g(work, 'worktree', 'lock', '--reason', `agent-run ${run} task aimedx`, longer);
    edit((m) => {
      m.tasks.aimed.path = `agent-worktrees/${run}-aimedx`;
    });
    r = wt('remove', run, 'aimed');
    check(r.status !== 0 && r.err.includes('not the locked worktree') && fs.existsSync(longer), `...nor one locked for a longer task name (${r.err.slice(0, 160)})`);
    g(work, 'worktree', 'unlock', longer);
    g(work, 'worktree', 'remove', '--force', longer);
    g(work, 'branch', '-q', '-D', `wt/${run}/aimedx`);
    edit((m) => {
      m.tasks.aimed.path = `agent-worktrees/${run}-api`;
    });

    // ---- New runs: the working style merges into its combined branch, never a lasting one ----------
    g(work, 'checkout', '-q', 'main');
    r = wt('new-run', 'onmain');
    check(r.status === 0 && r.json.destination === `wt/${r.json.run}/pr`, `a working-style run from the base merges into its combined branch (${r.out}${r.err.slice(0, 160)})`);
    r = wt('new-run', 'onmain', '--into', 'main');
    check(r.status !== 0 && r.err.includes('never into main'), `...and never into a lasting branch (${r.err.slice(0, 160)})`);
    r = wt('new-run', 'onmain', '--style', 'sideways');
    check(r.status !== 0 && r.err.includes('Unknown style'), 'an unknown style is refused');
    g(work, 'checkout', '-q', 'dev-branch');
    // agent.branchStyle unset (here and globally): the working style, one combined branch and PR.
    const noGlobal = path.join(tmp, 'empty.gitconfig');
    fs.writeFileSync(noGlobal, '');
    g(work, 'config', '--unset', 'agent.branchStyle');
    r = wtWithEnv({ ...cleanEnv, GIT_CONFIG_GLOBAL: noGlobal, GIT_CONFIG_NOSYSTEM: '1' }, 'new-run', 'unset');
    check(r.status === 0 && r.json.style === 'working' && r.json.destination === `wt/${r.json.run}/pr`, `with agent.branchStyle unset, a run is working-style, into its combined branch (${JSON.stringify(r)})`);
    g(work, 'config', 'agent.branchStyle', 'working');

    // ---- The per-task style: a branch per task, named by the orchestrator ---------------------------
    r = wt('new-run', 'pt', '--style', 'per-task');
    check(r.status === 0 && r.json.style === 'per-task' && r.json.destination === 'main', `a per-task run targets the integration branch, else production (${JSON.stringify(r)})`);
    const prun = r.json.run;
    check(wt('add', prun, 'one').err.includes('--branch'), 'a per-task task needs its branch named');
    check(wt('add', prun, 'one', '--branch', 'my-thing').err.includes('short-lived prefix'), 'a per-task branch needs a short-lived prefix');
    check(wt('add', prun, 'one', '--branch', 'dev-branch').status !== 0, 'an existing branch is refused');
    g(work, 'push', '-q', 'origin', 'HEAD:refs/heads/feature/taken');
    check(wt('add', prun, 'one', '--branch', 'feature/taken').err.includes('origin already has'), 'a branch origin already has is refused');
    r = wt('add', prun, 'one', '--branch', 'feature/one');
    check(r.status === 0 && r.json.branch === 'feature/one' && r.json.into === 'main', `a per-task branch is created from the base (${JSON.stringify(r)})`);
    const dirP = path.join(work, 'agent-worktrees', `${prun}-one`);
    commitIn(dirP, 'one.txt', 'feature/one');
    // Its PR merged into main (here: the merge, pushed, as GitHub would leave it).
    g(work, 'checkout', '-q', 'main');
    g(work, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #1', 'feature/one');
    g(work, 'push', '-q', 'origin', 'main');
    g(work, 'checkout', '-q', 'dev-branch');
    r = wt('add', prun, 'two', '--branch', 'fix/two');
    const dirP2 = path.join(work, 'agent-worktrees', `${prun}-two`);
    commitIn(dirP2, 'two.txt', 'fix/two');

    // With origin unreachable, whether anything is merged is unknown: everything waits, untouched.
    const originUrl = g(work, 'remote', 'get-url', 'origin');
    g(work, 'remote', 'set-url', 'origin', path.join(tmp, 'no-such-origin.git'));
    r = wt('cleanup', prun);
    check(r.status === 0 && r.json.removed.length === 0 && r.json.waiting.every((w) => w.why.includes('could not be fetched')) && fs.existsSync(dirP), `cleanup removes nothing when origin cannot be fetched (${JSON.stringify(r).slice(0, 300)})`);
    g(work, 'remote', 'set-url', 'origin', originUrl);

    // cleanup: the merged task goes, worktree and branches; the other waits.
    r = wt('cleanup', prun);
    check(r.status === 0 && r.json.removed.length === 1 && r.json.removed[0].task === 'one' && r.json.removed[0].remoteBranch === 'deleted', `cleanup removes the merged task (${JSON.stringify(r).slice(0, 300)})`);
    check(r.json.waiting.length === 1 && r.json.waiting[0].task === 'two' && fs.existsSync(dirP2), '...and lists the one still waiting, untouched');
    check(!lsRemote(work).includes('feature/one'), "...whose merged branch is gone from origin");

    // ---- Across repos: --repo puts the task's worktree in the other repo ----------------------------
    const { work: work2 } = makeRepo('second', { schemaVersion: 1, branches: { production: 'main', integration: 'dev' } });
    g(work2, 'push', '-q', 'origin', 'main:dev');
    // The other repo's main checkout has some other branch out: its combined branch still starts at its base.
    g(work2, 'checkout', '-q', '-b', 'second-elsewhere');
    g(work2, 'commit', '-q', '--allow-empty', '-m', 'not on the base');
    r = wt('add', run, 'cross', '--repo', work2);
    const dirX = path.join(work2, 'agent-worktrees', `${run}-cross`);
    check(r.status === 0 && same(r.json.repo, work2) && r.json.into === `wt/${run}/pr` && g(work2, 'rev-parse', `wt/${run}/pr`) === g(work2, 'rev-parse', 'origin/dev') && r.json.fromSha === g(work2, 'rev-parse', 'origin/dev') && fs.existsSync(dirX), `--repo creates the worktree in the other repo, on that repo's own combined branch, made from its base (${JSON.stringify(r).slice(0, 300)})`);
    check(fs.readFileSync(path.join(dirX, '.env'), 'utf8') === 'TOKEN=second\n', "...with that repo's own .worktreeinclude files");
    check(fs.readFileSync(path.join(work2, '.git', 'info', 'exclude'), 'utf8').includes('/agent-worktrees/'), "...kept out of that repo's git by its own info/exclude");
    check(same(wt('list', run).json[0].tasks.cross.repo, work2), '...and the run, kept in the first repo, records where');
    r = wt('remove', run, 'cross');
    check(r.status === 0 && !fs.existsSync(dirX) && same(r.json.repo, work2), `remove acts in the task's own repo (${JSON.stringify(r).slice(0, 300)})`);

    // ---- A run's own workflow: the synced orchestrate-run.js, named after the run and its tasks --------
    check(!r.json.workflow && !wt('new-run', 'nowf').json.workflow, 'new-run writes no workflow copy where the checkout has no orchestrate-run.js');
    const vendored = path.join(SCRIPT_DIR, '..', 'workflows', 'orchestrate-run.js');
    if (fs.existsSync(vendored)) {
      fs.mkdirSync(path.join(work, '.claude', 'workflows'), { recursive: true });
      fs.copyFileSync(vendored, path.join(work, '.claude', 'workflows', 'orchestrate-run.js'));
      r = wt('new-run', 'named', '--about', 'Reports download as PDF,\n and the "invite" opt-out');
      const copy = r.json.workflow ? fs.readFileSync(r.json.workflow, 'utf8') : '';
      const policy = require(path.join(SCRIPT_DIR, '..', 'hooks', 'check-git-policy.js'));
      check(same(path.dirname(r.json.workflow || tmp), path.join(work, '.git', 'agent-runs')) && path.basename(r.json.workflow) === `${r.json.run}.workflow.js`, `new-run writes the run's workflow beside its manifest (${JSON.stringify(r.json)})`);
      check(copy.includes(`  name: ${JSON.stringify(r.json.run)},`) && copy.includes(`  description: ${JSON.stringify(`Run ${r.json.run}: Reports download as PDF, and the "invite" opt-out`)},`), `...whose meta names the run and its tasks, as string literals (${copy.slice(0, 300)})`);
      check(policy.runCopyMatches(copy, fs.readFileSync(vendored, 'utf8')), '...and which the git-policy guard takes for the synced script');
      // A copy that cannot be written (here: a synced script with no meta to name the run by) never
      // hides the run new-run has already made: its name comes back, with the reason.
      fs.writeFileSync(path.join(work, '.claude', 'workflows', 'orchestrate-run.js'), 'return 1\n');
      r = wt('new-run', 'nometa');
      check(r.status === 0 && /^nometa-[0-9a-f]{4}$/.test(r.json.run) && !r.json.workflow && /workflow copy could not be written/.test(r.json.workflowError) && r.err.includes(r.json.run) && fs.existsSync(r.json.manifest), `new-run prints the run it made when its workflow copy fails (${r.out}${r.err.slice(0, 200)})`);
      fs.copyFileSync(vendored, path.join(work, '.claude', 'workflows', 'orchestrate-run.js'));
    }
  },

  // ---- mark and approval: a run's record, and the approved plan's hash ---------------------------------
  async marks() {
    const { work } = makeRepo('work', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(work, 'checkout', '-q', '-b', 'dev-branch');
    g(work, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wt = (...args) => wtIn(work, ...args);
    const run = wt('new-run', 'rec').json.run;
    wt('add', run, 'api');
    // --help, -h, or an option a subcommand does not take: its usage, exit 2, and nothing run
    // (`sweep --help` once ran a real sweep, and `remove ... --force` a real removal).
    for (const args of [['sweep', '--help'], ['sweep', '-h'], ['sweep', '--dryrun'], ['remove', run, 'api', '--force'], ['add', run, 'web', '--help'], ['new-run', 'x', '--bogus'], ['suite', '--help'], ['list', '--help']]) {
      const u = wt(...args);
      check(u.status === 2 && u.err.startsWith(`Usage: worktree.js ${args[0]} `) && !u.out, `${args.join(' ')} prints its usage and exits 2 (${u.status}: ${u.out}${u.err})`);
    }
    check(fs.existsSync(path.join(work, 'agent-worktrees', `${run}-api`)) && !fs.existsSync(path.join(work, 'agent-worktrees', `${run}-web`)) && !(fs.existsSync(GH_LOG) && fs.readFileSync(GH_LOG, 'utf8').includes('"--author"')) && wt('list').json.length === 1, '...and none of them ran: no sweep, no removal, no worktree added, no run made');
    check(wt('suite', 'node', '-e', 'process.exit(3)').status === 3, "suite passes its command's own flags through untouched");
    let r = wt('mark', run, 'setup');
    check(r.status === 0 && r.json.phase === 'setup' && !r.json.end, `mark records a phase's start (${r.out}${r.err})`);
    r = wt('mark', run, 'setup', '--end');
    check(r.status === 0 && r.json.end === true && r.json.timings.length === 1 && r.json.timings[0].phase === 'setup', `...and its end, with the phase's minutes (${r.out}${r.err})`);
    r = wt('mark', run, 'build', '--workflow', 'wf_abc');
    check(r.status === 0 && r.json.workflow === 'wf_abc', `mark records a workflow's run id (${r.out}${r.err})`);
    // Only the workflow's own task entry is saved: a lead's READY report, or a report stripped by hand,
    // would relaunch without the task's unresolved findings and its PR fragment.
    write(tmp, 'ready.json', JSON.stringify({ task: 'api', status: 'READY', headSha: 'a'.repeat(40), checks: [] }));
    r = wt('mark', run, 'build', '--end', '--task', 'api', '--ready', path.join(tmp, 'ready.json'));
    check(r.status !== 0 && r.err.includes("lead's own report"), `mark refuses a lead's own READY report (${r.out}${r.err})`);
    write(tmp, 'stripped.json', JSON.stringify({ state: 'READY', headSha: 'a'.repeat(40), verified: true }));
    r = wt('mark', run, 'build', '--end', '--task', 'api', '--ready', path.join(tmp, 'stripped.json'));
    check(r.status !== 0 && r.err.includes('unresolved'), `mark refuses a stripped entry, with no unresolved or prFragment (${r.out}${r.err})`);
    const entryOf = (over = {}) => ({ state: 'READY', headSha: 'b'.repeat(40), verified: true, checksRun: [], unresolved: ['advisory (risk): a finding'], prFragment: 'api work', branch: `wt/${run}/api`, ...over });
    write(tmp, 'entry.json', JSON.stringify(entryOf()));
    r = wt('mark', run, 'build', '--end', '--task', 'api', '--ready', path.join(tmp, 'entry.json'));
    check(r.status === 0 && r.json.task === 'api', `mark saves the workflow's task entry (${r.out}${r.err})`);
    const listed = wt('list', run).json[0];
    check(listed.tasks.api.ready.headSha === 'b'.repeat(40) && listed.tasks.api.ready.state === 'READY' && listed.tasks.api.ready.unresolved.length === 1 && listed.timings.some((t) => t.phase === 'setup'), `list shows the saved entry, as args.reports takes it, and the timings (${JSON.stringify(listed).slice(0, 300)})`);
    // A BLOCKED entry (a parent's failed recheck) keeps the last READY, which a relaunch starts from.
    write(tmp, 'blocked.json', JSON.stringify(entryOf({ state: 'BLOCKED', headSha: null, verified: false, why: 'its parent is blocked' })));
    wt('mark', run, 'build', '--task', 'api', '--ready', path.join(tmp, 'blocked.json'));
    let saved = wt('list', run).json[0].tasks.api.ready;
    check(saved.state === 'BLOCKED' && saved.lastReady && saved.lastReady.headSha === 'b'.repeat(40), `a BLOCKED entry keeps the last READY under lastReady (${JSON.stringify(saved).slice(0, 300)})`);
    wt('mark', run, 'build', '--task', 'api', '--ready', path.join(tmp, 'blocked.json'));
    saved = wt('list', run).json[0].tasks.api.ready;
    check(saved.lastReady && saved.lastReady.headSha === 'b'.repeat(40) && !saved.lastReady.lastReady, '...and a second BLOCKED keeps that same READY');
    write(tmp, 'again.json', JSON.stringify(entryOf({ headSha: 'c'.repeat(40) })));
    wt('mark', run, 'build', '--task', 'api', '--ready', path.join(tmp, 'again.json'));
    saved = wt('list', run).json[0].tasks.api.ready;
    check(saved.state === 'READY' && saved.headSha === 'c'.repeat(40) && !saved.lastReady, '...until a new READY replaces both');
    check(wt('mark', run, 'build', '--task', 'nope').status !== 0, 'mark refuses a task the run does not have');
    write(tmp, 'bad.json', JSON.stringify(entryOf({ state: 'MAYBE' })));
    check(wt('mark', run, 'build', '--task', 'api', '--ready', path.join(tmp, 'bad.json')).status !== 0, 'mark refuses an entry that is neither READY nor BLOCKED');
    // Two build workflows at once (two per-task chains): each end closes its own start.
    wt('mark', run, 'build', '--workflow', 'wf_two');
    r = wt('mark', run, 'build', '--end');
    check(r.status !== 0 && r.err.includes('--workflow'), `mark refuses an end that could close either of two open phases (${r.err})`);
    r = wt('mark', run, 'build', '--end', '--workflow', 'wf_two');
    check(r.status === 0 && r.json.timings.some((t) => t.phase === 'build' && t.workflow === 'wf_two') && !r.json.timings.some((t) => t.workflow === 'wf_abc'), `an end naming its workflow closes that workflow's start only (${r.out}${r.err})`);
    r = wt('mark', run, 'build', '--end');
    check(r.status === 0 && r.json.timings.some((t) => t.workflow === 'wf_abc'), `...and an end naming none closes the one start left (${r.out}${r.err})`);
    // A worktree git itself will not remove (it holds a submodule) stays locked to the run after the
    // failed attempt, so remove, cleanup and sweep still know it as the run's.
    wt('add', run, 'sub');
    const subDir = path.join(work, 'agent-worktrees', `${run}-sub`);
    const lib = path.join(tmp, 'lib-repo');
    fs.mkdirSync(lib);
    g(lib, 'init', '-q');
    write(lib, 'a.txt', 'a');
    commitAll(lib, 'lib');
    g(subDir, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'vendor/lib');
    commitAll(subDir, 'add a submodule');
    r = wt('remove', run, 'sub', '--keep-branch');
    check(r.status !== 0 && r.err.includes('stays locked to this run'), `a removal git refuses is reported (${r.out}${r.err})`);
    check(g(work, 'worktree', 'list', '--porcelain').includes(`locked agent-run ${run} task sub`), '...and the worktree is locked again, with the run reason');
    // approval: the plan text with LF line ends, trimmed, as the git-policy guard hashes the approved plan.
    write(tmp, 'plan.md', '# Plan\r\n\r\nTwo tasks.\r\n');
    r = wtIn(tmp, 'approval', path.join(tmp, 'plan.md'));
    const want = require('node:crypto').createHash('sha256').update('# Plan\n\nTwo tasks.').digest('hex');
    check(r.status === 0 && r.out.trim() === want, `approval prints the plan's hash, outside any repository too (${r.out}${r.err})`);
  },

  // ---- The run's record: unique run names, the ceiling, parallel writes, result, progress -------------
  async records() {
    const { work } = makeRepo('rec', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(work, 'checkout', '-q', '-b', 'dev-branch');
    g(work, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wt = (...args) => wtIn(work, ...args);
    const runsDir = path.join(work, '.git', 'agent-runs');
    const manifestOf = (run) => readJson(path.join(runsDir, `${run}.json`));

    // new-run never writes over a live run's manifest: a name already taken is drawn again.
    fs.mkdirSync(runsDir, { recursive: true });
    fs.writeFileSync(path.join(runsDir, 'rec-abcd.json'), JSON.stringify({ run: 'rec-abcd', style: 'working', destination: 'dev-branch', tasks: { live: { status: 'active' } } }));
    setIo({}, { runSuffixes: ['abcd', 'beef'] });
    let r = wt('new-run', 'rec', '--ceiling', '90');
    setIo();
    check(r.status === 0 && r.json.run === 'rec-beef' && manifestOf('rec-abcd').tasks.live, `new-run draws another name rather than write over a live run (${r.out}${r.err})`);
    const run = r.json.run;
    check(Math.abs(Date.parse(r.json.deadline) - Date.now() - 90 * 60000) < 60000 && wt('list', run).json[0].overCeiling === false, `new-run --ceiling stores the deadline, and list reads it (${r.out})`);
    check(wt('new-run', 'rec', '--ceiling', 'soon').status === 2, 'new-run --ceiling takes whole minutes');

    // Parallel writes keep every entry: two adds, then four mark --ready in one message. Each update
    // holds the manifest 300 ms here, so writers without the lock would overwrite each other.
    setIo({}, { holdMs: 300 });
    const adds = await Promise.all([wtAsync(work, 'add', run, 'one'), wtAsync(work, 'add', run, 'two')]);
    let m = manifestOf(run);
    check(adds.every((x) => x.status === 0) && m.tasks.one && m.tasks.two, `two adds at once keep both tasks (${adds.map((x) => x.stderr).join('')})`);
    const tip = g(work, 'rev-parse', 'dev-branch');
    check(m.tasks.one.fromSha === tip && JSON.parse(adds[0].stdout).fromSha === tip && JSON.parse(adds[0].stdout).next.includes(`diffBase is ${tip}`), 'add records and prints the commit it started from, which diffBase is copied from');
    const entry = (id, c, over = {}) => ({ state: 'READY', headSha: c.repeat(40), verified: true, checksRun: [], unresolved: [], prFragment: `${id} work`, branch: `wt/${run}/${id}`, ...over });
    write(tmp, 'e-one.json', JSON.stringify(entry('one', 'a')));
    write(tmp, 'e-two.json', JSON.stringify(entry('two', 'b')));
    const marks = await Promise.all(['one', 'two', 'one', 'two'].map((id, i) => wtAsync(work, 'mark', run, `build-${i}`, '--end', '--task', id, '--ready', path.join(tmp, `e-${id}.json`))));
    setIo();
    m = manifestOf(run);
    check(marks.every((x) => x.status === 0) && m.tasks.one.ready && m.tasks.two.ready && m.marks.length === 4, `four mark --ready at once keep every entry and mark (${JSON.stringify(m.marks)}; ${marks.map((x) => x.stderr).join('')})`);

    // result: what a finished workflow returned, per task.
    const out = path.join(tmp, 'wf.output');
    const blocked = entry('two', 'c', { state: 'BLOCKED', headSha: null, verified: false, why: 'blocking hand-back' });
    fs.writeFileSync(
      out,
      JSON.stringify({
        summary: 'orchestrate-run',
        logs: ['build: 2 task(s)'],
        result: {
          mode: 'build',
          tasks: { one: entry('one', 'd', { unresolved: ['advisory (risk): left open'] }), two: blocked },
          integration: null,
          stack: null,
          handBacks: [{ id: 'gh', action: 'gh pr view 1', cwd: work, reason: 'HAND BACK: asked', blocking: true, task: 'two', phase: 'Build', label: 'build two' }],
          capsHit: [{ task: 'one', cap: 'fixRounds', detail: 'one finding left' }, { task: null, cap: 'budget', detail: 'run-wide' }],
        },
        workflowProgress: [{ type: 'workflow_phase', index: 1, title: 'Build' }, { type: 'workflow_agent', label: 'build one', phaseTitle: 'Build', state: 'done', startedAt: Date.now() - 600000, durationMs: 540000 }],
      }),
    );
    r = wt('result', out);
    const one = r.json && r.json.tasks.find((x) => x.task === 'one');
    const two = r.json && r.json.tasks.find((x) => x.task === 'two');
    check(r.status === 0 && one.state === 'READY' && one.reviewedSha === null && one.unresolved.length === 1 && one.capsHit.length === 1 && two.handBacks.length === 1 && two.why === 'blocking hand-back' && r.json.otherCapsHit.length === 1, `result prints each task's state, findings, caps and hand-backs (${r.out.slice(0, 400)}${r.err})`);
    check(wt('result', out, '--task', 'two').json.tasks.length === 1 && wt('result', out, '--task', 'nope').status !== 0, 'result --task narrows to one task, and refuses one the run has not');
    r = wt('result', out, '--reports');
    check(r.status === 0 && Object.keys(r.json.reports).join() === 'one' && r.json.reports.one.reviewedSha === null && r.json.noReport.join() === 'two', `result --reports: the READY entries, as args.reports takes them (${r.out}${r.err})`);
    fs.writeFileSync(path.join(tmp, 'running.output'), '');
    check(wt('result', path.join(tmp, 'running.output')).err.includes('not finished'), 'result refuses a workflow that has not finished');
    // An earlier wave's task, its entry saved: a relaunch of this result's workflow leaves it out.
    wt('add', run, 'old');
    write(tmp, 'e-old.json', JSON.stringify(entry('old', 'e')));
    wt('mark', run, 'build-w1', '--end', '--task', 'old', '--ready', path.join(tmp, 'e-old.json'));
    // --save keeps the result, its logs and per-pass times under the run, and the entries in the
    // manifest: two's BLOCKED keeps its last READY, so --reports still gives two a prior.
    r = wt('result', out, '--save', run, '--reports');
    m = manifestOf(run);
    const savedFile = r.json && r.json.saved && r.json.saved.file;
    check(r.status === 0 && fs.existsSync(savedFile) && readJson(savedFile).logs[0] === 'build: 2 task(s)' && m.results.length === 1 && m.results[0].passes[0].minutes === 9, `result --save keeps the result, logs and pass times under the run (${r.out.slice(0, 300)}${r.err})`);
    check(m.tasks.one.ready.headSha === 'd'.repeat(40) && m.tasks.two.ready.state === 'BLOCKED' && m.tasks.two.ready.lastReady.headSha === 'b'.repeat(40), `...and each task's entry, a BLOCKED one keeping its last READY (${JSON.stringify(m.tasks.two).slice(0, 300)})`);
    check(r.json.reports.one.headSha === 'd'.repeat(40) && r.json.reports.two && r.json.reports.two.headSha === 'b'.repeat(40) && !('lastReady' in r.json.reports.two), `result --save --reports gives the BLOCKED task its last READY (${JSON.stringify(r.json.reports).slice(0, 300)})`);
    check(Object.keys(r.json.reports).sort().join() === 'one,two', `result --save --reports gives this workflow's lanes only, not an earlier wave's task (${JSON.stringify(Object.keys(r.json.reports))})`);
    // After a restart, the saved file read again is the same result: saved once, its reports the same.
    r = wt('result', savedFile, '--save', run, '--reports');
    check(r.status === 0 && r.json.saved.already && r.json.saved.file === savedFile && manifestOf(run).results.length === 1 && r.json.reports.two.headSha === 'b'.repeat(40), `result --save keeps one record per result (${r.out.slice(0, 300)}${r.err})`);
    // A fix run's result carries only its fixed lane; its reports are every lane of the build it
    // fixed, still without the earlier wave's task. --task names the tasks instead, an earlier wave's
    // parent included. A fix run with no saved build behind it cannot tell its relaunch's lanes.
    const fixOut = path.join(tmp, 'fix.output');
    const fixResult = (tasks) => ({ result: { mode: 'fix', tasks, integration: null, stack: null, handBacks: [], capsHit: [] } });
    fs.writeFileSync(fixOut, JSON.stringify(fixResult({ two: entry('two', 'f') })));
    r = wt('result', fixOut, '--save', run, '--reports');
    check(r.status === 0 && Object.keys(r.json.reports).sort().join() === 'one,two' && r.json.reports.two.headSha === 'f'.repeat(40) && r.json.reports.one.headSha === 'd'.repeat(40), `result --save --reports after a fix run: every lane of the build it fixed, and no earlier wave's task (${r.out.slice(0, 400)}${r.err})`);
    r = wt('result', fixOut, '--save', run, '--reports', '--task', 'two,old');
    check(r.status === 0 && Object.keys(r.json.reports).sort().join() === 'old,two' && r.json.reports.old.headSha === 'e'.repeat(40), `result --save --reports --task names the relaunch's tasks and an earlier wave's parent (${r.out.slice(0, 400)}${r.err})`);
    check(wt('result', fixOut, '--save', run, '--reports', '--task', 'nope').err.includes('No task "nope"'), 'result --save --reports --task refuses a task the run has not');
    const lone = path.join(tmp, 'lone.output');
    fs.writeFileSync(lone, JSON.stringify(fixResult({ old: entry('old', '9') })));
    r = wt('result', lone, '--save', run, '--reports');
    check(r.status !== 0 && r.err.includes('No build of old is saved') && r.err.includes('--task') && !r.err.includes('result <its output>'), `result --save --reports refuses a fix run with no saved build behind it (${r.err})`);

    // progress: a running workflow's agents, from its journal and transcripts; the run's ceiling.
    const projects = path.join(tmp, 'projects');
    const wfDir = path.join(projects, 'C--repo', 'session-1', 'subagents', 'workflows', 'wf_test-1');
    fs.mkdirSync(wfDir, { recursive: true });
    const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
    const lines = (xs) => xs.map((x) => JSON.stringify(x)).join('\n') + '\n';
    fs.writeFileSync(path.join(wfDir, 'journal.jsonl'), lines([{ type: 'launched' }, { type: 'started', agentId: 'a1', label: 'build one', phase: 'Build' }, { type: 'started', agentId: 'a2', label: 'build two', phase: 'Build' }, { type: 'result', agentId: 'a1', result: {} }]));
    fs.writeFileSync(path.join(wfDir, 'agent-a1.jsonl'), lines([{ type: 'user', timestamp: ago(30) }, { type: 'assistant', timestamp: ago(18) }]));
    fs.writeFileSync(path.join(wfDir, 'agent-a2.jsonl'), lines([{ type: 'user', timestamp: ago(20) }, { type: 'assistant', timestamp: ago(2) }]));
    wt('mark', run, 'build', '--workflow', 'wf_test-1');
    const passed = manifestOf(run);
    passed.deadline = ago(5);
    fs.writeFileSync(path.join(runsDir, `${run}.json`), JSON.stringify(passed));
    setIo({}, { claudeProjects: projects });
    r = wt('progress', 'wf_test-1');
    const byFolder = wt('progress', wfDir);
    const unknown = wt('progress', 'wf_none-0');
    setIo();
    const a1 = r.json && r.json.agents.find((a) => a.agent === 'a1');
    const a2 = r.json && r.json.agents.find((a) => a.agent === 'a2');
    check(r.status === 0 && a1.done && !a2.done && a1.label === 'build one' && a1.phase === 'Build' && a1.minutes === 12 && a2.minutes === 18, `progress lists each agent's pass: label, phase, minutes, and whether it returned (${r.out.slice(0, 400)}${r.err})`);
    check(r.json.run === run && r.json.overCeiling === true && wt('list', run).json[0].overCeiling === true, 'progress and list flag a run past its ceiling');
    check(byFolder.status === 0 && byFolder.json.agents.length === 2 && unknown.status !== 0, 'progress takes the workflow folder too, and refuses an unknown id');

    // An ignored file the coordinator copied to <path>.<run>-<task> (the main checkout already holds
    // a different file at that path) no longer keeps the worktree forever.
    const dirOne = path.join(work, 'agent-worktrees', `${run}-one`);
    fs.mkdirSync(path.join(dirOne, 'data'));
    fs.writeFileSync(path.join(dirOne, 'data', 'expected.json'), '{"made":"by the lead"}');
    fs.mkdirSync(path.join(work, 'data'), { recursive: true });
    fs.writeFileSync(path.join(work, 'data', 'expected.json'), '{"the main checkout":"has its own"}');
    r = wt('remove', run, 'one');
    check(r.status !== 0 && r.err.includes('expected.json') && r.err.includes(`.${run}-one`), `remove refuses while the lead's file is nowhere in the main checkout (${r.err.slice(0, 300)})`);
    fs.writeFileSync(path.join(work, 'data', `expected.json.${run}-one`), '{"made":"by the lead"}');
    r = wt('remove', run, 'one');
    check(r.status === 0 && !fs.existsSync(dirOne), `remove accepts an identical copy at <path>.<run>-<task> (${r.out}${r.err})`);
  },

  // ---- land: by the verified sha only ----------------------------------------------------------------
  async land() {
    const claimLib = require(path.join(LIB, 'claim.js'));
    const { origin, work } = makeRepo('lnd', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(work, 'checkout', '-q', '-b', 'dev-branch');
    g(work, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wt = (...args) => wtIn(work, ...args);
    const run = wt('new-run', 'lnd', '--into', 'dev-branch').json.run;
    wt('add', run, 'api');
    wt('add', run, 'int');
    wt('add', run, 'ui');
    const dirApi = path.join(work, 'agent-worktrees', `${run}-api`);
    const dirUi = path.join(work, 'agent-worktrees', `${run}-ui`);
    const dirInt = path.join(work, 'agent-worktrees', `${run}-int`);
    commitIn(dirApi, 'api.txt', `wt/${run}/api`);
    const apiHead = g(dirApi, 'rev-parse', 'HEAD');
    g(dirInt, 'merge', '-q', '--no-ff', '-m', 'merge api', apiHead);
    // ui's commit is merged into int too, so once W moves its branch reads as merged, yet its lane is blocked.
    commitIn(dirUi, 'ui.txt', `wt/${run}/ui`);
    g(dirInt, 'merge', '-q', '--no-ff', '-m', 'merge ui', g(dirUi, 'rev-parse', 'HEAD'));
    const intHead = g(dirInt, 'rev-parse', 'HEAD');
    const out = path.join(tmp, 'land.output');
    const api = { state: 'READY', headSha: apiHead, verified: true, checksRun: [], unresolved: [], prFragment: 'api', branch: `wt/${run}/api` };
    const landWith = (integration) => {
      // ui ended BLOCKED, with a commit that is on W once W moves: it reads as merged, but lands later.
      const ui = { state: 'BLOCKED', headSha: null, verified: false, checksRun: [], unresolved: [], branch: `wt/${run}/ui`, why: 'blocked' };
      fs.writeFileSync(out, JSON.stringify({ result: { mode: 'build', tasks: { api, ui }, integration, stack: null, handBacks: [], capsHit: [] } }));
      return wt('land', run, '--result', out);
    };
    const ig = (over = {}) => ({ branch: `wt/${run}/int`, into: 'dev-branch', headSha: intHead, verified: true, merged: ['api'], checksRun: [], why: '', ...over });
    const wTip = () => g(work, 'rev-parse', 'dev-branch');
    const originW = () => g(work, 'ls-remote', 'origin', 'refs/heads/dev-branch').split(/\s+/)[0];
    const before = wTip();

    // A fix run's result never lands, even its one verified lane: that head was not reviewed, nor
    // integrated with the other lanes; a build relaunched from the saved reports lands it.
    fs.writeFileSync(out, JSON.stringify({ result: { mode: 'fix', tasks: { api }, integration: null, stack: null, handBacks: [], capsHit: [] } }));
    let r = wt('land', run, '--result', out);
    check(r.status !== 0 && r.err.includes('A fix run lands nothing') && r.err.includes('relaunch a build') && wTip() === before && originW() === before, `land refuses a fix run's result (${r.err})`);
    r = landWith(ig({ verified: false, why: 'checks failed' }));
    check(r.status !== 0 && r.err.includes('not verified') && wTip() === before && originW() === before, `land refuses an unverified head (${r.err})`);
    r = landWith(ig({ branch: 'wt/other-run/int' }));
    check(r.status !== 0 && r.err.includes('not a branch of run') && wTip() === before, `land refuses another run's result (${r.err})`);
    // A result that names another destination (an edited result, say) lands only where the run lands.
    r = landWith(ig({ into: 'main' }));
    check(r.status !== 0 && r.err.includes('lands into dev-branch') && wTip() === before && originW() === before, `land refuses a result that names another destination (${r.err})`);
    // A commit on top of the verified head (a coordinator's own change, never reviewed): nothing lands.
    write(dirInt, 'late.txt', 'late\n');
    commitAll(dirInt, 'a late fix');
    r = landWith(ig());
    check(r.status !== 0 && r.err.includes('after the verification') && wTip() === before && originW() === before, `land refuses a branch moved past its verified head (${r.err})`);
    g(dirInt, 'reset', '-q', '--hard', intHead);
    // A commit that names someone else (an AI co-author trailer, say): land refuses, as the guard would.
    g(dirInt, 'commit', '-q', '--allow-empty', '-m', 'lane work\n\nCo-Authored-By: Some Agent <agent@example.invalid>');
    r = landWith(ig({ headSha: g(dirInt, 'rev-parse', 'HEAD') }));
    check(r.status !== 0 && r.err.includes('not only yours') && r.err.includes('Some Agent') && wTip() === before, `land refuses to push commits that are not only yours (${r.err})`);
    g(dirInt, 'reset', '-q', '--hard', intHead);
    // W moved on origin since the run started: the verified head lacks it, so relaunch, never land.
    const mate = path.join(tmp, 'lnd-mate');
    g(tmp, 'clone', '-q', origin, mate);
    g(mate, 'checkout', '-q', 'dev-branch');
    write(mate, 'mate.txt', 'mate\n');
    commitAll(mate, 'a commit on W from elsewhere');
    g(mate, 'push', '-q', 'origin', 'dev-branch');
    const moved = g(mate, 'rev-parse', 'HEAD');
    r = landWith(ig());
    check(r.status !== 0 && r.err.includes('moved') && r.err.includes('relaunch') && wTip() === before && originW() === moved, `land refuses when W moved on origin, and leaves it (${r.err})`);
    g(mate, 'push', '-q', '-f', 'origin', `${before}:refs/heads/dev-branch`);
    // The developer holds api after its integration: the verified head holds its work, so nothing
    // lands until the integration is rebuilt without it, or the hold is released.
    const held = wt('mark', run, 'hold', '--task', 'api');
    r = landWith(ig());
    check(held.status === 0 && r.status !== 0 && r.err.includes('api is held') && r.err.includes('Relaunch the build without it') && wTip() === before && originW() === before, `land refuses an integration that merged a task the developer held (${r.err})`);
    wt('mark', run, 'hold', '--task', 'api', '--end');

    // Landing: W fast-forwards to the verified head, here and on origin; the tree is recorded; the
    // run's claims are released, and the result's own merged worktrees are removed. Another run's
    // worktree nobody has committed in yet (its tip reads as merged) is not this result's: it stays.
    const idle = wt('new-run', 'idle').json.run;
    wt('add', idle, 'lane');
    const dirIdle = path.join(work, 'agent-worktrees', `${idle}-lane`);
    claimLib.writeClaim(g(dirInt, 'rev-parse', '--absolute-git-dir'), 'agent-int');
    r = landWith(ig());
    check(r.status === 0 && r.json.landed[0].sha === intHead && r.json.landed[0].pushed === true && wTip() === intHead && originW() === intHead, `land moves W to the verified head and pushes it (${r.out.slice(0, 300)}${r.err})`);
    const landed = readJson(path.join(work, '.git', 'agent-runs', `${run}.json`)).landed;
    check(landed.length === 1 && landed[0].tree === g(work, 'rev-parse', `${intHead}^{tree}`), 'land records the landed tree, for the pre-PR sync');
    check(r.json.released.includes('int') && r.json.cleanup.removed.some((x) => x.task === 'int') && r.json.cleanup.removed.some((x) => x.task === 'api') && !fs.existsSync(dirInt), `land releases the run's claims and removes its merged worktrees (${JSON.stringify(r.json.cleanup).slice(0, 400)})`);
    check(fs.existsSync(dirIdle) && wt('list', idle).json[0].tasks.lane.status === 'active', "...and leaves another run's untouched worktree alone");
    check(fs.existsSync(dirUi) && wt('list', run).json[0].tasks.ui.status === 'active', "...and its own blocked lane, which lands later");

    // The per-task style: each verified branch is pushed at its sha, with its PR's create line; an
    // unverified one waits.
    const prun = wt('new-run', 'pt', '--style', 'per-task').json.run;
    wt('add', prun, 'one', '--branch', 'feature/one');
    const dirOne = path.join(work, 'agent-worktrees', `${prun}-one`);
    write(dirOne, 'one.txt', 'one\n');
    const oneHead = commitAll(dirOne, 'one');
    wt('add', prun, 'two', '--branch', 'feature/two', '--from', 'feature/one');
    const dirTwo = path.join(work, 'agent-worktrees', `${prun}-two`);
    write(dirTwo, 'two.txt', 'two\n');
    const twoHead = commitAll(dirTwo, 'two');
    // A third branch origin already has, at a teammate's commit: not the developer's to push over.
    wt('add', prun, 'three', '--branch', 'fix/three');
    const dirThree = path.join(work, 'agent-worktrees', `${prun}-three`);
    gAs('Mate', dirThree, 'commit', '-q', '--allow-empty', '-m', 'a teammate started it');
    g(dirThree, 'push', '-q', 'origin', 'HEAD:refs/heads/fix/three');
    write(dirThree, 'three.txt', 'three\n');
    const threeHead = commitAll(dirThree, 'three');
    // A fourth, new on origin, whose commit names an AI co-author: origin has no tip to compare with,
    // so its commits are read against everything origin has, and it is kept back.
    wt('add', prun, 'four', '--branch', 'chore/four');
    const dirFour = path.join(work, 'agent-worktrees', `${prun}-four`);
    g(dirFour, 'commit', '-q', '--allow-empty', '-m', 'four\n\nCo-Authored-By: Some Agent <agent@example.invalid>');
    const fourHead = g(dirFour, 'rev-parse', 'HEAD');
    const stack = [
      { task: 'one', branch: 'feature/one', base: g(work, 'rev-parse', 'main'), headSha: oneHead, verified: true, prFragment: 'one' },
      { task: 'two', branch: 'feature/two', base: 'feature/one', headSha: twoHead, verified: false, prFragment: 'two' },
      { task: 'three', branch: 'fix/three', base: 'main', headSha: threeHead, verified: true, prFragment: 'three' },
      { task: 'four', branch: 'chore/four', base: 'main', headSha: fourHead, verified: true, prFragment: 'four' },
    ];
    fs.writeFileSync(out, JSON.stringify({ result: { mode: 'build', tasks: {}, integration: null, stack, handBacks: [], capsHit: [] } }));
    // A held task's branch waits, verified or not, until the hold is released (a result of that lane
    // alone, so this land's clean-up leaves the other lanes to the land below).
    const outHeld = path.join(tmp, 'land-held.output');
    fs.writeFileSync(outHeld, JSON.stringify({ result: { mode: 'build', tasks: {}, integration: null, stack: [stack[0]], handBacks: [], capsHit: [] } }));
    wt('mark', prun, 'hold', '--task', 'one');
    r = wt('land', prun, '--result', outHeld);
    check(r.status === 0 && !r.json.landed.length && r.json.kept.some((k) => k.task === 'one' && k.why.includes('held by the developer')) && !lsRemote(work).includes('feature/one'), `land keeps back a per-task branch the developer held (${r.out.slice(0, 300)}${r.err})`);
    // A held task whose branch reads as merged (its commit is on W): land leaves its worktree and claim alone.
    wt('add', prun, 'five', '--branch', 'fix/five');
    const dirFive = path.join(work, 'agent-worktrees', `${prun}-five`);
    commitIn(dirFive, 'five.txt', 'fix/five');
    mergeIntoW('fix/five', work);
    fs.writeFileSync(outHeld, JSON.stringify({ result: { mode: 'build', tasks: {}, integration: null, stack: [{ task: 'five', branch: 'fix/five', base: 'main', headSha: g(dirFive, 'rev-parse', 'HEAD'), verified: true, prFragment: 'five' }], handBacks: [], capsHit: [] } }));
    wt('mark', prun, 'hold', '--task', 'five');
    r = wt('land', prun, '--result', outHeld);
    check(r.status === 0 && r.json.kept.some((k) => k.task === 'five' && k.why.includes('held')) && !r.json.cleanup.removed.length && fs.existsSync(dirFive) && wt('list', prun).json[0].tasks.five.status === 'active', `land leaves a held task's worktree alone, though its branch reads as merged (${r.out.slice(0, 300)}${r.err})`);
    wt('mark', prun, 'hold', '--task', 'one', '--end');
    r = wt('land', prun, '--result', out);
    const heads = lsRemote(work);
    check(r.status === 0 && r.json.landed.length === 1 && r.json.landed[0].pr === 'gh pr create --base main --head feature/one' && heads.includes(oneHead), `land pushes a verified per-task branch at its sha, with its PR's base (${r.out.slice(0, 400)}${r.err})`);
    const keptOf = (task) => r.json.kept.find((k) => k.task === task) || { why: '' };
    check(keptOf('two').why.includes('not verified') && !heads.includes('feature/two'), '...keeps an unverified one back');
    check(keptOf('three').why.includes('not only yours') && !heads.includes(threeHead), `...and one whose branch on origin is a teammate's (${keptOf('three').why})`);
    check(keptOf('four').why.includes('Some Agent') && !heads.includes('chore/four'), `...and a branch new on origin whose commit names a co-author (${keptOf('four').why})`);

    // Across repos: a task of this run in a second repository (add --repo) lands there, on that repo's
    // combined branch, from this checkout, and its claim there is released; a lane outside the result (another
    // repo's workflow, still running) keeps its claim, even one named like an Object member.
    const { work: far } = makeRepo('lnd2', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    const xrun = wt('new-run', 'lx').json.run;
    wt('add', xrun, 'near');
    wt('add', xrun, 'constructor');
    wt('add', xrun, 'far', '--repo', far);
    const gitDirOf = (dir) => g(dir, 'rev-parse', '--absolute-git-dir');
    const nearGit = gitDirOf(path.join(work, 'agent-worktrees', `${xrun}-near`));
    const ctorGit = gitDirOf(path.join(work, 'agent-worktrees', `${xrun}-constructor`));
    const dirFar = path.join(far, 'agent-worktrees', `${xrun}-far`);
    const farGit = gitDirOf(dirFar);
    commitIn(dirFar, 'far.txt', `wt/${xrun}/far`);
    const farHead = g(dirFar, 'rev-parse', 'HEAD');
    claimLib.writeClaim(nearGit, 'agent-near');
    claimLib.writeClaim(ctorGit, 'agent-ctor');
    claimLib.writeClaim(farGit, 'agent-far');
    const farLane = { state: 'READY', headSha: farHead, verified: true, checksRun: [], unresolved: [], prFragment: 'far', branch: `wt/${xrun}/far` };
    const farResult = (tasks) => fs.writeFileSync(out, JSON.stringify({ result: { mode: 'build', tasks, integration: null, stack: null, handBacks: [], capsHit: [] } }));
    const farOrigin = () => g(far, 'ls-remote', 'origin', `refs/heads/wt/${xrun}/pr`).split(/\s+/)[0];
    const farW = g(far, 'rev-parse', `wt/${xrun}/pr`);
    // A lane whose branch is another task's: refused, as a per-task land keeps it back.
    farResult({ near: farLane });
    r = wt('land', xrun, '--result', out);
    check(r.status !== 0 && r.err.includes("is not task near's branch") && g(far, 'rev-parse', `wt/${xrun}/pr`) === farW && farOrigin() === '' && claimLib.readClaim(farGit), `land refuses a lane whose branch is not its own task's (${r.err})`);
    farResult({ far: farLane });
    const hereW = wTip();
    r = wt('land', xrun, '--result', out);
    check(r.status === 0 && r.json.landed[0].sha === farHead && r.json.landed[0].pushed === true && same(r.json.landed[0].repo, far) && g(far, 'rev-parse', `wt/${xrun}/pr`) === farHead && farOrigin() === farHead && wTip() === hereW, `land lands another repo's task on that repo's combined branch, new on origin, from the session repo (${r.out.slice(0, 400)}${r.err})`);
    check(r.json.released.includes('far') && !claimLib.readClaim(farGit), `...releases the landed task's claim in its own repo (${JSON.stringify(r.json.released)})`);
    check(!r.json.released.includes('near') && claimLib.readClaim(nearGit), `...and keeps the claim of a lane outside the result (${JSON.stringify(r.json.released)})`);
    check(!r.json.released.includes('constructor') && claimLib.readClaim(ctorGit), `...even a lane named like an Object member (${JSON.stringify(r.json.released)})`);
    // The orchestrate skill says the same in its land step (8.6) and its clean-up (9), where the repo has it.
    const skill = path.join(SCRIPT_DIR, '..', 'skills', 'orchestrate', 'SKILL.md');
    if (fs.existsSync(skill)) {
      const text = fs.readFileSync(skill, 'utf8').replace(/\s+/g, ' ');
      check((text.match(/releases only the claims of the result's own tasks/g) || []).length === 2 && !text.includes("releases the run's claims"), "the orchestrate skill says land releases only the claims of the result's own tasks, in 8.6 and 9");
    }
  },

  // ---- level: the working branch, brought level with its base ------------------------------------------
  async level() {
    const lev = makeRepo('lev', { schemaVersion: 1, branches: { production: 'main', integration: 'dev' } });
    g(lev.work, 'push', '-q', 'origin', 'main:dev');
    g(lev.work, 'checkout', '-q', '-b', 'my-w');
    g(lev.work, 'push', '-q', '-u', 'origin', 'my-w');
    const mate = path.join(tmp, 'lev-mate');
    g(tmp, 'clone', '-q', lev.origin, mate);
    g(mate, 'config', 'core.autocrlf', 'false');
    g(mate, 'checkout', '-q', 'dev');
    // The base moves on (a merged PR): a teammate's clone pushes it.
    const onDev = (file, text) => {
      g(mate, 'pull', '-q', '--ff-only', 'origin', 'dev');
      write(mate, file, text);
      g(mate, 'add', file);
      gAs('Mate', mate, 'commit', '-q', '-m', `dev: ${file}`);
      g(mate, 'push', '-q', 'origin', 'dev');
      return g(mate, 'rev-parse', 'HEAD');
    };
    const wtL = (...args) => wtIn(lev.work, ...args);
    const tipOf = (b) => g(lev.work, 'ls-remote', 'origin', `refs/heads/${b}`).split(/\s+/)[0] || '';
    check(wtL('level', '--branch', 'wt/x').err.includes('short-lived'), 'level: never a short-lived branch');
    check(wtL('level', '--branch', 'dev').err.includes('production or integration') && wtL('level', '--branch', 'main').err.includes('production or integration'), 'level: never production or integration');
    let devTip = onDev('d1.txt', 'one\n');
    let r = wtL('level');
    check(r.status === 0 && r.json.how === 'fast-forward' && tipOf('my-w') === devTip && g(lev.work, 'rev-parse', 'my-w') === devTip, `level: a fast-forward is a plain push, and the local branch follows (${JSON.stringify(r).slice(0, 300)})`);
    check(g(lev.work, 'status', '--porcelain') === '' && fs.existsSync(path.join(lev.work, 'd1.txt')), "...with the main checkout's files moved too");
    // Your commit, squash-merged into dev: superseded, so the force push with a lease runs.
    write(lev.work, 'x.txt', 'mine\n');
    commitAll(lev.work, 'x');
    g(lev.work, 'push', '-q', 'origin', 'my-w');
    devTip = onDev('x.txt', 'mine\n');
    r = wtL('level');
    check(r.status === 0 && /force push/.test(r.json.how) && r.json.dropped === 1 && tipOf('my-w') === devTip && g(lev.work, 'rev-parse', 'my-w') === devTip, `level: superseded work is leveled with a force push (${JSON.stringify(r).slice(0, 300)})`);
    // Refusals: something unpushed, something the base lacks, a dirty checkout, someone else's commit.
    write(lev.work, 'y.txt', 'theirs\n');
    g(lev.work, 'add', 'y.txt');
    gAs('Mate', lev.work, 'commit', '-q', '-m', 'y');
    const yTip = g(lev.work, 'rev-parse', 'HEAD');
    r = wtL('level');
    check(r.status !== 0 && r.err.includes('push or pull first') && tipOf('my-w') === devTip, `level: refuses with commits not yet pushed (${r.err.slice(0, 200)})`);
    g(lev.work, 'push', '-q', 'origin', 'my-w');
    r = wtL('level');
    check(r.status !== 0 && r.err.includes('holds work') && tipOf('my-w') === yTip, `level: refuses to lose a change the base does not have (${r.err.slice(0, 200)})`);
    onDev('y.txt', 'theirs\n');
    write(lev.work, 'x.txt', 'changed, not committed\n');
    r = wtL('level');
    check(r.status !== 0 && r.err.includes('uncommitted') && tipOf('my-w') === yTip, `level: refuses while the checkout that has the branch is dirty (${r.err.slice(0, 200)})`);
    g(lev.work, 'checkout', '--', 'x.txt');
    r = wtL('level');
    check(r.status !== 0 && r.err.includes('Mate') && tipOf('my-w') === yTip && g(lev.work, 'rev-parse', 'my-w') === yTip, `level: refuses to drop a teammate's commit, superseded or not (${r.err.slice(0, 200)})`);
    // The main checkout on its base, as the working style keeps it, and no branch named: nothing to level.
    g(lev.work, 'checkout', '-q', 'main');
    const mainTip = tipOf('main');
    r = wtL('level');
    check(r.status === 0 && /nothing to level/.test(r.json.how) && tipOf('main') === mainTip && tipOf('my-w') === yTip, `level: on the base with no branch named, there is nothing to level (${r.out}${r.err.slice(0, 200)})`);
  },

  // ---- sweep: everything already merged, cleared unasked -----------------------------------------------
  async sweep() {
    const claim = require(path.join(LIB, 'claim.js'));
    const { work: sw } = makeRepo('swp', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(sw, 'checkout', '-q', '-b', 'dev-branch');
    g(sw, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wtS = (...args) => wtIn(sw, ...args);
    const srun = wtS('new-run', 'sw').json.run;
    const task = (name) => {
      wtS('add', srun, name);
      const d = path.join(sw, 'agent-worktrees', `${srun}-${name}`);
      commitIn(d, `${name}.txt`, `wt/${srun}/${name}`);
      return d;
    };
    const dirDone = task('done');
    mergeIntoW(`wt/${srun}/done`, sw);
    const dirOpen = task('open');
    const dirHeld = task('held');
    mergeIntoW(`wt/${srun}/held`, sw);
    // Fresh worktrees nobody has committed in: each branch is still at its start ref, which W holds, so
    // it read as merged and the sweep removed it (2026-11-03). Only `prmerged` has a merged PR of its own.
    wtS('add', srun, 'fresh');
    const dirFresh = path.join(sw, 'agent-worktrees', `${srun}-fresh`);
    wtS('add', srun, 'prmerged');
    const prmergedTip = g(path.join(sw, 'agent-worktrees', `${srun}-prmerged`), 'rev-parse', 'HEAD');
    // Written 150 s back, so the report gives its age in minutes on every machine, as a slow one does
    // (the dry run and the real run once disagreed on "was 2 min 26 s ago").
    claim.writeClaim(g(dirHeld, 'rev-parse', '--absolute-git-dir'), 'agent-held', Date.now() - 150000);
    const swStray = path.join(tmp, 'swp-stray');
    g(sw, 'worktree', 'add', '-q', '-b', 'wt/stray', swStray);
    g(sw, 'push', '-q', 'origin', 'wt/stray'); // merged everywhere: only its checkout keeps it
    // A task of this run in a second repository (add --repo), merged there: this repo's sweep removes it.
    const { work: sw2 } = makeRepo('swp2', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(sw2, 'checkout', '-q', '-b', 'dev-branch');
    g(sw2, 'push', '-q', '-u', 'origin', 'dev-branch');
    wtS('add', srun, 'far', '--repo', sw2);
    const dirFar = path.join(sw2, 'agent-worktrees', `${srun}-far`);
    commitIn(dirFar, 'far.txt', `wt/${srun}/far`);
    mergeIntoW(`wt/${srun}/far`, sw2);
    // A branch of yours squash-merged into W; one with a real change; one cherry-picked onto main as
    // the head of your open PR #5; and three merged into W: one an open PR (#9) is based on, one an
    // open PR (#11, not yours) comes from, and one whose open PRs GitHub cannot list.
    const branchWith = (b, file, from = 'dev-branch') => {
      g(sw, 'checkout', '-q', '-b', b, from);
      write(sw, file, `${file}\n`);
      const tip = commitAll(sw, file);
      g(sw, 'push', '-q', '-u', 'origin', b);
      g(sw, 'checkout', '-q', 'dev-branch');
      return tip;
    };
    branchWith('feature/squashed', 's.txt');
    write(sw, 's.txt', 's.txt\n');
    commitAll(sw, 'squash feature/squashed');
    const extraTip = branchWith('fix/extra', 'e.txt');
    const prTip = branchWith('feature/pr', 'p.txt', 'main');
    g(sw, 'checkout', '-q', 'main');
    g(sw, 'cherry-pick', prTip);
    g(sw, 'push', '-q', 'origin', 'main');
    g(sw, 'checkout', '-q', 'dev-branch');
    for (const [b, file] of [['feature/base', 'b.txt'], ['feature/head', 'h.txt'], ['chore/ghdown', 'g.txt']]) {
      branchWith(b, file);
      mergeIntoW(b, sw);
    }
    const sweepGh = {
      [`pr list --head wt/${srun}/prmerged --state merged`]: [{ headRefOid: prmergedTip, baseRefName: 'main' }],
      'pr list --author @me': [
        { number: 5, headRefName: 'feature/pr', headRefOid: prTip, baseRefName: 'main', isCrossRepository: false },
        { number: 6, headRefName: 'fix/extra', headRefOid: extraTip, baseRefName: 'main', isCrossRepository: false },
      ],
      'pr list --state open --base feature/base': [{ number: 9 }],
      'pr list --state open --head feature/head': [{ number: 11 }],
      'pr list --state open --base chore/ghdown': { error: 'HTTP 502: Bad Gateway' },
    };
    setIo(sweepGh);
    // What a run leaves behind: a worktree whose folder was deleted by hand (its lock keeps git listing
    // it, and its merged branch held), and run folders git no longer lists: one with only a junction
    // to a real package and empty folders, one holding a real file, and one of a run still going.
    const grun = wtS('new-run', 'gone').json.run;
    wtS('add', grun, 'lane');
    const dirGone = path.join(sw, 'agent-worktrees', `${grun}-lane`);
    commitIn(dirGone, 'gone.txt', `wt/${grun}/lane`);
    mergeIntoW(`wt/${grun}/lane`, sw);
    fs.rmSync(dirGone, { recursive: true, force: true });
    const pkg = path.join(tmp, 'swp-pkg');
    fs.mkdirSync(pkg);
    write(pkg, 'index.js', 'the real package\n');
    const orphanLinks = path.join(sw, 'agent-worktrees', 'old-run-a');
    fs.mkdirSync(path.join(orphanLinks, 'node_modules', 'empty'), { recursive: true });
    fs.symlinkSync(pkg, path.join(orphanLinks, 'node_modules', 'pkg'), process.platform === 'win32' ? 'junction' : 'dir');
    const orphanFile = path.join(sw, 'agent-worktrees', 'old-run-b');
    fs.mkdirSync(orphanFile);
    write(orphanFile, 'notes.txt', 'mine\n');
    const orphanLive = path.join(sw, 'agent-worktrees', `${srun}-lost`);
    fs.mkdirSync(orphanLive);
    const srunFile = path.join(sw, '.git', 'agent-runs', `${srun}.json`);
    const srunMan = readJson(srunFile);
    srunMan.tasks.lost = { ...srunMan.tasks.open, branch: `wt/${srun}/lost`, path: `agent-worktrees/${srun}-lost` };
    fs.writeFileSync(srunFile, JSON.stringify(srunMan, null, 2));
    const ghCalls = () => (fs.existsSync(GH_LOG) ? fs.readFileSync(GH_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
    const has = (list, pred) => list.some(pred);
    const named = (x, end) => typeof x.worktree === 'string' && x.worktree.toLowerCase().endsWith(end.toLowerCase());
    const judge = (rep, label) => {
      check(rep.closed.length === 1 && rep.closed[0].pr === 5 && has(rep.kept, (k) => k.pr === 6 && k.why.includes('holds work')), `sweep${label}: closes only your PR whose head its base holds (${JSON.stringify(rep.closed)})`);
      const live = rep.removed.filter((x) => !x.gone && !x.orphan);
      check(live.length === 3 && has(live, (x) => x.task === 'done' && !x.repo) && has(live, (x) => x.task === 'far' && same(x.repo, sw2)) && has(live, (x) => x.task === 'prmerged'), `sweep${label}: removes only the merged run worktrees, the other repository's included, and a fresh one only for its own merged PR (${JSON.stringify(rep.removed)})`);
      check(has(rep.removed, (x) => x.gone && x.run === grun && x.task === 'lane'), `sweep${label}: lets git forget a run worktree whose folder is gone (${JSON.stringify(rep.removed)})`);
      check(has(rep.removed, (x) => x.orphan && named(x, 'old-run-a')) && rep.removed.filter((x) => x.orphan).length === 1, `sweep${label}: clears a run folder git no longer lists that holds only links and empty folders (${JSON.stringify(rep.removed)})`);
      check(has(rep.kept, (k) => named(k, 'old-run-b') && k.why.includes('notes.txt')), `sweep${label}: keeps one holding a real file, naming it (${JSON.stringify(rep.kept)})`);
      check(has(rep.kept, (k) => named(k, `${srun}-lost`) && k.why.includes('still going')), `sweep${label}: keeps the folder of a run still going`);
      check(['local', 'origin'].every((w) => has(rep.deleted, (d) => d.branch === `wt/${grun}/lane` && d.where === w)), `sweep${label}: deletes the merged branch of the worktree whose folder is gone, here and on origin`);
      check(has(rep.kept, (k) => k.task === 'fresh' && k.why.includes('not merged')) && !has(rep.deleted, (d) => d.branch === `wt/${srun}/fresh`), `sweep${label}: keeps a live run's fresh worktree and its branch, whose tip is still its start ref (${JSON.stringify(rep.kept)})`);
      check(has(rep.kept, (k) => k.task === 'held' && k.why.includes('claimed by agent-held')) && has(rep.kept, (k) => k.task === 'open' && k.why.includes('not merged')), `sweep${label}: keeps a claimed worktree and an unmerged one, with the reasons`);
      check(has(rep.kept, (k) => k.worktree && same(k.worktree, swStray) && k.why.includes('did not make it')), `sweep${label}: only reports a worktree it did not make`);
      const del = (b, where) => has(rep.deleted, (d) => d.branch === b && d.where === where);
      check(['local', 'origin'].every((w) => del('feature/squashed', w) && del('feature/pr', w) && del(`wt/${srun}/done`, w) && has(rep.deleted, (x) => x.branch === `wt/${srun}/far` && x.where === w && same(x.repo, sw2))), `sweep${label}: deletes merged and superseded branches here and on origin (${JSON.stringify(rep.deleted)})`);
      check(del('feature/base', 'local') && has(rep.kept, (k) => k.branch === 'feature/base' && k.where === 'origin' && k.why.includes('base of open PR #9')), `sweep${label}: keeps the base of an open PR on origin`);
      check(has(rep.kept, (k) => k.branch === 'feature/head' && k.where === 'origin' && k.why.includes('head of open PR #11')), `sweep${label}: keeps the head of an open PR on origin`);
      check(has(rep.kept, (k) => k.branch === 'chore/ghdown' && k.where === 'origin' && k.why.includes('could not check its open PRs')), `sweep${label}: keeps a branch on origin when its open PRs cannot be listed`);
      check(has(rep.kept, (k) => k.branch === 'wt/stray' && k.where === 'origin' && k.why.includes('checked out in')), `sweep${label}: keeps a branch a worktree has checked out, here and on origin`);
      check(!has(rep.deleted, (d) => ['fix/extra', 'wt/stray', `wt/${srun}/open`, `wt/${srun}/held`].includes(d.branch)), `sweep${label}: deletes no unmerged or checked-out branch`);
    };
    setIo(sweepGh);
    let r = wtS('sweep', '--dry-run');
    check(r.status === 0 && r.json && r.json.dryRun === true, `sweep --dry-run reports (${r.err.slice(0, 300)})`);
    judge(r.json, ' --dry-run');
    const dry = r.json;
    check(fs.existsSync(dirDone) && fs.existsSync(dirFar) && g(sw, 'branch', '--list', 'feature/squashed') !== '' && lsRemote(sw).includes('feature/pr') && !has(ghCalls(), (c) => c[1] === 'close'), 'sweep --dry-run acts on nothing');
    r = wtS('sweep');
    check(r.status === 0 && r.json && r.json.dryRun === false, `sweep reports (${r.err.slice(0, 300)})`);
    judge(r.json, '');
    // The same report, but for the claim's age, which moves on between the two runs.
    const plain = (rep) => JSON.stringify({ ...rep, dryRun: null }).replace(CLAIM_AGE, 'was N s ago');
    check(plain(dry) === plain(r.json), 'sweep: the dry run printed the same report');
    const closes = ghCalls().filter((c) => c[1] === 'close');
    check(closes.length === 1 && closes[0][2] === '5' && closes[0].includes('Everything on feature/pr is already on main; closed by worktree.js sweep.') && !closes[0].includes('--delete-branch'), `sweep: closes the PR with a comment, never --delete-branch (${JSON.stringify(closes)})`);
    const localNow = g(sw, 'branch', '--list');
    const remoteNow = lsRemote(sw);
    check(!fs.existsSync(dirDone) && !fs.existsSync(dirFar) && fs.existsSync(dirOpen) && fs.existsSync(dirHeld) && fs.existsSync(swStray), 'sweep: the merged worktree is gone, the others stay');
    check(fs.existsSync(dirFresh) && g(sw, 'branch', '--list', `wt/${srun}/fresh`) !== '' && wtS('list', srun).json[0].tasks.fresh.status === 'active', 'sweep: the fresh worktree, its branch and its place in the run stay');
    check(!/feature\/squashed|feature\/pr|feature\/base/.test(localNow) && /fix\/extra/.test(localNow) && !/feature\/squashed|feature\/pr/.test(remoteNow) && /feature\/base/.test(remoteNow) && /fix\/extra/.test(remoteNow) && /feature\/head/.test(remoteNow) && /chore\/ghdown/.test(remoteNow) && /wt\/stray/.test(remoteNow), `sweep: the branches it judged gone are gone, the rest stay (${localNow} | ${remoteNow})`);
    check(!fs.existsSync(orphanLinks) && fs.readFileSync(path.join(pkg, 'index.js'), 'utf8') === 'the real package\n', 'sweep: the orphaned folder is gone, and the package its junction pointed to is untouched');
    check(fs.existsSync(path.join(orphanFile, 'notes.txt')) && fs.existsSync(orphanLive), "sweep: a real file in an orphaned folder, and a live run's folder, stay");
    check(!g(sw, 'worktree', 'list', '--porcelain').includes(`${grun}-lane`) && wtS('list', grun).json[0].tasks.lane.status === 'removed' && !localNow.includes(`wt/${grun}/lane`), 'sweep: git forgot the worktree whose folder was gone, the run records it removed, and its branch went');

  },

  // ---- sweep, edge cases: git cannot list or forget a worktree, an unreadable folder, deep paths ----
  // Each needs a run or two at most, so they get a small repo of their own: every pass of the sweep
  // above judges a dozen branches.
  async sweepedges() {
    const { work: sw } = makeRepo('swe', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    g(sw, 'checkout', '-q', '-b', 'dev-branch');
    g(sw, 'push', '-q', '-u', 'origin', 'dev-branch');
    const wtS = (...args) => wtIn(sw, ...args);
    const has = (list, pred) => list.some(pred);
    const sweepGh = {};
    const pkg = path.join(tmp, 'swe-pkg');
    fs.mkdirSync(pkg);
    write(pkg, 'index.js', 'the real package\n');
    // A run folder git does not list, holding only an empty folder: an orphan once git can list.
    fs.mkdirSync(path.join(sw, 'agent-worktrees', 'old-run-a', 'node_modules', 'empty'), { recursive: true });
    // git cannot list the worktrees: every run folder would read as orphaned, live ones included, so
    // the orphan step is skipped and says why.
    setIo(sweepGh, { worktreeListFails: true });
    let r = wtS('sweep', '--dry-run');
    check(r.status === 0 && r.json && !has(r.json.removed, (x) => x.orphan) && has(r.json.kept, (k) => k.why === 'the worktrees could not be listed'), `sweep: when git cannot list the worktrees, no run folder counts as orphaned (${JSON.stringify(r.json && r.json.removed)} ${r.err.slice(0, 200)})`);
    setIo(sweepGh);

    // A folder gone, but git still listing it after the prune (2026-10-20 review): the task is not
    // recorded removed, and the report says the prune is repo-wide.
    const prun = wtS('new-run', 'pinned').json.run;
    wtS('add', prun, 'lane');
    fs.rmSync(path.join(sw, 'agent-worktrees', `${prun}-lane`), { recursive: true, force: true });
    setIo(sweepGh, { worktreeListPinned: true });
    r = wtS('sweep');
    check(r.status === 0 && r.json && has(r.json.kept, (k) => k.run === prun && k.task === 'lane' && k.why.includes('still lists it')) && !has(r.json.removed, (x) => x.run === prun) && wtS('list', prun).json[0].tasks.lane.status === 'active', `sweep: a worktree git still lists after the prune is kept, never recorded removed (${JSON.stringify(r.json && r.json.kept)} ${r.err.slice(0, 200)})`);
    check(/repo-wide/.test(r.json.note || ''), `sweep: the report says the prune is repo-wide (${r.json.note})`);
    setIo(sweepGh);

    // Only a folder the file system reports missing counts as gone (2026-10-21 review): one it
    // refuses to read (EACCES) is no missing folder, though existsSync reads false on it.
    {
      const wtMod = require(path.join(SCRIPT_DIR, 'worktree.js'));
      const realStat = wtMod.io.stat;
      const failWith = (code) => () => {
        throw Object.assign(new Error(code), { code });
      };
      try {
        wtMod.io.stat = failWith('EACCES');
        check(wtMod.folderMissing(path.join(tmp, 'no-such-folder')) === false, 'folderMissing: a folder the file system refuses to read (EACCES) is not missing');
        wtMod.io.stat = failWith('EPERM');
        check(wtMod.folderMissing(path.join(tmp, 'no-such-folder')) === false, 'folderMissing: ...nor one it forbids (EPERM)');
        wtMod.io.stat = failWith('ENOENT');
        check(wtMod.folderMissing(tmp) === true, 'folderMissing: ENOENT is missing');
        wtMod.io.stat = failWith('ENOTDIR');
        check(wtMod.folderMissing(tmp) === true, 'folderMissing: ...and so is ENOTDIR');
        wtMod.io.stat = realStat;
        check(wtMod.folderMissing(tmp) === false && wtMod.folderMissing(path.join(tmp, 'no-such-folder')) === true, 'folderMissing: the real file system');
      } finally {
        wtMod.io.stat = realStat;
      }
      const erun = wtS('new-run', 'eacces').json.run;
      wtS('add', erun, 'lane');
      const dirE = path.join(sw, 'agent-worktrees', `${erun}-lane`);
      fs.rmSync(dirE, { recursive: true, force: true }); // existsSync reads false, as on an unreadable one
      setIo(sweepGh, { statEacces: [path.basename(dirE)] });
      r = wtS('sweep', '--dry-run');
      check(r.status === 0 && r.json && !has(r.json.removed, (x) => x.gone && x.run === erun), `sweep: a run worktree whose folder cannot be read is not taken for gone (${JSON.stringify(r.json && r.json.removed)} ${r.err.slice(0, 200)})`);
      setIo(sweepGh);
      r = wtS('sweep', '--dry-run');
      check(r.status === 0 && r.json && has(r.json.removed, (x) => x.gone && x.run === erun), `sweep: ...while the same folder reported missing is (${JSON.stringify(r.json && r.json.removed)})`);
      wtS('remove', erun, 'lane');
    }

    // remove: deep paths (a run's node_modules) under core.longpaths, and a removal git fails partway.
    const drun = wtS('new-run', 'deep').json.run;
    const deepLane = (name) => {
      wtS('add', drun, name);
      const d = path.join(sw, 'agent-worktrees', `${drun}-${name}`);
      fs.mkdirSync(path.join(d, 'node_modules'), { recursive: true });
      fs.symlinkSync(pkg, path.join(d, 'node_modules', 'pkg'), process.platform === 'win32' ? 'junction' : 'dir');
      return d;
    };
    g(sw, 'config', 'core.longpaths', 'false'); // the developer's own setting: remove turns it on itself
    const dirDeep = deepLane('deep');
    let deep = path.join(dirDeep, 'node_modules', 'deep');
    while (deep.length < 300) deep = path.join(deep, 'abcdefghij');
    fs.mkdirSync(deep, { recursive: true });
    write(deep, 'f.txt', 'x');
    const trace = path.join(tmp, 'trace2.txt');
    r = parse(spawnSync(process.execPath, [HARNESS, 'remove', drun, 'deep', '--keep-branch'], { cwd: sw, encoding: 'utf8', env: { ...harnessEnv(sw), GIT_TRACE2: trace }, timeout: 120000 }));
    const traced = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8') : '';
    check(r.status === 0 && !fs.existsSync(dirDeep) && /-c core\.longpaths=true worktree remove/.test(traced), `remove: git removes a worktree with core.longpaths on (${r.err.slice(0, 300)})`);
    check(process.platform !== 'win32' || !r.json.gitFailed, `remove: ...so a path past 260 characters goes on Windows too (${JSON.stringify(r.json)})`);
    check(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8') === 'the real package\n', "remove: ...and the junction's package is untouched");
    // A read-only folder git cannot empty: it drops the worktree, fails, and leaves the folder.
    const dirRo = deepLane('ro');
    const ro = path.join(dirRo, 'node_modules', 'ro');
    fs.mkdirSync(ro);
    write(ro, 'f.txt', 'x');
    fs.chmodSync(path.join(ro, 'f.txt'), 0o444);
    fs.chmodSync(ro, 0o555);
    // Root (a repo's CI container) can write through the modes, so git does not fail there.
    let blocked = true;
    try { fs.accessSync(path.join(ro, 'f.txt'), fs.constants.W_OK); blocked = false; } catch { /* read-only, as intended */ }
    r = wtS('remove', drun, 'ro', '--keep-branch');
    check(r.status === 0 && (r.json.gitFailed || !blocked) && !r.json.leftover && !fs.existsSync(dirRo) && wtS('list', drun).json[0].tasks.ro.status === 'removed', `remove: a worktree git let go of partway is deleted all the same, and recorded removed (${r.out.slice(0, 300)}${r.err.slice(0, 300)})`);
    check(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8') === 'the real package\n', "remove: ...links still deleted as links, never followed");
  },

  // ---- The working style's combined branch: made from the base, landed on, swept after the merge -------
  async combined() {
    const { origin, work } = makeRepo('cmb', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    const wt = (...args) => wtIn(work, ...args);
    const onOrigin = (b) => g(work, 'ls-remote', 'origin', `refs/heads/${b}`).split(/\s+/)[0];
    // origin's main moved on (a teammate's merge), fetched but not pulled; the main checkout stays on main.
    const mate = path.join(tmp, 'cmb-mate');
    g(tmp, 'clone', '-q', origin, mate);
    write(mate, 'mate.txt', 'mate\n');
    commitAll(mate, 'a merge on main');
    g(mate, 'push', '-q', 'origin', 'main');
    g(work, 'fetch', '-q', 'origin');
    const baseTip = g(work, 'rev-parse', 'origin/main');
    let r = wt('new-run', 'cmb');
    const run = r.json.run;
    const W = `wt/${run}/pr`;
    check(r.status === 0 && r.json.destination === W && g(work, 'branch', '--list', W) === '', `new-run from the base names the run's combined branch, made once a task needs it (${r.out}${r.err})`);
    r = wt('add', run, 'api');
    check(r.status === 0 && r.json.into === W && g(work, 'rev-parse', W) === baseTip && r.json.fromSha === baseTip && g(work, 'rev-parse', 'main') !== baseTip, `add creates the combined branch from origin's base, and its task starts there (${JSON.stringify(r).slice(0, 300)})`);
    wt('add', run, 'ui');
    check(g(work, 'rev-parse', W) === baseTip && g(work, 'rev-parse', '--abbrev-ref', 'HEAD') === 'main', '...once: a second add leaves it where it is, and the main checkout stays on its base');
    const dirApi = path.join(work, 'agent-worktrees', `${run}-api`);
    const dirUi = path.join(work, 'agent-worktrees', `${run}-ui`);
    commitIn(dirApi, 'api.txt', `wt/${run}/api`);
    commitIn(dirUi, 'ui.txt', `wt/${run}/ui`);
    // Before its first landing the combined branch sits at the base's tip, which reads as merged: the
    // sweep keeps it while its run has worktrees here.
    r = wt('sweep', '--dry-run');
    check(r.status === 0 && r.json.kept.some((k) => k.branch === W && k.why.includes('combined branch')) && !r.json.deleted.some((d) => d.branch === W), `the sweep keeps a live run's combined branch, though it reads as merged (${JSON.stringify(r.json && r.json.kept)}${r.err.slice(0, 200)})`);

    // The build: an integration worktree merges both lanes, and land moves the combined branch there.
    wt('add', run, 'int-1');
    const dirInt = path.join(work, 'agent-worktrees', `${run}-int-1`);
    g(dirInt, 'merge', '-q', '--no-ff', '-m', 'merge api', `wt/${run}/api`);
    g(dirInt, 'merge', '-q', '--no-ff', '-m', 'merge ui', `wt/${run}/ui`);
    const intHead = g(dirInt, 'rev-parse', 'HEAD');
    const lane = (id, dir) => ({ state: 'READY', headSha: g(dir, 'rev-parse', 'HEAD'), verified: true, checksRun: [], unresolved: [], prFragment: id, branch: `wt/${run}/${id}` });
    const out = path.join(tmp, 'cmb.output');
    const integration = { branch: `wt/${run}/int-1`, into: W, headSha: intHead, verified: true, merged: ['api', 'ui'], checksRun: [], why: '' };
    fs.writeFileSync(out, JSON.stringify({ result: { mode: 'build', tasks: { api: lane('api', dirApi), ui: lane('ui', dirUi) }, integration, stack: null, handBacks: [], capsHit: [] } }));
    r = wt('land', run, '--result', out);
    check(r.status === 0 && r.json.landed[0].branch === W && r.json.landed[0].pushed === true && g(work, 'rev-parse', W) === intHead && onOrigin(W) === intHead, `land moves the combined branch to the verified head and creates it on origin (${r.out.slice(0, 300)}${r.err})`);
    check(r.json.cleanup.removed.length === 0 && [dirApi, dirUi, dirInt].every((d) => fs.existsSync(d)), `...and removes no worktree: nothing is on the base until the PR merges (${JSON.stringify(r.json.cleanup).slice(0, 300)})`);
    // A second wave: a new lane, integrated on top of the combined branch, which already holds api.
    // The developer holds api meanwhile: its work is in the head though this wave never merged it.
    wt('add', run, 'docs');
    const dirDocs = path.join(work, 'agent-worktrees', `${run}-docs`);
    commitIn(dirDocs, 'docs.txt', `wt/${run}/docs`);
    wt('add', run, 'int-2');
    const dirInt2 = path.join(work, 'agent-worktrees', `${run}-int-2`);
    g(dirInt2, 'merge', '-q', '--no-ff', '-m', 'merge docs', `wt/${run}/docs`);
    const int2Head = g(dirInt2, 'rev-parse', 'HEAD');
    fs.writeFileSync(out, JSON.stringify({ result: { mode: 'build', tasks: { docs: lane('docs', dirDocs) }, integration: { ...integration, branch: `wt/${run}/int-2`, headSha: int2Head, merged: ['docs'] }, stack: null, handBacks: [], capsHit: [] } }));
    const apiLanded = g(dirApi, 'rev-parse', 'HEAD');
    check(readJson(path.join(work, '.git', 'agent-runs', `${run}.json`)).tasks.api.landedSha === apiLanded, 'land records the tip each member landed at');
    wt('mark', run, 'hold', '--task', 'api');
    const refusesApi = (label) => {
      r = wt('land', run, '--result', out);
      check(r.status !== 0 && r.err.includes('api is held') && r.err.includes('rebuilt without it') && g(work, 'rev-parse', W) === intHead && onOrigin(W) === intHead, `land refuses a head that holds a held earlier wave's work, though this wave never merged it, ${label} (${r.err})`);
    };
    refusesApi('as it landed');
    // api's branch moves on after its landing: its new tip is in no head, but the tip that landed is.
    write(dirApi, 'api-more.txt', 'more\n');
    commitAll(dirApi, 'api, more');
    refusesApi('after its branch moved on');
    // ...or is rebased: the landed commit is not even on the branch any more.
    g(dirApi, 'reset', '-q', '--hard', 'HEAD~2');
    write(dirApi, 'api.txt', 'api, rebased\n');
    commitAll(dirApi, 'api, rebased');
    refusesApi('after its branch was rebased');
    g(dirApi, 'reset', '-q', '--hard', apiLanded);
    wt('mark', run, 'hold', '--task', 'api', '--end');
    r = wt('land', run, '--result', out);
    check(r.status === 0 && g(work, 'rev-parse', W) === int2Head && onOrigin(W) === int2Head, `...and lands it once the hold is released (${r.out.slice(0, 200)}${r.err})`);

    // The PR merges (the merge, pushed, as GitHub leaves it); the post-merge sync fast-forwards the
    // base, then sweeps.
    g(mate, 'fetch', '-q', 'origin');
    g(mate, 'merge', '-q', '--no-ff', '-m', 'Merge pull request #1', `origin/${W}`);
    g(mate, 'push', '-q', 'origin', 'main');
    g(work, 'pull', '-q', '--ff-only', 'origin', 'main');
    r = wt('sweep');
    check(r.status === 0 && ['api', 'ui', 'int-1'].every((task) => r.json.removed.some((x) => x.run === run && x.task === task)) && ![dirApi, dirUi, dirInt].some((d) => fs.existsSync(d)), `after the merge, the sweep removes every worktree of the run (${JSON.stringify(r.json && r.json.removed)}${r.err.slice(0, 200)})`);
    const branches = [W, `wt/${run}/api`, `wt/${run}/ui`, `wt/${run}/int-1`];
    check(branches.every((b) => g(work, 'branch', '--list', b) === '' && !lsRemote(work).includes(b)), `...and deletes the combined branch and every task branch, here and on origin (${g(work, 'branch', '--list')} | ${lsRemote(work)})`);
    check(g(work, 'rev-parse', '--abbrev-ref', 'HEAD') === 'main' && g(work, 'rev-parse', 'main') === g(work, 'rev-parse', 'origin/main'), '...leaving the main checkout on its base, level with origin');
  },

  // ---- Other agents' worktrees (the Agent tool's, Claude Code's own, a workflow's): swept once merged ---
  async foreign() {
    const { work } = makeRepo('frn', { schemaVersion: 1, branches: { production: 'main', integration: null } });
    const wt = (...args) => wtIn(work, ...args);
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    const pkg = path.join(tmp, 'frn-pkg');
    fs.mkdirSync(pkg);
    write(pkg, 'index.js', 'the real package\n');
    // A worktree in no run, as the Agent tool makes one: its own branch, a commit, pushed, then merged
    // into main (unless `merge` is false), and locked by its maker when `lock` gives a reason.
    const agentTree = (where, branch, { lock = null, merge = true } = {}) => {
      const d = path.resolve(work, where);
      g(work, 'worktree', 'add', '-q', '-b', branch, d);
      write(d, `${path.basename(d)}.txt`, `${branch}\n`);
      commitAll(d, branch);
      g(d, 'push', '-q', '-u', 'origin', branch);
      if (merge) g(work, 'merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);
      if (lock) g(work, 'worktree', 'lock', '--reason', lock, d);
      return d;
    };
    // Merged and clean; its Claude Code session is gone; it holds only rebuildable ignored files (a
    // junction in node_modules) and a copy of the main checkout's .env.
    const dirA = agentTree('.claude/worktrees/agent-a1', 'worktree-agent-a1', { lock: `claude agent agent-a1 (pid ${dead})` });
    fs.mkdirSync(path.join(dirA, 'node_modules'));
    fs.symlinkSync(pkg, path.join(dirA, 'node_modules', 'pkg'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.copyFileSync(path.join(work, '.env'), path.join(dirA, '.env'));
    const dirB = agentTree('agent-worktrees/agent-b2', 'claude/b2', { merge: false });
    const dirC = agentTree('.claude/worktrees/agent-c3', 'worktree-agent-c3');
    write(dirC, 'wip.txt', 'not committed\n');
    const dirD = agentTree('.claude/worktrees/agent-d4', 'worktree-agent-d4');
    fs.mkdirSync(path.join(dirD, 'data'));
    write(path.join(dirD, 'data'), 'notes.json', '{"made":"by the agent"}');
    const dirE = agentTree('.claude/worktrees/agent-e5', 'worktree-agent-e5', { lock: `claude agent agent-e5 (pid ${process.pid} start 1)` });
    const dirF = agentTree('agent-worktrees/other-f6', 'wt/other-f6', { lock: 'kept for a reason' });
    const dirG = agentTree('.claude/worktrees/agent-g7', 'worktree-agent-g7');
    require(path.join(LIB, 'claim.js')).writeClaim(g(dirG, 'rev-parse', '--absolute-git-dir'), 'agent-g7');
    const outside = agentTree(path.join(tmp, 'frn-outside'), 'worktree-outside');
    g(work, 'push', '-q', 'origin', 'main');
    const ends = (x, d) => typeof x.worktree === 'string' && x.worktree.toLowerCase().endsWith(posix(path.relative(path.dirname(path.dirname(d)), d)).toLowerCase());
    const judge = (rep, label) => {
      const foreign = rep.removed.filter((x) => x.foreign);
      check(foreign.length === 1 && ends(foreign[0], dirA), `sweep${label}: removes an agent's merged, clean worktree whose Claude Code session is gone (${JSON.stringify(rep.removed)})`);
      check(['local', 'origin'].every((w) => rep.deleted.some((d) => d.branch === 'worktree-agent-a1' && d.where === w)), `sweep${label}: ...and deletes its branch here and on origin (${JSON.stringify(rep.deleted)})`);
      const why = (d) => (rep.kept.find((k) => ends(k, d)) || { why: '' }).why;
      check(why(dirB).includes('not merged'), `sweep${label}: keeps an agent's worktree whose work is not merged (${why(dirB)})`);
      check(why(dirC).includes('uncommitted'), `sweep${label}: ...one with uncommitted changes (${why(dirC)})`);
      check(why(dirD).includes('notes.json'), `sweep${label}: ...one holding an ignored file worth keeping, named (${why(dirD)})`);
      check(why(dirE).includes(`pid ${process.pid}`) && why(dirE).includes('still running'), `sweep${label}: ...one a running Claude Code session has locked (${why(dirE)})`);
      check(why(dirF).includes('kept for a reason'), `sweep${label}: ...one locked by anything else (${why(dirF)})`);
      check(why(dirG).includes('claimed by agent-g7'), `sweep${label}: ...one an agent's fresh claim holds (${why(dirG)})`);
      check(why(outside).includes('did not make it'), `sweep${label}: ...and only reports one outside agent-worktrees/ and .claude/worktrees/ (${why(outside)})`);
      check(!rep.deleted.some((d) => ['claude/b2', 'worktree-agent-c3', 'worktree-agent-d4', 'worktree-agent-e5', 'wt/other-f6', 'worktree-agent-g7', 'worktree-outside'].includes(d.branch)), `sweep${label}: deletes no branch a kept worktree has out (${JSON.stringify(rep.deleted)})`);
    };
    let r = wt('sweep', '--dry-run');
    check(r.status === 0 && r.json && r.json.dryRun === true, `sweep --dry-run reports (${r.err.slice(0, 300)})`);
    judge(r.json, ' --dry-run');
    const dry = r.json;
    check(fs.existsSync(dirA) && g(work, 'branch', '--list', 'worktree-agent-a1') !== '' && lsRemote(work).includes('worktree-agent-a1'), 'sweep --dry-run removes and deletes nothing');
    r = wt('sweep');
    check(r.status === 0 && r.json && r.json.dryRun === false, `sweep reports (${r.err.slice(0, 300)})`);
    judge(r.json, '');
    // The same report, but for the claim's age, which moves on between the two runs.
    const plain = (rep) => JSON.stringify({ ...rep, dryRun: null }).replace(CLAIM_AGE, 'was N s ago');
    check(plain(dry) === plain(r.json), 'sweep: the dry run printed the same report');
    check(!fs.existsSync(dirA) && g(work, 'branch', '--list', 'worktree-agent-a1') === '' && !lsRemote(work).includes('worktree-agent-a1'), "sweep: the agent's merged worktree and its branch are gone, here and on origin");
    check(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8') === 'the real package\n', "sweep: ...and the package its junction pointed to is untouched");
    check([dirB, dirC, dirD, dirE, dirF, dirG, outside].every((d) => fs.existsSync(d)) && fs.existsSync(path.join(dirD, 'data', 'notes.json')), 'sweep: every other worktree stays, with its files');
  },
};

// Every part at once (or just the named ones), each in its own process; the first failure stops the rest.
async function all(names = Object.keys(PARTS), tag = '') {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'worktree-js-'));
  const kids = names.map((name) => {
    const p = spawn(process.execPath, [__filename], { env: { ...process.env, WORKTREE_TEST_PART: name, WORKTREE_TEST_TMP: base }, windowsHide: true });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    return { name, p, done: new Promise((resolve) => p.on('close', (code) => resolve({ name, code, out: () => out }))) };
  });
  const pending = new Map(kids.map((k) => [k.name, k]));
  const passed = [];
  let failed = null;
  while (pending.size && !failed) {
    const res = await Promise.race([...pending.values()].map((k) => k.done));
    pending.delete(res.name);
    if (res.code === 0) passed.push(res);
    else failed = res;
  }
  for (const k of pending.values()) k.p.kill();
  await Promise.all([...pending.values()].map((k) => k.done));
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // a lingering Windows handle; the OS cleans its temp dir
  }
  if (failed) {
    process.stderr.write(`worktree: part "${failed.name}" failed\n${failed.out()}\n`);
    process.exit(1);
  }
  const counts = passed.map((res) => /(\d+)\/(\d+) cases passed/.exec(res.out()) || [0, 0, 0]);
  console.log(`worktree: ${counts.reduce((a, c) => a + Number(c[1]), 0)}/${counts.reduce((a, c) => a + Number(c[2]), 0)} cases passed${tag}`);
}

// `node worktree.test.js <part>` runs one part alone (test/mutation.test.js aims each case at its own).
// ponytail: CI_WORKTREE_PARTS=a,b runs only those parts, in parallel like all(); a repo's PR CI uses it
// to keep a slice of this suite, and its main-push CI runs them all.
(async () => {
  const part = process.env.WORKTREE_TEST_PART || process.argv[2];
  if (!part) {
    const names = [...new Set((process.env.CI_WORKTREE_PARTS || '').split(',').map((s) => s.trim()).filter(Boolean))];
    const unknown = names.find((n) => !Object.prototype.hasOwnProperty.call(PARTS, n));
    if (unknown) throw new Error(`CI_WORKTREE_PARTS: no part "${unknown}" (parts: ${Object.keys(PARTS).join(', ')})`);
    return names.length ? all(names, ' (CI subset)') : all();
  }
  if (!PARTS[part]) throw new Error(`no part "${part}"`);
  setUp(fs.mkdtempSync(path.join(process.env.WORKTREE_TEST_TMP || os.tmpdir(), `${part}-`)));
  try {
    await PARTS[part]();
  } finally {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // a lingering Windows handle; the OS cleans its temp dir
    }
  }
  console.log(`worktree (${part}): ${pass}/${total} cases passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
