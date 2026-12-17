#!/usr/bin/env node
// Worktrees for an orchestrated run, in every tool (see the orchestrate skill). The ORCHESTRATOR runs
// this from the main checkout of the repo it started in; each lead only works inside its printed path,
// which may be in another repo (--repo). Vendored by Marshal's sync.js; change it upstream.
//
//   node .claude/scripts/worktree.js new-run <slug> [--into <branch>] [--style working|per-task] [--ceiling <minutes>] [--about "<the tasks, in plain words>"]
//   node .claude/scripts/worktree.js add <run> <task> [--repo <path>] [--from <ref>] [--into <branch>] [--branch <name>]
//   node .claude/scripts/worktree.js remove <run> <task> [--keep-branch]
//   node .claude/scripts/worktree.js release <run> <task>     drop the claim of a lead that was stopped
//   node .claude/scripts/worktree.js release --worktree <path> [--stopped]   the same, for a worktree outside a run
//   node .claude/scripts/worktree.js cleanup [<run>]          remove every task whose work is merged
//   node .claude/scripts/worktree.js sweep [--dry-run]        clear out superseded PRs, merged branches and agents' worktrees
//   node .claude/scripts/worktree.js level [--branch <W>] [--to <ref>]   bring a long-lived branch level with its base
//   node .claude/scripts/worktree.js suite [--max-wait <s>] -- <command> [args...]   one heavy test suite at a time on this machine
//   node .claude/scripts/worktree.js mark <run> <phase> [--end] [--task <id>] [--workflow <runId>] [--ready <file>]
//   node .claude/scripts/worktree.js result <workflow output file> [--task <id>[,<id>...]] [--reports] [--save <run>]
//   node .claude/scripts/worktree.js progress <wf_id or workflow folder>   each agent's pass: label, phase, times, done
//   node .claude/scripts/worktree.js land <run> --result <saved result or workflow output file>
//   node .claude/scripts/worktree.js approval <plan file>    the sha256 an orchestrated build carries
//   node .claude/scripts/worktree.js list [<run>]              runs, with each phase's minutes
//
// Styles (`git config --global agent.branchStyle`, or --style; working when neither is set): `working`
// puts each task on `wt/<run>/<task>` and merges it into the run's combined branch W, `wt/<run>/pr`,
// which `add` creates from the base on the spot and which ships as one PR; `per-task` puts each task
// on its own short-lived branch (--branch feature/..., fix/... or chore/...) with its own PR.
//
// Layout: worktree `<repo>/agent-worktrees/<run>-<task>`, kept out of git by the line
// `/agent-worktrees/` that `add` writes once into the clone's own `info/exclude` (local, so nothing is
// committed); a plain directory name, since Jest skips dot-prefixed directories and so found no tests
// in the old `.claude/worktrees/`. The run manifest sits at
// `$(git rev-parse --git-common-dir)/agent-runs/<run>.json` of the repo the run started in, so every
// worktree of that repository sees the same one and nothing of it is ever committed. Each task records
// its own repo, so one run can span several. Beside it, `<run>.workflow.js` is the run's own copy of
// .claude/workflows/orchestrate-run.js, whose meta names the run and its tasks (`--about`), so the
// workflow list shows which run is which; the git-policy guard accepts it only while everything but
// that name and description is the synced script, byte for byte.
//
// The manifest is a plain file any agent can edit, so nothing here TRUSTS it to decide what may be
// deleted: a worktree is removed only if it sits under that repo's agent-worktrees/ and carries the
// lock this script set, and a branch is deleted only if it has a temp prefix and lib/merged.js proves
// its work merged into a lasting branch, or superseded by one (and, on origin, that the live tip is
// merged, that every commit the branch carries is the developer's, and that no open PR is based on it
// or comes from it). Every subcommand prints its usage and exits 2 on --help or an unknown option.
//
// `remove` is also where the 2026-09-30 data loss is prevented: it refuses while the worktree holds
// gitignored files that are neither rebuildable nor already copied to the same paths in that repo's
// main checkout, or uncommitted work. It also refuses while a lead's claim on the worktree is fresh
// (lib/claim.js; `release` drops it once that lead is stopped), and when the worktree's HEAD is not
// the task's branch, unless that HEAD is a detached commit some surviving branch already holds. It
// never passes --force. `cleanup` and `sweep` remove only through it.
//
// `sweep` is the unasked cleanup after a merge: it closes the developer's own PRs whose short-lived
// head is already on its base, deletes short-lived branches proven merged or superseded (by the same
// rules as `remove`; a run's combined branch once none of its worktrees is left), removes the run
// worktrees whose work is merged (a run's task whose branch is still at its start ref has no work
// of its own, so it counts as merged only through a merged PR), and any other agent's worktree under
// agent-worktrees/ or .claude/worktrees/ that passes the same checks; it reports everything else.
// `level` moves a long-lived branch W (named, or checked out) to its base's tip: a fast-forward, or a
// force push with a lease when nothing on W would be lost and every dropped commit is the developer's
// own. With the main checkout on its base, as the working style keeps it, there is nothing to level.
// `suite` runs a heavy test command once no other suite on this machine holds the lock.
//
// The run's record: `result` reads a finished workflow's output (the run's tasks, what is left
// unresolved, the hand-backs) and `--save` keeps it under the run, before any relaunch, which is
// where `--reports` and `land` take it from; `--reports` with `--save` prints the saved entries of
// that result's workflow's lanes only (after a fix run, the lanes of the build it fixed), or of the
// tasks `--task` names. `progress` reads a running workflow's journal and agent transcripts. `land`
// moves the combined branch to the verified head of a build's result only (or pushes each verified
// per-task branch), in that branch's own repo, records the landed tree, releases the claims of the
// result's tasks and removes their merged worktrees (never a sweep). A task the developer holds (`mark
// <run> hold --task <id>`, until the same with `--end`) never lands: `land` refuses an integration
// that merged it, and keeps its per-task branch back.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { loadRepoConfig, isTempBranch } = require('../hooks/lib/repo-config.js');
const { ignoredAtRisk } = require('../hooks/lib/worktree-files.js');
const merged = require('../hooks/lib/merged.js');
const claim = require('../hooks/lib/claim.js');

const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const STYLES = ['working', 'per-task'];
const WORKTREES = 'agent-worktrees';
const EXCLUDE_LINE = `/${WORKTREES}/`;
// Where agents leave worktrees worktree.js did not make (the Agent tool's isolation, Claude Code's
// own, a workflow's), which the sweep clears once merged.
const AGENT_HOMES = [WORKTREES, path.join('.claude', 'worktrees')];
// The working style's one branch per run and repo, which its PR ships.
const combinedBranch = (run) => `wt/${run}/pr`;

// The caller's environment never picks the repository. An inherited GIT_DIR (a git hook sets one)
// would point `branch -D` and `push origin --delete` at another repository, and config injected
// through the environment can redirect `origin`. So every git call this script makes, its
// libraries' included, runs without the variables git itself clears before working in another
// repository (`git rev-parse --local-env-vars`), GIT_NAMESPACE, or the GIT_CONFIG_KEY_n and
// GIT_CONFIG_VALUE_n pairs. The developer's own setup stays: GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM,
// SSH and askpass.
const REPO_LOCAL_ENV = /^GIT_(?:DIR|WORK_TREE|IMPLICIT_WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|GRAFT_FILE|SHALLOW_FILE|NO_REPLACE_OBJECTS|REPLACE_REF_BASE|PREFIX|CONFIG|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i;
for (const k of Object.keys(process.env)) if (REPO_LOCAL_ENV.test(k)) delete process.env[k];

// What this script reaches besides git, in one place, so its test suite can stand in for GitHub and
// keep its suite lock to itself.
const io = {
  // In a Claude Code cloud session GitHub's GraphQL is closed: `gh pr list/view/close` go over REST
  // there (hooks/lib/gh-rest.js); anywhere else, gh itself.
  gh: (args, cwd) => {
    const run = (a) => execFileSync('gh', a, { cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
    let wrapped = run;
    try {
      wrapped = require('../hooks/lib/gh-rest.js').wrapSync(run);
    } catch {
      // no translation: gh as it is
    }
    return String(wrapped(args)).trim();
  },
  suiteLock: path.join(os.tmpdir(), 'agent-tooling-suite.lock'),
  heartbeatMs: 30000,
  pollMs: 1000,
  runSuffix: () => crypto.randomBytes(2).toString('hex'),
  holdMs: 0, // how long a manifest update holds its lock after reading: the tests widen it so parallel writers meet
  // Where Claude Code keeps each session's transcripts, workflow journals included.
  claudeProjects: path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects'),
  // git's list of a repository's worktrees (null when git fails): the tests stand in a failing one.
  worktreeList: (top) => tryGit(['worktree', 'list', '--porcelain'], top),
  // A folder's stat: the tests stand in one the file system refuses to read (EACCES).
  stat: (p) => fs.statSync(p),
};

// A refusal: printed and exit 1 from the command line, a "waiting" or "kept" line inside cleanup and
// the sweep.
class Refusal extends Error {}
const refuse = (msg) => {
  throw new Refusal(msg);
};
function git(args, cwd, opts = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts }).trim();
}
function tryGit(args, cwd) {
  try {
    return git(args, cwd);
  } catch {
    return null;
  }
}
const firstLine = (e) => String((e && (e.stderr || e.message)) || e).trim().split('\n')[0].slice(0, 160);
const posix = (p) => p.split(path.sep).join('/');
const short = (sha) => (sha ? String(sha).slice(0, 12) : 'none');
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
// The same place, however it is spelled (a short 8.3 temp path on Windows, slashes, case).
const samePath = (a, b) => {
  const norm = (p) => {
    let full = path.resolve(p);
    try {
      full = fs.realpathSync.native(full);
    } catch {
      // gone already: compare it as spelled
    }
    return process.platform === 'win32' ? full.toLowerCase() : full;
  };
  return norm(a) === norm(b);
};
const dur = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 120 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

// The run's own copy of the synced orchestrate-run.js, beside its manifest, with only the meta header's
// name (the run) and description (its tasks in plain words) rewritten, each as one string literal: the
// Workflow tool reads meta as a pure literal, and the git-policy guard compares the rest byte for byte.
// Null when this checkout has no orchestrate-run.js (Cursor and Grok run no workflows).
function writeRunWorkflow(r, run, about) {
  let text;
  try {
    text = fs.readFileSync(path.join(r.top, '.claude', 'workflows', 'orchestrate-run.js'), 'utf8');
  } catch {
    return null;
  }
  const what = String(about || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const values = { name: run, description: what ? `Run ${run}: ${what}` : `Run ${run}, an orchestrated run` };
  const lines = text.split('\n');
  const end = lines.findIndex((l) => /^\};\r?$/.test(l));
  const done = new Set();
  for (let i = 1; i < end; i++) {
    const m = /^ {2}(name|description): .*,(\r?)$/.exec(lines[i]);
    if (!m || done.has(m[1])) continue;
    done.add(m[1]);
    lines[i] = `  ${m[1]}: ${JSON.stringify(values[m[1]])},${m[2]}`;
  }
  if (done.size !== 2) refuse('.claude/workflows/orchestrate-run.js has no meta name and description to name the run by; re-sync the toolkit.');
  const file = path.join(r.common, 'agent-runs', `${run}.workflow.js`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join('\n'));
  return posix(file);
}

// The checkout at `dir` (default: here): its top level, git dir, common dir, and whether it is the
// main checkout rather than a linked worktree.
function repoAt(dir = process.cwd()) {
  const top = tryGit(['rev-parse', '--show-toplevel'], dir);
  if (!top) refuse(`Not inside a git repository: ${dir}`);
  const gitDir = path.resolve(top, git(['rev-parse', '--git-dir'], top));
  const common = path.resolve(top, git(['rev-parse', '--git-common-dir'], top));
  return { top: path.resolve(top), gitDir, common, isMain: gitDir === common };
}
function requireMain(r) {
  if (!r.isMain) refuse(`Run this from the MAIN checkout of ${r.top} (the orchestrator's), not from inside a worktree.`);
}
// The repo's config, or a refusal: which ignored files are rebuildable and which branches last decide
// what may be deleted, and a judgement on the defaults could pass files or branches the repo protects.
function configOf(r) {
  const loaded = loadRepoConfig(r.top);
  if (!loaded.ok) refuse(`.agent-tooling/repo.json in ${r.top} could not be used (${loaded.error}). Fix it, then re-run.`);
  return loaded.config;
}
// Read once per checkout and command: nothing this script does switches a main checkout's branch, and
// a sweep asked again for every branch it judged.
const branchRead = new Map();
const currentBranch = (r) => {
  const b = branchRead.has(r.top) ? branchRead.get(r.top) : tryGit(['rev-parse', '--abbrev-ref', 'HEAD'], r.top);
  if (b !== null) branchRead.set(r.top, b);
  return b && b !== 'HEAD' ? b : null;
};
const lastingNames = (cfg) => [cfg.branches.production, 'main', cfg.branches.integration].filter(Boolean);

// Whether a folder is really missing (ENOENT), not merely unreadable (EACCES), which existsSync
// cannot tell apart.
function folderMissing(p) {
  try {
    io.stat(p);
    return false;
  } catch (e) {
    return e.code === 'ENOENT' || e.code === 'ENOTDIR';
  }
}

// `git worktree list --porcelain`, one { path, head, branch, locked } per worktree (`locked` is the
// lock's reason, '' for a lock without one, null when unlocked), or null when git cannot list them.

function worktreeEntries(top) {
  const out = io.worktreeList(top);
  if (out === null) return null;
  return out
    .split(/\r?\n\r?\n/)
    .map((block) => {
      const e = { path: null, head: null, branch: null, locked: null };
      for (const l of block.split(/\r?\n/)) {
        if (l.startsWith('worktree ')) e.path = path.resolve(l.slice(9));
        else if (l.startsWith('HEAD ')) e.head = l.slice(5);
        else if (l.startsWith('branch ')) e.branch = l.slice(7).replace(/^refs\/heads\//, '');
        else if (l === 'locked') e.locked = '';
        else if (l.startsWith('locked ')) e.locked = l.slice(7);
      }
      return e;
    })
    .filter((e) => e.path);
}

function manifestPath(r, run) {
  return path.join(r.common, 'agent-runs', `${run}.json`);
}
function readManifest(r, run) {
  try {
    return JSON.parse(fs.readFileSync(manifestPath(r, run), 'utf8'));
  } catch {
    return null;
  }
}
// Written aside, then renamed over the manifest, so a reader never sees half of one.
function writeManifest(r, m) {
  const p = manifestPath(r, m.run);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(m, null, 2) + '\n');
  fs.renameSync(tmp, p);
}

// Every change to a manifest is a read-modify-write under `agent-runs/<run>.lock`, a directory (mkdir
// is atomic, so one process makes it): four `mark --ready` calls in one message, or two `add`s, then
// keep every entry instead of the last writer's. `fn` gets the manifest as it is now (null when there
// is none) and returns the one to write, or null to write nothing. A lock older than 30 s is a killed
// writer's: it is moved aside (rename is atomic, so one waiter wins) and the wait starts over.
// ponytail: a lock made in the instant between the age check and the move is moved too, so two
// writers can overlap once; an OS file lock is the upgrade.
const MANIFEST_LOCK_STALE_MS = 30000;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function updateManifest(r, run, fn) {
  const lock = path.join(r.common, 'agent-runs', `${run}.lock`);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let age = 0;
    try {
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      continue; // released meanwhile
    }
    if (age > MANIFEST_LOCK_STALE_MS) {
      const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
      try {
        fs.renameSync(lock, aside);
        fs.rmSync(aside, { recursive: true, force: true });
      } catch {
        // another waiter moved it first
      }
      continue;
    }
    if (Date.now() - start > 2 * MANIFEST_LOCK_STALE_MS) refuse(`The manifest of run ${run} stayed locked for a minute (${lock}); retry.`);
    sleepSync(25);
  }
  try {
    const current = readManifest(r, run);
    if (io.holdMs) sleepSync(io.holdMs);
    const next = fn(current);
    if (next) writeManifest(r, next);
    return next;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}
function needRun(r, run) {
  const m = readManifest(r, run);
  if (!m) refuse(`No run "${run}" (manifest ${manifestPath(r, run)}). Start one with: node .claude/scripts/worktree.js new-run <slug>`);
  return m;
}
function runNames(r, only) {
  const dir = path.join(r.common, 'agent-runs');
  return only ? [only] : fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) : [];
}

// .worktreeinclude: gitignored files a new worktree needs (.env files and the like), one pathspec per
// line, `#` comments. The same file Claude Code reads for its own worktrees.
function copyIncludes(top, dest) {
  const file = path.join(top, '.worktreeinclude');
  if (!fs.existsSync(file)) return [];
  const copied = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const spec = line.trim();
    if (!spec || spec.startsWith('#')) continue;
    const matches = (tryGit(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', spec], top) || '').split('\0').filter(Boolean);
    for (const rel of matches) {
      const target = path.join(dest, rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(top, rel), target);
      copied.push(rel);
    }
  }
  return copied;
}

// The run worktrees stay out of git through the clone's own info/exclude, shared by all its worktrees.
// Written once: an existing line is left alone, never repeated.
function excludeWorktrees(tr) {
  const file = path.join(tr.common, 'info', 'exclude');
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // no exclude file yet: it is created below
  }
  if (text.split(/\r?\n/).some((l) => l.trim() === EXCLUDE_LINE)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}${EXCLUDE_LINE}\n`);
}

// The run's combined branch, created on the spot from the base's tip (origin's, when this clone has
// it): its tasks branch from it, `land` moves it to the verified head, its one PR ships them, and the
// sweep deletes it after the merge. Two adds at once may both start it: the one that loses finds it.
function startCombined(tr, cfg, branch) {
  const exists = () => tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], tr.top) !== null;
  if (exists()) return;
  const base = cfg.branches.integration || cfg.branches.production;
  const sha = tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`], tr.top) || tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${base}^{commit}`], tr.top);
  if (!sha) refuse(`Cannot start the combined branch ${branch} in ${tr.top}: its base ${base} is not a commit here.`);
  if (tryGit(['branch', branch, sha], tr.top) === null && !exists()) refuse(`Could not create the combined branch ${branch} in ${tr.top}.`);
}

// The refs that outlive any one task, as lib/merged.js reads them. Locally (`local`), the checked-out
// working branch counts as it stands, pushed or not.
function lastingFor(tr, cfg, { local }) {
  const current = currentBranch(tr);
  const refs = merged.lastingRefs({ production: [cfg.branches.production, 'main'], integration: cfg.branches.integration, current, isTemp: (b) => isTempBranch(cfg, b) });
  if (local && current && !isTempBranch(cfg, current)) refs.push(`refs/heads/${current}`);
  return refs;
}

// Is this branch's work provably merged or superseded (lib/merged.js), judged in its own repo? `tip`
// is a commit. `unstarted`: the branch is still at its start ref, which every lasting branch holds,
// so only a merged PR of its own can show its work merged.
async function mergedTip(tr, cfg, branch, tip, { local, unstarted = false }) {
  try {
    return await merged.provablyMerged(tip, {
      tryGit: (args) => tryGit(args, tr.top),
      refs: unstarted ? [] : lastingFor(tr, cfg, { local }),
      bases: lastingNames(cfg),
      mergedPrs: async () => JSON.parse(io.gh(['pr', 'list', '--head', branch, '--state', 'merged', '--json', 'headRefOid,baseRefName', '--limit', '20'], tr.top)),
    });
  } catch {
    return { merged: false }; // GitHub could not be asked: nothing proves the work merged
  }
}

function ghLogin(cwd) {
  try {
    return io.gh(['api', 'user', '--jq', '.login'], cwd);
  } catch {
    return '';
  }
}

// The task's own repo: the run's repo, or the one `add --repo` recorded.
function taskRepo(r, t) {
  if (!t.repo) return r;
  const tr = repoAt(t.repo);
  requireMain(tr);
  return tr;
}

// A task's worktree, provided this script made it: under that repo's agent-worktrees/ and locked with
// the reason `add` gave it. Anything else is refused, whatever the manifest says.
function ownedWorktree(r, m, task) {
  const t = m.tasks[task];
  if (!t || t.status !== 'active') refuse(`Task "${task}" has no active worktree in run ${m.run}.`);
  const tr = taskRepo(r, t);
  const dest = path.resolve(tr.top, t.path);
  const home = path.resolve(tr.top, WORKTREES) + path.sep;
  if (!dest.startsWith(home)) refuse(`Refusing: ${t.path} is not under ${posix(home)}; this script removes only the worktrees it made.`);
  const entry = (worktreeEntries(tr.top) || []).find((e) => e.path === dest);
  if (!entry || entry.locked !== `agent-run ${m.run} task ${task}`) refuse(`Refusing: ${t.path} is not the locked worktree this script made for ${m.run}/${task}.`);
  return { t, tr, dest };
}

// The worktree's own git dir, where a lead's claim lives (lib/claim.js).
function claimDir(dest, t) {
  const dir = tryGit(['rev-parse', '--absolute-git-dir'], dest);
  if (!dir) refuse(`Refusing: could not read the git directory of ${t.path}, so whether a lead still claims it is unknown.`);
  return dir;
}

// The worktree's HEAD: the task's branch, or a detached commit that a branch surviving the removal
// holds. Commits made on a detached HEAD belong to no branch, so removing the worktree would lose them.
function checkHead(tr, cfg, dest, t, keepBranch) {
  const sym = tryGit(['symbolic-ref', '-q', 'HEAD'], dest);
  if (sym === `refs/heads/${t.branch}`) return;
  if (sym) refuse(`Refusing: ${t.path} has ${sym.replace(/^refs\/heads\//, '')} checked out, not its task's branch ${t.branch}. Check ${t.branch} out there again first.`);
  const head = tryGit(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], dest);
  if (!head) refuse(`Refusing: could not read the HEAD of ${t.path}.`);
  const keep = lastingFor(tr, cfg, { local: true }).concat(keepBranch ? [`refs/heads/${t.branch}`] : []);
  if (keep.some((ref) => tryGit(['merge-base', '--is-ancestor', head, ref], tr.top) !== null)) return;
  refuse(`Refusing: ${t.path} is on a detached HEAD at ${short(head)}, which no branch that outlives the worktree holds; removing it would lose those commits. Put them on a branch first (git branch <name> ${short(head)} in that worktree).`);
}

// On Windows, `git worktree remove` exits 0 but leaves npm workspace junctions, and the folders
// holding them, behind. Delete links as links (a junction too: never what it points to, since a
// recursive delete through a workspace junction wipes the real package) and the folders they leave
// empty; a file only with `files` (a worktree git has already let go of, after every check `remove`
// makes). Node's fs takes paths past 260 characters on Windows. Returns whatever is left; `dry`
// deletes nothing and returns the files a real run would leave.
function pruneLeftovers(p, { files = false, dry = false } = {}) {
  let st;
  try {
    st = fs.lstatSync(p);
  } catch (e) {
    return e.code === 'ENOENT' ? [] : [p];
  }
  try {
    if (st.isSymbolicLink()) {
      if (!dry) fs.unlinkSync(p);
      return [];
    }
    if (!st.isDirectory()) {
      if (!files || dry) return [p];
      if (!(st.mode & 0o200)) fs.chmodSync(p, 0o666); // a read-only file refuses deletion on Windows
      fs.unlinkSync(p);
      return [];
    }
    // A read-only folder keeps its files (POSIX) or itself (Windows): the ones git could not delete.
    if (files && !dry && !(st.mode & 0o200)) fs.chmodSync(p, 0o755);
    const left = fs.readdirSync(p).flatMap((n) => pruneLeftovers(path.join(p, n), { files, dry }));
    if (!left.length && !dry) fs.rmdirSync(p);
    return left;
  } catch {
    return [p];
  }
}

// Git on Windows refuses paths past 260 characters unless core.longpaths is on, and a run worktree's
// node_modules goes deeper: every removal runs with it on, whatever the developer's own setting.
const LONG_PATHS = ['-c', 'core.longpaths=true'];

// Remove one task's worktree, then its branch where that is provably safe. Refuses (throws a Refusal)
// rather than lose anything. `dryRun` runs every check and acts on nothing.
async function removeTask(r, m, task, { keepBranch = false, dryRun = false, fetched, closed } = {}) {
  const { t, tr, dest } = ownedWorktree(r, m, task);
  const held = claim.readClaim(claimDir(dest, t));
  if (claim.isFresh(held)) {
    refuse(`Refusing: ${t.path} is claimed by ${held.agent}, whose last ref write there was ${dur(Date.now() - held.at)} ago, so a lead may still be working in it. Stop that run first, then: node .claude/scripts/worktree.js release ${m.run} ${task}`);
  }
  const dirty = tryGit(['status', '--porcelain'], dest);
  if (dirty) refuse(`Refusing: ${t.path} has uncommitted changes. Commit or discard them in that worktree first:\n${dirty.split('\n').slice(0, 10).join('\n')}`);
  const cfg = configOf(tr);
  checkHead(tr, cfg, dest, t, keepBranch);
  const risk = ignoredAtRisk(dest, { mainRoot: tr.top, extraRebuildable: (cfg.worktrees && cfg.worktrees.rebuildable) || [], copySuffix: `.${m.run}-${task}` });
  if (risk.error) refuse(`Refusing: could not check ${t.path}'s ignored files (${risk.error}).`);
  if (risk.atRisk.length || risk.truncated) {
    refuse(
      `Refusing: ${t.path} holds gitignored files that are not rebuildable and not yet in the main checkout:\n  ${risk.atRisk.slice(0, 20).join('\n  ')}${risk.truncated ? '\n  …' : ''}\n` +
        `Copy each one to the SAME path in the main checkout (the lead that made it lists them in its READY report), or to <path>.${m.run}-${task} when that path holds a different file, then re-run remove.`,
    );
  }
  const result = { run: m.run, task, repo: posix(tr.top), removed: t.path, branch: t.branch, localBranch: 'kept', remoteBranch: 'kept' };
  if (dryRun) {
    if (!keepBranch) Object.assign(result, await deleteBranch(tr, cfg, t.branch, { dryRun, fetched, closed, leaving: [dest] }));
    return result;
  }
  git(['worktree', 'unlock', dest], tr.top);
  try {
    git([...LONG_PATHS, 'worktree', 'remove', dest], tr.top);
  } catch (e) {
    // Git can drop the worktree and still fail on what is in the folder ("Filename too long"): once
    // it no longer lists the worktree, the folder is deleted below like any leftover.
    const entries = worktreeEntries(tr.top);
    if (!entries || entries.some((x) => samePath(x.path, dest))) {
      // Lock it again: without the run's lock the worktree is no longer recognisably this run's, and
      // remove, cleanup and sweep would refuse it from then on.
      tryGit(['worktree', 'lock', '--reason', `agent-run ${m.run} task ${task}`, dest], tr.top);
      refuse(`Refusing: git could not remove ${t.path} (${firstLine(e)}); it stays locked to this run.`);
    }
    result.gitFailed = firstLine(e);
  }
  t.status = 'removed';
  t.removed = new Date().toISOString();
  // The worktree is gone: record it before anything else can fail, on the manifest as it is now.
  updateManifest(r, m.run, (fresh) => {
    if (!fresh || !fresh.tasks[task]) return null;
    Object.assign(fresh.tasks[task], { status: t.status, removed: t.removed });
    return fresh;
  });
  // Every check above passed and git has let the worktree go: what it left is deleted, links as links.
  const left = pruneLeftovers(dest, { files: true });
  if (left.length) result.leftover = left.slice(0, 5).map(posix);
  if (!keepBranch) Object.assign(result, await deleteBranch(tr, cfg, t.branch, { fetched, closed }));
  return result;
}

// The open PRs that deleting `branch` on origin would close: one based on it, or one coming from it.
// PRs the sweep has just closed (or, in a dry run, would close) are not counted.
function openPrsOn(tr, branch, closed = new Set()) {
  try {
    const open = (side) => JSON.parse(io.gh(['pr', 'list', '--state', 'open', side, branch, '--json', 'number', '--limit', '5'], tr.top)).map((p) => p.number).filter((n) => !closed.has(n));
    return { base: open('--base')[0], head: open('--head')[0] };
  } catch (e) {
    return { error: firstLine(e) };
  }
}

// Delete a short-lived branch locally and on origin, each side only once its own tip is provably
// merged or superseded. A deletion that fails keeps the branch and says so. `leaving`: worktrees about
// to go (a dry run's); `fetched`: origin was fetched already; `closed`: PRs the sweep closed.
async function deleteBranch(tr, cfg, branch, { dryRun = false, leaving = [], fetched, closed } = {}) {
  const out = {};
  if (!isTempBranch(cfg, branch) || [cfg.branches.production, 'main', cfg.branches.integration].includes(branch) || branch === currentBranch(tr)) {
    return { localBranch: `kept: ${branch} is not a short-lived branch this script may delete`, remoteBranch: 'kept' };
  }
  // A branch a worktree has checked out stays on both sides: that worktree is still working on it.
  const entries = worktreeEntries(tr.top);
  const holder = entries && entries.find((e) => e.branch === branch && !leaving.some((p) => samePath(p, e.path)));
  if (!entries || holder) {
    const why = `kept: ${holder ? `checked out in ${posix(holder.path)}` : 'the worktrees could not be listed'}`;
    return { localBranch: why, remoteBranch: why };
  }
  if (fetched === undefined) fetched = tryGit(['fetch', '-q', '--prune', 'origin'], tr.top) !== null;
  // Locally.
  const local = tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], tr.top);
  if (local === null) out.localBranch = 'none here';
  else if (!(await mergedTip(tr, cfg, branch, local, { local: true })).merged) out.localBranch = `kept: ${branch} is not merged into a lasting branch`;
  else if (dryRun) out.localBranch = 'would delete';
  else {
    try {
      // -D: merged-ness was just proven against the lasting branches, whereas -d only consults HEAD.
      git(['branch', '-D', branch], tr.top);
      out.localBranch = 'deleted';
    } catch (e) {
      out.localBranch = `kept: deleting it failed (${firstLine(e)})`;
    }
  }
  // On origin: what gets deleted is origin's LIVE tip, so that is what must be merged and yours.
  const live = tryGit(['ls-remote', 'origin', `refs/heads/${branch}`], tr.top);
  if (live === null) return { ...out, remoteBranch: `kept: could not read its tip on origin${fetched ? '' : ' (origin unreachable)'}` };
  const tip = (live.split(/\s+/)[0] || '').trim();
  if (!tip) return { ...out, remoteBranch: 'none on origin' };
  if (tryGit(['cat-file', '-e', `${tip}^{commit}`], tr.top) === null) return { ...out, remoteBranch: `kept: origin's ${branch} is at ${tip.slice(0, 12)}, which was not fetched` };
  if (!(await mergedTip(tr, cfg, branch, tip, { local: false })).merged) return { ...out, remoteBranch: `kept: origin's ${branch} is not merged into a lasting branch on origin` };
  // Every commit the branch carries, not only its tip, must be the developer's: a merge or a fix of
  // theirs on top of a teammate's branch made a colleague's branch read as theirs (2026-10-26).
  const tryHere = (args) => tryGit(args, tr.top);
  const commits = merged.branchCommits(tryHere, tip, lastingFor(tr, cfg, { local: false }));
  let who = commits && merged.strangers(commits, merged.sessionIds(tryHere, ''));
  if (who && who.size) who = merged.strangers(commits, merged.sessionIds(tryHere, ghLogin(tr.top)));
  if (who === null || who.size) return { ...out, remoteBranch: `kept: ${who === null ? 'its commits could not be read' : `commits on it are by ${[...who].slice(0, 3).join(', ')}, not you`}` };
  // Deleting a branch on origin closes the open PRs based on it, and the open PR it is the head of.
  const prs = openPrsOn(tr, branch, closed);
  if (prs.error) return { ...out, remoteBranch: `kept: could not check its open PRs (${prs.error})` };
  if (prs.base) return { ...out, remoteBranch: `kept: it is the base of open PR #${prs.base}` };
  if (prs.head) return { ...out, remoteBranch: `kept: it is the head of open PR #${prs.head}` };
  if (dryRun) return { ...out, remoteBranch: 'would delete' };
  try {
    git(['push', 'origin', `--force-with-lease=refs/heads/${branch}:${tip}`, '--delete', branch], tr.top);
    out.remoteBranch = 'deleted';
  } catch (e) {
    out.remoteBranch = `kept: deleting it on origin failed (${firstLine(e)})`;
  }
  return out;
}

// One task of `cleanup` or the sweep: removed once its work is merged, otherwise the reason it waits.
async function cleanupTask(r, m, task, { dryRun = false, fetched, closed } = {}) {
  const t = m.tasks[task];
  try {
    const tr = taskRepo(r, t);
    const cfg = configOf(tr);
    if (!fetched && tryGit(['fetch', '-q', '--prune', 'origin'], tr.top) === null) {
      return { waiting: { run: m.run, task, branch: t.branch, why: 'origin could not be fetched, so whether its work is merged is unknown' } };
    }
    const tip = tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${t.branch}`], tr.top);
    // A branch no one has committed on is still at its start ref, which the base holds, so it would
    // read as merged: a run's fresh worktree was swept that way (2026-11-03).
    const unstarted = tip !== null && Boolean(t.fromSha) && merged.sameSha(tip, t.fromSha);
    if (tip === null || !(await mergedTip(tr, cfg, t.branch, tip, { local: true, unstarted })).merged) {
      return { waiting: { run: m.run, task, branch: t.branch, why: 'its work is not merged yet' } };
    }
    return { removed: await removeTask(r, m, task, { dryRun, fetched: true, closed }) };
  } catch (e) {
    if (!(e instanceof Refusal)) throw e;
    return { waiting: { run: m.run, task, branch: t.branch, why: e.message } };
  }
}

// ---- an agent's worktree that worktree.js did not make ------------------------------------------------
// The Agent tool's worktree isolation, Claude Code's own worktrees and workflows leave theirs under
// agent-worktrees/ or .claude/worktrees/, in no run. One goes once its short-lived branch is merged,
// through the checks `remove` makes (a lead's claim, uncommitted work, ignored files worth keeping),
// then its branch by the rules of `remove`. Claude Code locks its worktrees `claude agent|session
// <name> (pid <n>[ start <t>])`: such a lock holds while that process runs. Any other lock keeps it.
const under = (p, dir) => {
  const [a, b] = [path.resolve(p), path.resolve(dir) + path.sep].map((x) => (process.platform === 'win32' ? x.toLowerCase() : x));
  return a.startsWith(b);
};
const CLAUDE_LOCK = /^claude (?:agent|session) .+ \(pid (\d{1,10})(?: start .+)?\)$/;
async function removeForeign(r, cfg, e, { dryRun, closed }) {
  const where = posix(e.path);
  const kept = (why) => ({ kept: { worktree: where, why } });
  const holder = e.locked === null ? null : CLAUDE_LOCK.exec(e.locked);
  if (e.locked !== null && !holder) return kept(`it is locked (${e.locked || 'no reason given'}) by something other than worktree.js or Claude Code`);
  if (holder && alive(Number(holder[1]))) return kept(`the Claude Code process that locked it (pid ${holder[1]}) is still running`);
  if (!e.branch || !isTempBranch(cfg, e.branch)) return kept(`${e.branch ? `${e.branch} is not a short-lived branch` : 'it is on a detached HEAD'}, so the sweep only reports it`);
  const gd = tryGit(['rev-parse', '--absolute-git-dir'], e.path);
  if (!gd) return kept('its git directory could not be read, so whether an agent still works in it is unknown');
  const held = claim.readClaim(gd);
  if (claim.isFresh(held)) return kept(`it is claimed by ${held.agent}, whose last ref write there was ${dur(Date.now() - held.at)} ago`);
  const dirty = tryGit(['status', '--porcelain'], e.path);
  if (dirty === null || dirty) return kept(dirty === null ? 'its status could not be read' : 'it has uncommitted changes');
  const tip = tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${e.branch}`], r.top);
  if (tip === null || !(await mergedTip(r, cfg, e.branch, tip, { local: true })).merged) return kept('its work is not merged yet');
  const risk = ignoredAtRisk(e.path, { mainRoot: r.top, extraRebuildable: (cfg.worktrees && cfg.worktrees.rebuildable) || [], copySuffix: `.${path.basename(e.path)}` });
  if (risk.error) return kept(`its ignored files could not be checked (${risk.error})`);
  if (risk.atRisk.length || risk.truncated) return kept(`it holds gitignored files that are not rebuildable and not in the main checkout: ${risk.atRisk.slice(0, 5).join(', ')}${risk.atRisk.length > 5 || risk.truncated ? ', ...' : ''}`);
  const res = { worktree: where, foreign: true };
  if (dryRun) return { removed: res, branch: await deleteBranch(r, cfg, e.branch, { dryRun, fetched: true, closed, leaving: [e.path] }) };
  if (e.locked !== null) tryGit(['worktree', 'unlock', e.path], r.top);
  try {
    git([...LONG_PATHS, 'worktree', 'remove', e.path], r.top);
  } catch (err) {
    const entries = worktreeEntries(r.top);
    if (!entries || entries.some((x) => samePath(x.path, e.path))) {
      if (e.locked !== null) tryGit(['worktree', 'lock', '--reason', e.locked, e.path], r.top);
      return kept(`git could not remove it (${firstLine(err)})`);
    }
    res.gitFailed = firstLine(err);
  }
  const left = pruneLeftovers(e.path, { files: true });
  if (left.length) res.leftover = left.slice(0, 5).map(posix);
  return { removed: res, branch: await deleteBranch(r, cfg, e.branch, { fetched: true, closed }) };
}

// ---- sweep ----------------------------------------------------------------------------------------
// Everything already merged goes, unasked, in one pass over this repository: the developer's own open
// PRs whose short-lived head is on its base already (closed with a comment, never --delete-branch), run
// worktrees whose work is merged (only those this script locked, through the checks `remove` makes),
// other agents' merged worktrees under agent-worktrees/ or .claude/worktrees/ (removeForeign), then
// short-lived branches here and on origin that lib/merged.js proves merged or superseded (by the rules
// of `remove`). Everything else is kept, with the reason.
async function sweep(r, { dryRun }) {
  requireMain(r);
  const cfg = configOf(r);
  if (tryGit(['fetch', '-q', '--prune', 'origin'], r.top) === null) refuse('Could not fetch origin, so the sweep cannot judge what origin really has. Retry once origin is reachable.');
  const tryHere = (args) => tryGit(args, r.top);
  const report = { dryRun, closed: [], deleted: [], removed: [], kept: [] };
  const closed = new Set();
  const handled = new Set();
  const gone = []; // worktrees whose folder was gone, which git forgets (a dry run: would forget)
  const record = (branch, res, extra = {}) => {
    for (const [where, v] of [['local', res.localBranch], ['origin', res.remoteBranch]]) {
      if (v === 'deleted' || v === 'would delete') report.deleted.push({ branch, where, ...extra });
      else if (v && v.startsWith('kept: ')) report.kept.push({ branch, where, why: v.slice(6), ...extra });
    }
  };

  // 1. The developer's own open PRs whose short-lived head its base already holds.
  let mine = [];
  try {
    mine = JSON.parse(io.gh(['pr', 'list', '--author', '@me', '--state', 'open', '--json', 'number,headRefName,headRefOid,baseRefName,isCrossRepository', '--limit', '100'], r.top));
  } catch (e) {
    report.kept.push({ what: 'your open PRs', why: `they could not be listed (${firstLine(e)})` });
  }
  for (const pr of mine) {
    const item = { pr: pr.number, head: pr.headRefName, base: pr.baseRefName };
    const baseRef = `refs/remotes/origin/${pr.baseRefName}`;
    let why = null;
    if (pr.isCrossRepository) why = 'its head is in another repository';
    else if (!isTempBranch(cfg, pr.headRefName)) why = `${pr.headRefName} is not a short-lived branch`;
    else if (!pr.headRefOid || tryHere(['cat-file', '-e', `${pr.headRefOid}^{commit}`]) === null) why = 'its head commit is not fetched here';
    else if (tryHere(['rev-parse', '--verify', '--quiet', baseRef]) === null) why = `origin has no ${pr.baseRefName}`;
    else if (tryHere(['merge-base', '--is-ancestor', pr.headRefOid, baseRef]) === null && !merged.superseded(pr.headRefOid, baseRef, tryHere)) why = `${pr.headRefName} holds work ${pr.baseRefName} does not have`;
    if (!why && !dryRun) {
      try {
        io.gh(['pr', 'close', String(pr.number), '--comment', `Everything on ${pr.headRefName} is already on ${pr.baseRefName}; closed by worktree.js sweep.`], r.top);
      } catch (e) {
        why = `closing it failed (${firstLine(e)})`;
      }
    }
    if (why) report.kept.push({ ...item, why });
    else {
      closed.add(pr.number);
      report.closed.push(item);
    }
  }

  // 2. Worktrees: the run worktrees this script locked, and other agents' under agent-worktrees/ or
  // .claude/worktrees/; the rest are reported.
  for (const e of worktreeEntries(r.top) || []) {
    if (samePath(e.path, r.top)) continue; // the main checkout
    const lock = /^agent-run (\S+) task (\S+)$/.exec(e.locked || '');
    if (!lock && !AGENT_HOMES.some((home) => under(e.path, path.join(r.top, home)))) {
      report.kept.push({ worktree: posix(e.path), why: 'worktree.js did not make it, and it is outside agent-worktrees/ and .claude/worktrees/, so the sweep only reports it' });
      continue;
    }
    if (!lock) {
      const res = await removeForeign(r, cfg, e, { dryRun, closed });
      if (res.kept) report.kept.push(res.kept);
      else {
        report.removed.push(res.removed);
        handled.add(e.branch);
        record(e.branch, res.branch);
      }
      continue;
    }
    const [, run, task] = lock;
    // Its folder is gone (deleted by hand, say), but its lock keeps git listing it, and the branch it
    // had out stays held: let git forget it, unless it was on a commit only that worktree held. Only a
    // folder the file system reports missing counts: existsSync reads false on one it cannot read.
    if (folderMissing(e.path)) {
      const held = !e.branch && !(e.head && lastingFor(r, cfg, { local: true }).some((ref) => tryHere(['merge-base', '--is-ancestor', e.head, ref]) !== null));
      if (held) {
        report.kept.push({ worktree: posix(e.path), run, task, why: `its folder is gone, and git still holds its detached commit ${short(e.head)}, which no lasting branch has: put it on a branch first (git branch <name> ${short(e.head)})` });
        continue;
      }
      report.note = 'git worktree prune is repo-wide: it also forgets any other worktree of this repository whose folder is gone';
      if (!dryRun) {
        tryHere(['worktree', 'unlock', e.path]);
        tryHere([...LONG_PATHS, 'worktree', 'prune']);
        // Recorded removed only once git has really forgotten it; otherwise it is locked again.
        if ((worktreeEntries(r.top) || [e]).some((x) => samePath(x.path, e.path))) {
          tryHere(['worktree', 'lock', '--reason', e.locked, e.path]);
          report.kept.push({ worktree: posix(e.path), run, task, why: 'its folder is gone, but git still lists it after the prune, so the run keeps it' });
          continue;
        }
        markRemoved(r, run, task);
      }
      report.removed.push({ worktree: posix(e.path), run, task, gone: true });
      gone.push(e.path);
      continue;
    }
    const m = readManifest(r, run);
    if (!m || !m.tasks[task] || m.tasks[task].status !== 'active') {
      report.kept.push({ worktree: posix(e.path), why: `run ${run} has no active task ${task} in this repo's manifests (a run started in another repo is cleaned up from there)` });
      continue;
    }
    const res = await cleanupTask(r, m, task, { dryRun, fetched: true, closed });
    handled.add(m.tasks[task].branch);
    if (res.waiting) report.kept.push({ worktree: posix(e.path), run, task, why: res.waiting.why });
    else {
      report.removed.push({ worktree: res.removed.removed, run, task });
      record(res.removed.branch, res.removed);
    }
  }

  // 2b. Tasks of this repository's runs whose worktrees live in another repository (`add --repo`):
  // the loop above never meets them, and that repository's own sweep leaves them to this one.
  for (const run of runNames(r)) {
    const m = readManifest(r, run);
    for (const [task, t] of Object.entries((m && m.tasks) || {})) {
      if (!t.repo || t.status !== 'active') continue;
      // No `closed`: those are this repository's PR numbers, which mean nothing in the other one.
      const res = await cleanupTask(r, m, task, { dryRun });
      if (res.waiting) report.kept.push({ run, task, repo: posix(t.repo), why: res.waiting.why });
      else {
        report.removed.push({ worktree: res.removed.removed, run, task, repo: posix(t.repo) });
        record(res.removed.branch, res.removed, { repo: posix(t.repo) });
      }
    }
  }

  // 2c. Run folders git no longer lists (a removal that failed partway, a lost registration): once
  // their run is finished, links are deleted as links, never followed, then the empty folders; a real
  // file left in one is reported, never deleted. When git cannot list its worktrees, every folder
  // would read as orphaned, live run worktrees included: the step is skipped.
  const listed = worktreeEntries(r.top);
  let names = [];
  if (!listed) report.kept.push({ worktree: posix(path.join(r.top, WORKTREES)), why: 'the worktrees could not be listed' });
  else {
    try {
      names = fs.readdirSync(path.join(r.top, WORKTREES));
    } catch {
      // no run folders here
    }
  }
  for (const name of names) {
    const dir = path.join(r.top, WORKTREES, name);
    if (listed.some((e) => samePath(e.path, dir))) continue;
    const owner = folderOwner(r, dir);
    if (owner && runGoing(r, owner.m, listed)) {
      report.kept.push({ worktree: posix(dir), run: owner.m.run, task: owner.task, why: 'git no longer lists it, but its run is still going' });
      continue;
    }
    const left = pruneLeftovers(dir, { dry: dryRun });
    if (left.length) report.kept.push({ worktree: posix(dir), why: `git no longer lists it, and it holds files, not only links: ${left.slice(0, 5).map(posix).join(', ')}${left.length > 5 ? ', ...' : ''}; move or delete them by hand` });
    else {
      if (owner && !dryRun) markRemoved(r, owner.m.run, owner.task);
      report.removed.push({ worktree: posix(dir), orphan: true });
    }
  }

  // 3. Short-lived branches, here and on origin. A run's combined branch starts at its base's tip, so
  // it reads as merged until its first landing: it stays while a worktree of its run is left here.
  const going = new Set();
  for (const e of listed || []) {
    const lock = /^agent-run (\S+) task (\S+)$/.exec(e.locked || '');
    if (lock && !report.removed.some((x) => x.run === lock[1] && x.task === lock[2])) going.add(combinedBranch(lock[1]));
  }
  const here = (tryHere(['for-each-ref', '--format=%(refname)', 'refs/heads']) || '').split(/\r?\n/).map((l) => l.replace(/^refs\/heads\//, ''));
  const there = (tryHere(['ls-remote', '--heads', 'origin']) || '').split(/\r?\n/).map((l) => (l.split('\t')[1] || '').replace(/^refs\/heads\//, ''));
  for (const b of [...new Set([...here, ...there])].filter((b) => b && isTempBranch(cfg, b) && !handled.has(b)).sort()) {
    if (going.has(b)) report.kept.push({ branch: b, why: 'the combined branch of a run whose worktrees are still here' });
    else record(b, await deleteBranch(r, cfg, b, { dryRun, fetched: true, closed, leaving: gone }));
  }
  return report;
}

// The run task whose worktree folder this is, from this repository's manifests, or null.
function folderOwner(r, dir) {
  for (const run of runNames(r)) {
    const m = readManifest(r, run);
    for (const [task, t] of Object.entries((m && m.tasks) || {})) {
      if (t && typeof t.path === 'string' && samePath(path.resolve(t.repo || r.top, t.path), dir)) return { m, task };
    }
  }
  return null;
}
// Whether a run still has a task working: one marked active whose worktree git still lists.
function runGoing(r, m, listed) {
  return Object.values(m.tasks || {}).some((t) => t && t.status === 'active' && typeof t.path === 'string' && listed.some((e) => samePath(e.path, path.resolve(t.repo || r.top, t.path))));
}
// A task whose worktree is gone, recorded as removed.
function markRemoved(r, run, task) {
  updateManifest(r, run, (fresh) => {
    if (!fresh || !fresh.tasks[task] || fresh.tasks[task].status === 'removed') return null;
    Object.assign(fresh.tasks[task], { status: 'removed', removed: new Date().toISOString() });
    return fresh;
  });
}

// ---- result: a finished workflow's output, read and saved ------------------------------------------
// The Workflow tool's output file is { summary, logs, result, workflowProgress, ... }, where `result`
// is what orchestrate-run.js returned; a result saved by `result --save` is { savedAt, result, ... }.
function loadResult(file) {
  let text;
  try {
    text = fs.readFileSync(path.resolve(file), 'utf8');
  } catch (e) {
    refuse(`Cannot read ${file}: ${firstLine(e)}`);
  }
  if (!text.trim()) refuse(`${file} is empty: the workflow has not finished (worktree.js progress <wf_id> shows where it is).`);
  let j;
  try {
    j = JSON.parse(text);
  } catch (e) {
    refuse(`${file} is not JSON (${firstLine(e)}).`);
  }
  const result = isObj(j) && isObj(j.result) ? j.result : j;
  if (!isObj(result) || !['plan', 'build', 'fix'].includes(result.mode)) {
    const logs = isObj(j) && Array.isArray(j.logs) ? j.logs.slice(-3) : [];
    refuse(`${file} holds no orchestrate-run result${logs.length ? `; its last log lines: ${logs.join(' | ')}` : ''}.`);
  }
  return { output: isObj(j) ? j : {}, result };
}

// Each agent's pass, from the output's workflowProgress: the per-pass time of the run.
function passesOf(output) {
  return (Array.isArray(output.workflowProgress) ? output.workflowProgress : [])
    .filter((a) => isObj(a) && a.type === 'workflow_agent')
    .map((a) => ({ label: a.label, phase: a.phaseTitle, state: a.state, ...(typeof a.startedAt === 'number' ? { started: new Date(a.startedAt).toISOString() } : {}), minutes: typeof a.durationMs === 'number' ? Math.round(a.durationMs / 6000) / 10 : null }));
}

function taskSummary(id, e, res) {
  const mine = (x) => isObj(x) && x.task === id;
  return {
    task: id,
    state: e.state,
    headSha: e.headSha || null,
    verified: e.verified,
    reviewedSha: e.reviewedSha === undefined ? null : e.reviewedSha,
    checksRun: e.checksRun || [],
    unresolved: e.unresolved || [],
    capsHit: (res.capsHit || []).filter(mine),
    dbChangesNeeded: e.dbChangesNeeded || [],
    handBacks: (res.handBacks || []).filter(mine),
    ignoredFiles: e.ignoredFiles || [],
    ...(e.why ? { why: e.why } : {}),
  };
}

// A report args.reports takes: the entry, with reviewedSha present (null: never reviewed, so the
// workflow reviews it before its recheck) and no lastReady inside.
function asReport(e) {
  const { lastReady: _drop, ...entry } = e;
  return { ...entry, reviewedSha: entry.reviewedSha === undefined ? null : entry.reviewedSha };
}

// The lanes of the workflow a saved result came from, which a relaunch carries: the result's own
// tasks, and after a fix run every lane of the latest build saved before it that shares one of them.
function workflowLanes(m, hash, mode, own) {
  if (mode !== 'fix') return own;
  const records = m.results || [];
  const at = records.findIndex((x) => x.hash === hash);
  const build = records.slice(0, at === -1 ? records.length : at).reverse().find((x) => x.mode === 'build' && Array.isArray(x.tasks) && x.tasks.some((id) => own.includes(id)));
  // Only --task helps here: this fix run is already saved, and a build saved after it is never searched.
  if (!build) refuse(`No build of ${own.join(', ') || 'these lanes'} is saved under run ${m.run} before this fix run, so the relaunch's lanes are unknown: name the relaunch's tasks with --task <id>,<id>,...`);
  return [...new Set([...build.tasks, ...own])];
}

function resultCommand(r, file, { task, reports, save }) {
  const { output, result } = loadResult(file);
  const entries = isObj(result.tasks) ? result.tasks : {};
  const ids = task === null ? null : task.split(',').map((x) => x.trim()).filter(Boolean);
  if (ids !== null && !ids.length) refuse('--task needs a task id, or several separated by commas.');
  // With --reports --save, a named task may be an earlier wave's, which only the run's manifest has.
  const fromRun = reports && save !== null;
  const absent = fromRun || ids === null ? [] : ids.filter((id) => !Object.hasOwn(entries, id));
  if (absent.length) refuse(`The result has no task "${absent.join('", "')}" (it has ${Object.keys(entries).join(', ') || 'none'}).`);
  const only = (id) => ids === null || ids.includes(id);
  const out = { mode: result.mode };
  // Saved once per result: the same result again (a saved file re-read after a restart) is found by
  // its hash and only read back.
  const hash = crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex');
  if (save !== null) {
    requireMain(r);
    if (!save) refuse('--save needs the run name.');
    needRun(r, save);
    const at = new Date().toISOString();
    const dir = path.join(r.common, 'agent-runs', `${save}.results`);
    let saved = posix(path.join(dir, `${at.replace(/[:.]/g, '-')}-${result.mode}.json`));
    const passes = passesOf(output);
    const notInRun = [];
    let again = false;
    updateManifest(r, save, (m) => {
      const known = (m.results || []).find((x) => x.hash === hash);
      if (known) {
        saved = known.file;
        again = true;
        return null;
      }
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(saved, JSON.stringify({ savedAt: at, source: posix(path.resolve(file)), result, logs: output.logs || [], passes }, null, 2) + '\n');
      for (const [id, e] of Object.entries(entries)) {
        if (!Object.hasOwn(m.tasks, id)) notInRun.push(id);
        else if (isObj(e) && ['READY', 'BLOCKED'].includes(e.state) && Array.isArray(e.unresolved)) saveEntry(m.tasks[id], e);
      }
      (m.results = m.results || []).push({ at, mode: result.mode, file: saved, hash, tasks: Object.keys(entries), passes });
      return m;
    });
    out.saved = { file: saved, ...(again ? { already: true } : {}), ...(notInRun.length ? { notInRun } : {}) };
  }
  if (reports) {
    if (result.mode === 'plan') refuse('A plan run has no reports; --reports reads a build or fix result.');
    out.reports = {};
    const none = [];
    if (fromRun) {
      // From the run's saved entries (READY, or a BLOCKED task's last READY), for the lanes of this
      // result's workflow only: the relaunched workflow refuses a report for a task it neither runs
      // nor depends on (an earlier wave's, another repo's). --task names the tasks instead: the
      // relaunch's lanes and the earlier wave's parent they depend on.
      const m = readManifest(r, save);
      const unknown = (ids || []).filter((id) => !Object.hasOwn(m.tasks, id));
      if (unknown.length) refuse(`No task "${unknown.join('", "')}" in run ${save}.`);
      for (const id of ids || workflowLanes(m, hash, result.mode, Object.keys(entries))) {
        const e = Object.hasOwn(m.tasks, id) ? m.tasks[id].ready : null;
        const pick = !isObj(e) ? null : e.state === 'READY' ? e : e.lastReady;
        if (pick) out.reports[id] = asReport(pick);
        else none.push(id);
      }
    } else {
      for (const [id, e] of Object.entries(entries)) {
        if (!only(id)) continue;
        if (isObj(e) && e.state === 'READY') out.reports[id] = asReport(e);
        else none.push(id);
      }
    }
    if (none.length) out.noReport = none;
    return out;
  }
  if (result.mode === 'plan') {
    return { ...out, plans: Object.keys(result.plans || {}), overlaps: result.overlaps || [], critic: result.critic || null, failed: result.failed || [], handBacks: result.handBacks || [], capsHit: result.capsHit || [] };
  }
  out.tasks = Object.keys(entries).filter(only).map((id) => taskSummary(id, entries[id], result));
  if (task === null) {
    const mine = (x) => isObj(x) && x.task === 'integration';
    out.integration = result.integration ? { ...result.integration, capsHit: (result.capsHit || []).filter(mine), handBacks: (result.handBacks || []).filter(mine) } : null;
    out.stack = result.stack || null;
    const known = new Set([...Object.keys(entries), 'integration']);
    out.otherCapsHit = (result.capsHit || []).filter((x) => !isObj(x) || !known.has(x.task));
    out.otherHandBacks = (result.handBacks || []).filter((x) => !isObj(x) || !known.has(x.task));
  }
  return out;
}

// ---- progress: where a running workflow stands ------------------------------------------------------
// From the workflow's folder (subagents/workflows/wf_<id>/ under a session's transcripts): each agent's
// label and phase from journal.jsonl, whether the journal holds its result, and its transcript's first
// and last timestamps: the ceiling's activity reading and each pass's time.
function workflowFolder(arg) {
  const p = path.resolve(arg);
  if (fs.existsSync(path.join(p, 'journal.jsonl'))) return p;
  if (!/^wf_[\w-]+$/.test(arg)) refuse(`No workflow folder at ${arg}, and it is not a workflow id (wf_...).`);
  const hits = [];
  const dirs = (d) => {
    try {
      return fs.readdirSync(d, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => path.join(d, x.name));
    } catch {
      return [];
    }
  };
  for (const project of dirs(io.claudeProjects)) {
    for (const session of dirs(project)) {
      const dir = path.join(session, 'subagents', 'workflows', arg);
      if (fs.existsSync(path.join(dir, 'journal.jsonl'))) hits.push(dir);
    }
  }
  if (!hits.length) refuse(`No workflow ${arg} under ${posix(io.claudeProjects)}.`);
  const touched = (d) => fs.statSync(path.join(d, 'journal.jsonl')).mtimeMs;
  return hits.sort((a, b) => touched(b) - touched(a))[0];
}

const SLICE_BYTES = 64 * 1024;
function transcriptTimes(file) {
  const slice = (fromEnd) => {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, SLICE_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, fromEnd ? size - len : 0);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  };
  const stamps = (text) =>
    text
      .split(/\r?\n/)
      .map((l) => {
        try {
          const e = JSON.parse(l);
          return isObj(e) && typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : NaN;
        } catch {
          return NaN;
        }
      })
      .filter(Number.isFinite);
  try {
    const mtime = fs.statSync(file).mtimeMs;
    const first = stamps(slice(false))[0];
    const last = stamps(slice(true)).pop();
    return { first: Number.isFinite(first) ? first : null, last: Number.isFinite(last) ? last : mtime, mtime };
  } catch {
    return null;
  }
}

function progress(r, arg) {
  const dir = workflowFolder(arg);
  const started = new Map();
  const done = new Set();
  for (const line of fs.readFileSync(path.join(dir, 'journal.jsonl'), 'utf8').split(/\r?\n/)) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(e) || typeof e.agentId !== 'string') continue;
    if (e.type === 'started' && !started.has(e.agentId)) started.set(e.agentId, { label: e.label || '', phase: e.phase || '' });
    if (e.type === 'result') done.add(e.agentId);
  }
  const now = Date.now();
  const agents = [...started].map(([agent, s]) => {
    const t = transcriptTimes(path.join(dir, `agent-${agent}.jsonl`));
    const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
    return { agent, label: s.label, phase: s.phase, done: done.has(agent), started: t ? iso(t.first) : null, lastWrite: t ? iso(t.last) : null, minutes: t && t.first !== null ? Math.round((t.last - t.first) / 6000) / 10 : null, quietFor: t ? dur(now - t.mtime) : null };
  });
  const wf = path.basename(dir);
  const m = runNames(r).map((n) => readManifest(r, n)).find((x) => x && (x.marks || []).some((k) => k.workflow === wf));
  return {
    workflow: wf,
    folder: posix(dir),
    done: `${agents.filter((a) => a.done).length} of ${agents.length} agents returned`,
    agents,
    ...(m ? { run: m.run, ...(m.deadline ? { deadline: m.deadline, overCeiling: now > Date.parse(m.deadline) } : {}) } : {}),
  };
}

// ---- land: the verified sha, and only that -----------------------------------------------------------
// The working style moves the run's combined branch W to the verified integration head (or the one
// task's head when the run had no integration), creating it on origin. That branch must still be at the verified sha, so a commit
// added after the verification (a coordinator's change) refuses: it goes through a fix-mode run and a
// build relaunch instead. W here and on origin must be an ancestor of the head, so a W that moved
// refuses: relaunch a build, whose integrator merges W first. The per-task style pushes each verified
// task branch at its sha and prints its PR's create line. Only a build's result lands: a fix run's
// lanes were not reviewed or integrated. Both act in the branch's own repo, so a run that spans repos
// lands each repo's result from here. Then the landed tree goes into the manifest
// (the pre-PR sync skips its re-check on it), the result's claims are released, and its own merged
// worktrees are removed.
// The push's authorship, as the git-policy guard reads a push: every commit `full` adds to origin's
// `old` (co-authors included) must be the session developer's, and, for a branch that is not the
// run's own combined branch (`withTip`), origin's tip too. Returns who else is in it ('' when
// only the developer), or null when the commits cannot be read.
function othersInPush(here, cwd, full, old, { withTip }) {
  const count = here(['rev-list', '--count', full, '--not', old]);
  const added = here(['log', merged.LOG_FORMAT, full, '--not', old]);
  const head = withTip ? here(['log', merged.LOG_FORMAT, '-1', old]) : '';
  const commits = added === null || head === null ? null : merged.parseLog(added);
  if (count === null || commits === null || commits.length !== Number(count)) return null;
  if (head) commits.push(...merged.parseLog(head));
  let who = merged.strangers(commits, merged.sessionIds(here, ''));
  if (who.size) who = merged.strangers(commits, merged.sessionIds(here, ghLogin(cwd)));
  return [...who].slice(0, 5).join(', ');
}

// What origin already has, for a push that creates a branch there: every remote-tracking ref of it.
const NOT_ON_ORIGIN = '--remotes=origin';

const isVerified = (v, sha) => v === true || (isObj(v) && typeof v.sha === 'string' && typeof sha === 'string' && v.sha.length >= 7 && sha.length >= 7 && (v.sha.toLowerCase().startsWith(sha.toLowerCase()) || sha.toLowerCase().startsWith(v.sha.toLowerCase())));

function landWorking(r, { branch, sha, into: W }) {
  const cfg = configOf(r);
  if (!W || lastingNames(cfg).includes(W)) refuse(`${W || '(none)'} is not a branch a run lands on: the working style lands only on the run's combined branch, never on production or integration.`);
  const here = (args) => tryGit(args, r.top);
  const full = here(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
  if (!full) refuse(`The verified head ${short(sha)} is not a commit here.`);
  const tip = here(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]);
  if (!merged.sameSha(tip, full)) refuse(`${branch} is at ${short(tip)}, not at the verified ${short(full)}: something was committed after the verification. A change to a lane or to ${W} goes through a fix-mode run, then a build relaunch verifies it; land that run's result.`);
  if (here(['fetch', '-q', 'origin']) === null) refuse(`Could not fetch origin, so where ${W} stands there is unknown. Retry once origin is reachable.`);
  const live = here(['ls-remote', 'origin', `refs/heads/${W}`]);
  if (live === null) refuse(`Could not read ${W}'s tip on origin.`);
  const old = (live.split(/\s+/)[0] || '').trim();
  const relaunch = `relaunch a build with the saved reports (its integrator merges ${W} first), then land that run's verified head`;
  if (old && here(['merge-base', '--is-ancestor', old, full]) === null) refuse(`origin's ${W} moved to ${short(old)}, which the verified head does not contain: ${relaunch}.`);
  const local = here(['rev-parse', '--verify', '--quiet', `refs/heads/${W}`]);
  if (local && here(['merge-base', '--is-ancestor', local, full]) === null) refuse(`Your ${W} here (${short(local)}) holds commits the verified head does not: push them, then ${relaunch}.`);
  // A branch new on origin: every commit origin has nowhere yet is checked.
  const others = othersInPush(here, r.top, full, old || NOT_ON_ORIGIN, { withTip: false });
  if (others === null) refuse(`Could not read the commits landing would add to ${W}; land it by hand.`);
  if (others) refuse(`Landing would push commits by ${others} to ${W}, not only yours; land it by hand if that is right. (If one of those is you under another name: git config --global --add agent.identity <name-or-email>.)`);
  const holder = (worktreeEntries(r.top) || []).find((e) => e.branch === W);
  if (holder) {
    const dirty = tryGit(['status', '--porcelain', '--untracked-files=no'], holder.path);
    if (dirty === null || dirty) refuse(`${posix(holder.path)} has ${W} checked out with uncommitted changes${dirty === null ? ' (its status could not be read)' : ''}; commit or set them aside first.`);
    git(['merge', '--ff-only', full], holder.path);
  } else git(['update-ref', `refs/heads/${W}`, full, local || ''], r.top);
  const res = { branch: W, from: branch, sha: full, tree: git(['rev-parse', `${full}^{tree}`], r.top) };
  try {
    git(['push', `--force-with-lease=refs/heads/${W}:${old}`, 'origin', `${full}:refs/heads/${W}`], r.top);
    res.pushed = true;
  } catch (e) {
    res.pushed = `NOT pushed (${firstLine(e)}); your ${W} is at ${short(full)}: push it with git push origin ${full}:refs/heads/${W}`;
    process.exitCode = 1;
  }
  return res;
}

function landTask(r, m, s, stack) {
  const t = m.tasks[s.task];
  const kept = (why) => ({ kept: { task: s.task, branch: s.branch, why } });
  if (!t || t.branch !== s.branch) return kept(`not task ${s.task}'s branch in run ${m.run}`);
  if (!isVerified(s.verified, s.headSha)) return kept('not verified: it lands later, on its own');
  if (heldTask(m, s.task)) return kept(`held by the developer: it lands once the hold is released (worktree.js mark ${m.run} hold --task ${s.task} --end)`);
  const tr = taskRepo(r, t);
  const here = (args) => tryGit(args, tr.top);
  const full = here(['rev-parse', '--verify', '--quiet', `${s.headSha}^{commit}`]);
  const tip = here(['rev-parse', '--verify', '--quiet', `refs/heads/${s.branch}`]);
  if (!full || !merged.sameSha(tip, full)) return kept(`${s.branch} is at ${short(tip)}, not at the verified ${short(full || s.headSha)}: something was committed after the verification`);
  if (here(['fetch', '-q', 'origin']) === null) return kept('origin could not be fetched');
  const live = here(['ls-remote', 'origin', `refs/heads/${s.branch}`]);
  if (live === null) return kept(`could not read ${s.branch}'s tip on origin`);
  const old = (live.split(/\s+/)[0] || '').trim();
  if (old && here(['merge-base', '--is-ancestor', old, full]) === null) return kept(`origin's ${s.branch} is at ${short(old)}, which the verified head does not contain`);
  // A branch new on origin (the usual per-task lane): every commit origin has nowhere yet is checked.
  const others = othersInPush(here, tr.top, full, old || NOT_ON_ORIGIN, { withTip: Boolean(old) });
  if (others === null) return kept(`the commits it would add to origin's ${s.branch} could not be read`);
  if (others) return kept(`origin's ${s.branch} or the commits it would gain are by ${others}, not only yours; push it yourself if that is right`);
  try {
    git(['push', `--force-with-lease=refs/heads/${s.branch}:${old}`, 'origin', `${full}:refs/heads/${s.branch}`], tr.top);
  } catch (e) {
    return kept(`the push failed (${firstLine(e)})`);
  }
  // The PR's base: its parent's branch in the stack, else the run's destination (never a diffBase sha).
  const parent = stack.find((x) => x !== s && x.branch === s.base);
  const base = parent ? parent.branch : t.into || m.destination;
  return { landed: { task: s.task, branch: s.branch, sha: full, tree: git(['rev-parse', `${full}^{tree}`], tr.top), ...(t.repo ? { repo: t.repo } : {}), pr: `gh pr create --base ${base} --head ${s.branch}` } };
}

// The run's tasks a result covers: its lanes, its integration and its stack, by id or by branch.
function resultTasks(m, result) {
  const lanes = isObj(result.tasks) ? result.tasks : {};
  const branches = new Set([...Object.values(lanes), result.integration, ...(Array.isArray(result.stack) ? result.stack : [])].filter(isObj).map((e) => e.branch));
  return Object.keys(m.tasks).filter((id) => Object.hasOwn(lanes, id) || branches.has(m.tasks[id].branch));
}

// Drop the claims on the worktrees of `tasks`: their workflow has returned, so none of their leads
// still writes. Another repo's workflow, or another chain's, may still be running, so only the landed
// result's tasks. A worktree this script cannot vouch for is skipped.
function releaseRunClaims(r, m, tasks) {
  const released = [];
  for (const task of tasks) {
    try {
      const { t, dest } = ownedWorktree(r, m, task);
      const gd = claimDir(dest, t);
      if (claim.readClaim(gd)) {
        claim.releaseClaim(gd);
        released.push(task);
      }
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
    }
  }
  return released;
}

async function land(r, run, file) {
  requireMain(r);
  const m = needRun(r, run);
  const { result } = loadResult(file);
  if (result.mode === 'plan') refuse('A plan run lands nothing.');
  // A fix run reviews nothing and integrates nothing, so its lanes' heads were never reviewed, nor
  // merged with the other lanes: a build relaunched from the saved reports re-verifies and lands them.
  if (result.mode !== 'build') refuse(`A fix run lands nothing: it runs no review and integrates nothing. Save it (worktree.js result <its output> --save ${run}), relaunch a build with the reports \`worktree.js result <that saved file> --save ${run} --reports\` prints, and land that build's result.`);
  const out = { run, style: m.style || 'working', landed: [], kept: [] };
  const landedTips = {};
  if (out.style === 'working') {
    let target;
    let members;
    if (result.integration) {
      const ig = result.integration;
      target = { branch: ig.branch, sha: ig.headSha, into: ig.into, verified: ig.verified, why: ig.why };
      members = Array.isArray(ig.merged) ? ig.merged : Object.keys(result.tasks || {});
    } else {
      const ready = Object.entries(result.tasks || {}).filter(([, e]) => isObj(e) && e.state === 'READY');
      if (ready.length !== 1) refuse(`The result has no integration and ${ready.length} READY tasks: a working-style run lands its verified integration head, or its one task's head.`);
      const [id, e] = ready[0];
      const t = m.tasks[id];
      if (!t || t.branch !== e.branch) refuse(`${e.branch || '(no branch)'} is not task ${id}'s branch in run ${run}; land each run's own result.`);
      target = { branch: e.branch, sha: e.headSha, into: t.into || m.destination, verified: e.verified, why: e.why };
      members = [id];
    }
    if (!isVerified(target.verified, target.sha)) refuse(`${target.branch} at ${short(target.sha)} is not verified (${target.why || 'the result says so'}); nothing lands.`);
    // A task the developer held after its integration never ships inside it: the verified head holds
    // its work, so the integration is rebuilt without it.
    const held = members.filter((id) => heldTask(m, id));
    if (held.length) refuse(`${held.join(', ')} ${held.length > 1 ? 'are' : 'is'} held (worktree.js mark ${run} hold --task <id>), but the verified head ${short(target.sha)} holds ${held.length > 1 ? 'their' : 'its'} work. Relaunch the build without ${held.length > 1 ? 'them' : 'it'}, on a fresh integration worktree, and land that result; or, once the developer releases the hold: worktree.js mark ${run} hold --task <id> --end.`);
    const owner = Object.values(m.tasks).find((t) => t.branch === target.branch);
    if (!owner) refuse(`${target.branch} is not a branch of run ${run}; land each run's own result.`);
    // Where it lands is the run's own record, never the result's word for it.
    const dest = owner.into || m.destination;
    if (target.into && target.into !== dest) refuse(`The result lands ${target.branch} into ${target.into}, but run ${run} lands into ${dest}; land each run's own result.`);
    target.into = dest;
    // A held task's work can be in the head without being in this wave's members: an earlier wave
    // landed it on the combined branch, which every integration merges first. A held task of this repo
    // refuses too when the head contains the tip it landed at (landedSha, recorded below: its branch
    // may have moved or been rebased since), or its current tip when it has commits of its own;
    // nothing is rebuilt here.
    const tr = taskRepo(r, owner);
    const contains = (sha) => tryGit(['merge-base', '--is-ancestor', sha, target.sha], tr.top) !== null;
    const inHead = Object.entries(m.tasks)
      .filter(([id, t]) => heldTask(m, id) && (t.repo || '') === (owner.repo || ''))
      .filter(([, t]) => {
        if (t.landedSha && contains(t.landedSha)) return true;
        const tip = tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${t.branch}`], tr.top);
        return Boolean(t.fromSha && tip && !merged.sameSha(tip, t.fromSha) && contains(tip));
      })
      .map(([id]) => id);
    if (inHead.length) refuse(`${inHead.join(', ')} ${inHead.length > 1 ? 'are' : 'is'} held, but the head ${short(target.sha)} already holds ${inHead.length > 1 ? 'their' : 'its'} work (an earlier wave landed it on ${dest}, which every integration merges first). Nothing lands: ${dest} must be rebuilt without it, with the developer, or the hold released: worktree.js mark ${run} hold --task <id> --end.`);
    // In the repo that task's worktree belongs to: a run that spans repos lands each from here.
    out.landed.push({ ...landWorking(tr, target), ...(owner.repo ? { repo: owner.repo } : {}) });
    // Each member's tip as it landed, when it has commits of its own: the check above reads it later.
    for (const id of members) {
      const t = m.tasks[id];
      const tip = t && tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${t.branch}`], tr.top);
      if (tip && !merged.sameSha(tip, t.fromSha)) landedTips[id] = tip;
    }
  } else {
    const stack = Array.isArray(result.stack) ? result.stack.filter(isObj) : [];
    if (!stack.length) refuse('The result has no stack: a per-task run lands its stack entries.');
    for (const s of stack) {
      const res = landTask(r, m, s, stack);
      if (res.landed) out.landed.push(res.landed);
      else out.kept.push(res.kept);
    }
  }
  const at = new Date().toISOString();
  if (out.landed.length) {
    updateManifest(r, run, (fresh) => {
      (fresh.landed = fresh.landed || []).push(...out.landed.map((x) => ({ at, ...x })));
      for (const [id, sha] of Object.entries(landedTips)) if (fresh.tasks[id]) fresh.tasks[id].landedSha = sha;
      return fresh;
    });
  }
  const fresh = needRun(r, run);
  // A held task is not this land's to tidy: its claim stays, and so does its worktree, whose branch
  // may already read as merged.
  const own = resultTasks(fresh, result).filter((id) => !heldTask(fresh, id));
  out.released = releaseRunClaims(r, fresh, own);
  // Remove only the result's own merged worktrees, never a sweep: another repo's workflow, another
  // chain's or a later wave's may still be running, and the lane's commits may already be on the base. The end-of-run sweep
  // takes the rest.
  out.cleanup = { removed: [], kept: [] };
  // A lane this result left blocked lands later, on its own: keep its worktree, even when its commits
  // are already on W (its tip then reads as merged).
  const lanes = isObj(result.tasks) ? result.tasks : {};
  const later = (id) => Object.hasOwn(lanes, id) && !(isObj(lanes[id]) && lanes[id].state === 'READY');
  for (const task of own.filter((id) => fresh.tasks[id].status === 'active' && !later(id))) {
    const res = await cleanupTask(r, fresh, task);
    if (res.waiting) out.cleanup.kept.push(res.waiting);
    else out.cleanup.removed.push({ task, ...res.removed });
  }
  return out;
}

// ---- level ----------------------------------------------------------------------------------------
// Bring a long-lived branch W level with its base, on origin and here: the one named, or the one
// checked out unless that is the base itself (where the working style keeps the main checkout, so
// there is nothing to level) or a short-lived branch. A fast-forward is a plain push. Anything else is
// a force push, which the approved plan allows here alone and only when nothing is lost: W here equals
// W on origin (nothing unpushed), merging W into the base changes nothing (lib/merged.js superseded),
// and every commit the move drops is the developer's own. The push names both shas literally, and its
// lease is origin's tip as just read. Outside these conditions it refuses, and the developer levels by
// hand.
async function level(r, { branch, to }) {
  requireMain(r);
  const cfg = configOf(r);
  const current = currentBranch(r);
  const W = branch || (current && !isTempBranch(cfg, current) && !lastingNames(cfg).includes(current) ? current : null);
  if (!W) {
    console.log(JSON.stringify({ branch: current, how: 'nothing to level: no long-lived branch is checked out here, and none was named (--branch <W>)' }, null, 2));
    return;
  }
  if (isTempBranch(cfg, W)) refuse(`${W} is a short-lived branch; level moves only your long-lived working branch.`);
  if (lastingNames(cfg).includes(W)) refuse(`${W} is a production or integration branch; level never moves those.`);
  const base = to || `origin/${cfg.branches.integration || cfg.branches.production}`;
  const tryHere = (args) => tryGit(args, r.top);
  if (tryHere(['fetch', '-q', 'origin']) === null) refuse('Could not fetch origin, so where W stands there is unknown. Retry once origin is reachable.');
  const live = tryHere(['ls-remote', 'origin', `refs/heads/${W}`]);
  if (live === null) refuse(`Could not read ${W}'s tip on origin.`);
  const old = (live.split(/\s+/)[0] || '').trim();
  if (!old) refuse(`origin has no ${W}; level moves a branch origin already has.`);
  const local = tryHere(['rev-parse', '--verify', '--quiet', `refs/heads/${W}`]);
  if (!merged.sameSha(local, old)) refuse(`Your ${W} here (${short(local)}) is not origin's ${W} (${short(old)}); push or pull first, so that leveling cannot lose anything unpushed.`);
  const neu = tryHere(['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
  if (!neu) refuse(`${base} is not a commit here.`);
  // The worktree with W checked out (often this main checkout) moves with it, so it must be clean.
  const entries = worktreeEntries(r.top);
  if (!entries) refuse('Could not list the worktrees, so where W is checked out is unknown.');
  const holder = entries.find((e) => e.branch === W);
  if (holder) {
    const dirty = tryGit(['status', '--porcelain', '--untracked-files=no'], holder.path);
    if (dirty === null || dirty) refuse(`${posix(holder.path)} has ${W} checked out with uncommitted changes${dirty === null ? ' (its status could not be read)' : ''}; commit or set them aside first.`);
  }
  const out = { branch: W, base, old, new: neu };
  if (merged.sameSha(old, neu)) {
    console.log(JSON.stringify({ ...out, how: `already level with ${base}` }, null, 2));
    return;
  }
  if (tryHere(['merge-base', '--is-ancestor', old, neu]) !== null) {
    git(['push', 'origin', `${neu}:refs/heads/${W}`], r.top);
    out.how = 'fast-forward';
  } else {
    if (!merged.superseded(old, neu, tryHere)) refuse(`${W} holds work ${base} does not have (merging ${W} into ${base} would change it), so leveling would lose it. Get that work into ${base} first, or level by hand.`);
    const count = tryHere(['rev-list', '--count', old, '--not', neu]);
    const log = tryHere(['log', merged.LOG_FORMAT, old, '--not', neu]);
    const commits = log === null ? null : merged.parseLog(log);
    if (count === null || commits === null || commits.length !== Number(count)) refuse(`Could not read the commits leveling would drop from ${W}; level it by hand.`);
    let who = merged.strangers(commits, merged.sessionIds(tryHere, ''));
    if (who.size) who = merged.strangers(commits, merged.sessionIds(tryHere, ghLogin(r.top)));
    if (who.size) refuse(`Leveling would drop commits by ${[...who].slice(0, 5).join(', ')}, not only yours; level it by hand if that is right. (If one of those is you under another name: git config --global --add agent.identity <name-or-email>.)`);
    git(['push', `--force-with-lease=refs/heads/${W}:${old}`, 'origin', `${neu}:refs/heads/${W}`], r.top);
    out.how = 'force push with a lease (everything on the old tip is already on the base)';
    out.dropped = commits.length;
  }
  try {
    if (holder) git(['reset', '--keep', neu], holder.path);
    else git(['branch', '-f', W, neu], r.top);
    out.local = holder ? `reset --keep in ${posix(holder.path)}` : `branch -f ${W}`;
  } catch (e) {
    out.local = `NOT moved (${firstLine(e)}); origin's ${W} is at ${short(neu)}: move yours there by hand`;
    process.exitCode = 1;
  }
  console.log(JSON.stringify(out, null, 2));
}

// ---- suite ----------------------------------------------------------------------------------------
// One heavy test suite (jest, vitest, pytest, turbo, tsc -b) at a time on this machine, for every run
// and every tool: parallel leads each starting a full suite starve the machine until they all stall.
// The lock is a directory under the OS temp dir (mkdir is atomic, so exactly one process makes it)
// holding owner.json { pid, at, cmd, cwd }, which the holder touches every 30 s. One whose owner
// process is gone is stale and taken over, and so is one whose owner.json went untouched for three
// heartbeats although its pid answers: Windows soon gives a killed suite's pid to another process. A
// waiter says who holds it at once and then every 30 s, so a stall watchdog sees progress, and gives
// up after --max-wait seconds (480 by default) with exit 75, so a caller held to a 10-minute shell call
// learns "lock busy" in time to retry instead of being killed. A suite started inside a suite (a plan
// check already wrapped, wrapped again) runs under its parent's lock: AGENT_TOOLING_SUITE_OWNER names
// the holder's pid for the child. The lock is released on every exit, signals included; a process
// killed outright leaves it behind, and the next waiter finds its owner gone or silent. It writes
// nothing in the repository.
const OWNERLESS_STALE_MS = 30000; // a lock with no readable owner (a crash right after mkdir)
const SUITE_OWNER_ENV = 'AGENT_TOOLING_SUITE_OWNER';
const LOCK_BUSY = 75; // EX_TEMPFAIL: try again
const DEFAULT_MAX_WAIT_S = 480;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readOwner(dir) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8'));
    return o && Number.isInteger(o.pid) && o.pid > 0 && typeof o.at === 'number' ? o : null;
  } catch {
    return null;
  }
}
const sameOwner = (a, b) => Boolean(a && b) && a.pid === b.pid && a.at === b.at;
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // it exists, under another user
  }
}
function oldDir(dir) {
  try {
    return Date.now() - fs.statSync(dir).mtimeMs > OWNERLESS_STALE_MS;
  } catch {
    return false;
  }
}
// How long the holder has not touched owner.json (0 when it cannot be read).
function silentFor(dir) {
  try {
    return Date.now() - fs.statSync(path.join(dir, 'owner.json')).mtimeMs;
  } catch {
    return 0;
  }
}

// Take a stale lock over: move it aside (rename is atomic, so one waiter wins), then make sure what
// moved is the lock judged stale; a lock someone made in that instant goes back. ponytail: should a
// third process make a new lock in that same instant, the put-back fails and two suites can overlap
// once. pid reuse can also keep a dead owner looking alive; the heartbeat names it, so a person can
// see it. An OS-level file lock is the upgrade for both.
function takeOver(dir, judged, why = '') {
  const aside = `${dir}.stale-${process.pid}-${Date.now()}`;
  try {
    fs.renameSync(dir, aside);
  } catch {
    return false; // another waiter moved it first, or it is busy
  }
  const moved = readOwner(aside);
  if (judged ? sameOwner(moved, judged) : !moved && oldDir(aside)) {
    fs.rmSync(aside, { recursive: true, force: true });
    console.error(`worktree.js suite: took over a stale suite lock${why ? ` (${why})` : judged ? ` (pid ${judged.pid} is gone)` : ''}.`);
    return true;
  }
  try {
    fs.renameSync(aside, dir);
  } catch {
    fs.rmSync(aside, { recursive: true, force: true });
  }
  return true;
}

// True once the lock is ours; false when --max-wait ran out first.
async function acquireSuiteLock(me, maxWaitMs) {
  const dir = io.suiteLock;
  const start = Date.now();
  let beat = 0;
  for (;;) {
    let made = false;
    try {
      fs.mkdirSync(dir);
      made = true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (made) {
      fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify(me));
      if (beat) console.error(`worktree.js suite: got the suite lock after ${dur(Date.now() - start)}.`);
      return true;
    }
    const owner = readOwner(dir);
    if ((owner ? !alive(owner.pid) : oldDir(dir)) && takeOver(dir, owner)) continue;
    if (owner && silentFor(dir) > 3 * io.heartbeatMs && takeOver(dir, owner, `pid ${owner.pid} answers, but its holder has been quiet for ${dur(silentFor(dir))}`)) continue;
    if (Date.now() - start >= maxWaitMs) {
      console.error(`worktree.js suite: lock busy: ${owner ? `pid ${owner.pid} has held the suite lock for ${dur(Date.now() - owner.at)}, running ${owner.cmd} in ${owner.cwd}` : 'another process holds the suite lock'}; gave up after ${dur(maxWaitMs)} (--max-wait). Exit ${LOCK_BUSY}: run the same command again.`);
      return false;
    }
    if (Date.now() - beat >= io.heartbeatMs) {
      beat = Date.now();
      console.error(owner ? `worktree.js suite: waiting for the suite lock; pid ${owner.pid} has held it for ${dur(beat - owner.at)}, running ${owner.cmd} in ${owner.cwd}.` : 'worktree.js suite: waiting for the suite lock, which another process is taking.');
    }
    await sleep(io.pollMs);
  }
}

// cmd.exe reads one command line: each word that needs it goes in double quotes (cmd treats & | < > ^
// inside quotes as text). ponytail: %NAME% is still expanded inside quotes, as cmd always does.
const cmdQuote = (a) => (/^[\w\-+=.,:/\\@]+$/.test(a) ? a : `"${String(a).replace(/"/g, '""')}"`);

async function suite(argv, { maxWaitS = DEFAULT_MAX_WAIT_S } = {}) {
  if (!argv.length) refuse('Usage: worktree.js suite [--max-wait <seconds>] -- <command> [args...]  (runs it once no other test suite on this machine holds the lock)');
  const me = { pid: process.pid, at: Date.now(), cmd: argv.join(' ').slice(0, 200), cwd: process.cwd() };
  // Inside a suite that holds the lock already (its child names it): run under that lock.
  const held = readOwner(io.suiteLock);
  const parent = Number(process.env[SUITE_OWNER_ENV]);
  const nested = Boolean(held) && held.pid === parent && alive(parent);
  if (!nested && !(await acquireSuiteLock(me, maxWaitS * 1000))) process.exit(LOCK_BUSY);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (sameOwner(readOwner(io.suiteLock), me)) fs.rmSync(io.suiteLock, { recursive: true, force: true });
  };
  process.on('exit', release);
  // The holder's heartbeat: a waiter takes over a lock whose owner.json goes quiet.
  if (!nested) {
    setInterval(() => {
      try {
        if (sameOwner(readOwner(io.suiteLock), me)) fs.utimesSync(path.join(io.suiteLock, 'owner.json'), new Date(), new Date());
      } catch {
        // gone: nothing to keep fresh
      }
    }, io.heartbeatMs).unref();
  }
  const env = { ...process.env, [SUITE_OWNER_ENV]: String(nested ? parent : process.pid) };
  const win = process.platform === 'win32';
  // npx, npm and the like are .cmd shims on Windows, which only a shell can start (see run-npx.js), so
  // there the command goes to cmd.exe as one quoted line.
  const child = win ? spawn(argv.map(cmdQuote).join(' '), { stdio: 'inherit', shell: true, windowsHide: true, env }) : spawn(argv[0], argv.slice(1), { stdio: 'inherit', env });
  let stopping = null;
  const stop = (sig) => {
    if (stopping) return;
    stopping = sig;
    // On Windows the child is cmd.exe: end it and everything it started.
    if (win && child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
    else child.kill(sig);
    setTimeout(() => process.exit(128 + (os.constants.signals[sig] || 1)), 10000).unref();
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => stop(sig));
  await new Promise(() => {
    child.on('error', (e) => {
      console.error(`worktree.js suite: could not start ${argv[0]} (${e.message}).`);
      process.exit(127);
    });
    child.on('exit', (code, signal) => process.exit(code !== null ? code : 128 + (os.constants.signals[signal || stopping] || 1)));
  });
}

// Each subcommand's usage, the flags that take a value, and the ones that stand alone. `--help`, `-h`
// or a flag the subcommand does not take prints its usage and exits 2 before anything runs: `sweep
// --help` once ran a real sweep. suite's own command, after `--` or its first plain word, is not read.
const USAGE = {
  'new-run': ['<slug> [--into <branch>] [--style working|per-task] [--ceiling <minutes>] [--about "<the tasks, in plain words>"]', ['--into', '--style', '--ceiling', '--about'], []],
  add: ['<run> <task> [--repo <path>] [--from <ref>] [--into <branch>] [--branch <name>]', ['--repo', '--from', '--into', '--branch'], []],
  remove: ['<run> <task> [--keep-branch]', [], ['--keep-branch']],
  release: ['<run> <task>  |  release --worktree <path> [--stopped]', ['--worktree'], ['--stopped']],
  cleanup: ['[<run>]', [], []],
  sweep: ['[--dry-run]', [], ['--dry-run']],
  level: ['[--branch <W>] [--to <ref>]', ['--branch', '--to'], []],
  suite: ['[--max-wait <seconds>] -- <command> [args...]', ['--max-wait'], []],
  mark: ['<run> <phase> [--end] [--task <id>] [--workflow <runId>] [--ready <file>]', ['--task', '--workflow', '--ready'], ['--end']],
  result: ['<workflow output file> [--task <id>[,<id>...]] [--reports] [--save <run>]', ['--task', '--save'], ['--reports']],
  progress: ['<wf_id or workflow folder>', [], []],
  land: ['<run> --result <saved result or workflow output file>', ['--result'], []],
  approval: ['<plan file>', [], []],
  list: ['[<run>]', [], []],
};
function checkFlags(cmd, rest) {
  const spec = USAGE[cmd];
  if (!spec) refuse(`Usage: worktree.js ${Object.keys(USAGE).join('|')} … (see the header of this file)`);
  const [usage, values, alone] = spec;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (cmd === 'suite' && (a === '--' || !a.startsWith('-'))) return;
    if (values.includes(a)) i++;
    else if (a.startsWith('-') && !alone.includes(a)) refuse(`Usage: worktree.js ${cmd} ${usage}${a === '--help' || a === '-h' ? '' : `  (${a} is not one of its options)`}`);
  }
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  checkFlags(cmd, rest);
  // Everything after `--` is the command, untouched; suite works from any checkout, or none.
  if (cmd === 'suite') {
    let opts = rest;
    let maxWaitS = DEFAULT_MAX_WAIT_S;
    if (opts[0] === '--max-wait') {
      maxWaitS = Number(opts[1]);
      if (!Number.isInteger(maxWaitS) || maxWaitS < 1 || maxWaitS > 86400) refuse('Usage: worktree.js suite --max-wait <whole seconds, 1 to 86400> -- <command> [args...]');
      opts = opts.slice(2);
    }
    return suite(opts[0] === '--' ? opts.slice(1) : opts, { maxWaitS });
  }
  if (cmd === 'approval') {
    // The hash an orchestrated build or fix carries as args.approval: the approved run plan's text with
    // LF line ends, trimmed, which is how the git-policy guard hashes the plan the transcript records
    // as approved. Needs no repository.
    if (!rest[0]) refuse('Usage: worktree.js approval <plan file>');
    let text;
    try {
      text = fs.readFileSync(path.resolve(rest[0]), 'utf8');
    } catch (e) {
      refuse(`Cannot read the plan file ${rest[0]}: ${firstLine(e)}`);
    }
    console.log(crypto.createHash('sha256').update(text.replace(/\r\n/g, '\n').trim()).digest('hex'));
    return;
  }
  const BOOLEAN = new Set(['--keep-branch', '--dry-run', '--end', '--reports', '--stopped']);
  const flag = (name) => {
    const i = rest.indexOf(name);
    return i === -1 ? null : rest[i + 1] || '';
  };
  const positional = rest.filter((a, i) => !a.startsWith('--') && !(i > 0 && rest[i - 1].startsWith('--') && !BOOLEAN.has(rest[i - 1])));
  const r = repoAt();

  if (cmd === 'new-run') {
    requireMain(r);
    const slug = positional[0];
    if (!slug || !NAME.test(slug)) refuse('Usage: worktree.js new-run <slug> [--into <branch>] [--style working|per-task]  (slug: lowercase letters, digits, dashes)');
    const style = flag('--style') || tryGit(['config', 'agent.branchStyle'], r.top) || 'working';
    if (!STYLES.includes(style)) refuse(`Unknown style "${style}": working or per-task (git config --global agent.branchStyle).`);
    const cfg = configOf(r);
    const lasting = lastingNames(cfg);
    // The working style's destination is the run's combined branch, unless --into names another.
    const into = flag('--into') || (style === 'working' ? null : cfg.branches.integration || cfg.branches.production);
    if (style === 'working' && into && lasting.includes(into)) refuse(`The working style merges tasks into the run's combined branch, never into ${into}; leave --into out, or use --style per-task.`);
    const ceiling = flag('--ceiling');
    if (ceiling !== null && !/^[1-9]\d{0,4}$/.test(ceiling)) refuse('Usage: worktree.js new-run <slug> --ceiling <minutes>  (the run\'s ceiling, 1.5 times the estimate, in whole minutes)');
    const created = new Date();
    const deadline = ceiling === null ? null : new Date(created.getTime() + Number(ceiling) * 60000).toISOString();
    // A name no run has yet: the suffix is drawn again until its manifest does not exist, under the
    // manifest lock, so a new run never writes over a live one.
    let run = null;
    let destination = null;
    for (let i = 0; i < 50 && !run; i++) {
      const name = `${slug}-${io.runSuffix()}`;
      updateManifest(r, name, () => {
        if (fs.existsSync(manifestPath(r, name))) return null;
        run = name;
        destination = into || combinedBranch(name);
        return { run, created: created.toISOString(), style, destination, ...(deadline ? { deadline } : {}), tasks: {} };
      });
    }
    if (!run) refuse(`Could not find an unused run name for "${slug}" after 50 tries; use another slug.`);
    // The manifest exists by now: a workflow copy that cannot be written (an unsynced script, a write
    // error) must not hide the run's name, so it is reported beside it.
    let workflow = null;
    let workflowError = null;
    try {
      workflow = writeRunWorkflow(r, run, flag('--about'));
    } catch (e) {
      workflowError = `the run's own workflow copy could not be written (${e instanceof Refusal ? e.message : firstLine(e)}); launch its builds by the synced .claude/workflows/orchestrate-run.js instead`;
      console.error(`worktree.js new-run: run ${run} is made, but ${workflowError}`);
    }
    console.log(JSON.stringify({ run, style, destination, ...(deadline ? { deadline } : {}), manifest: manifestPath(r, run), ...(workflow ? { workflow } : {}), ...(workflowError ? { workflowError } : {}) }));
  } else if (cmd === 'add') {
    requireMain(r);
    const [run, task] = positional;
    if (!run || !task || !NAME.test(task)) refuse('Usage: worktree.js add <run> <task> [--repo <path>] [--from <ref>] [--into <branch>] [--branch <name>]  (task: lowercase letters, digits, dashes)');
    const m = needRun(r, run);
    if (m.tasks[task] && m.tasks[task].status === 'active') refuse(`Task "${task}" already has a worktree: ${m.tasks[task].path}`);
    const style = m.style || 'working';
    const tr = flag('--repo') ? repoAt(path.resolve(flag('--repo'))) : r;
    requireMain(tr);
    const cfg = configOf(tr);
    const other = tr.top !== r.top;
    const lasting = lastingNames(cfg);
    const into = flag('--into') || (!other ? m.destination : style === 'working' ? combinedBranch(run) : cfg.branches.integration || cfg.branches.production);
    if (!into) refuse(`Could not tell the destination in ${tr.top}; name it with --into <branch>.`);
    if (style === 'working' && lasting.includes(into)) refuse(`The working style merges tasks into the run's combined branch, never into ${into}; in ${tr.top}, leave --into out.`);
    let branch = flag('--branch');
    if (style === 'per-task' && !branch) refuse('The per-task style names each task\'s branch: --branch feature/<slug> (or fix/..., chore/...).');
    if (branch) {
      if (tryGit(['check-ref-format', '--branch', branch], tr.top) === null) refuse(`"${branch}" is not a valid branch name.`);
      if (!isTempBranch(cfg, branch)) refuse(`"${branch}" has no short-lived prefix (${cfg.branches.tempPrefixes.join(', ')}); a task's branch is deleted once merged, so it must have one.`);
      if (tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], tr.top) !== null) refuse(`A local branch "${branch}" already exists; a task gets a new branch.`);
      const remote = tryGit(['ls-remote', 'origin', `refs/heads/${branch}`], tr.top);
      if (remote === null) refuse(`Could not check whether origin already has "${branch}"; a task gets a new branch.`);
      if (remote) refuse(`origin already has "${branch}"; a task gets a new branch.`);
    } else branch = `wt/${run}/${task}`;
    const rel = path.join(WORKTREES, `${run}-${task}`);
    const dest = path.join(tr.top, rel);
    if (style === 'working' && into === combinedBranch(run)) startCombined(tr, cfg, into);
    const from = flag('--from') || into;
    // The commit the worktree starts at, resolved once: the task's diffBase is copied from it, never typed.
    const fromSha = tryGit(['rev-parse', '--verify', '--quiet', `${from}^{commit}`], tr.top);
    if (fromSha === null) refuse(`Cannot branch from "${from}" in ${tr.top}: no such commit.`);
    excludeWorktrees(tr);
    git(['worktree', 'add', '-b', branch, dest, fromSha], tr.top);
    git(['worktree', 'lock', '--reason', `agent-run ${run} task ${task}`, dest], tr.top);
    const copied = copyIncludes(tr.top, dest);
    const entry = { ...(other ? { repo: posix(tr.top) } : {}), branch, path: posix(rel), from, fromSha, into, status: 'active', added: new Date().toISOString() };
    updateManifest(r, run, (fresh) => {
      if (!fresh) refuse(`Run ${run}'s manifest disappeared while ${task} was added; its worktree is ${posix(dest)}, locked to the run.`);
      fresh.tasks[task] = entry;
      return fresh;
    });
    const abs = posix(dest);
    console.log(JSON.stringify({ run, task, repo: posix(tr.top), branch, path: abs, from, fromSha, into, copiedIncludes: copied, next: `The lead for this task works only in "${abs}": every command as cd "${abs}" && ..., every file under it. Its diffBase is ${fromSha}.` }, null, 2));
  } else if (cmd === 'remove') {
    requireMain(r);
    const [run, task] = positional;
    if (!run || !task) refuse('Usage: worktree.js remove <run> <task> [--keep-branch]');
    const m = needRun(r, run);
    console.log(JSON.stringify(await removeTask(r, m, task, { keepBranch: rest.includes('--keep-branch') }), null, 2));
  } else if (cmd === 'release' && flag('--worktree') !== null) {
    // A worktree outside a run (no manifest): any linked worktree of a repository. A live owner keeps
    // its claim unless the main agent says it stopped that agent (--stopped).
    requireMain(r);
    const target = flag('--worktree');
    if (!target) refuse('Usage: worktree.js release --worktree <path> [--stopped]');
    const wr = repoAt(path.resolve(target));
    if (wr.isMain) refuse(`Refusing: ${posix(wr.top)} is a main checkout, not a linked worktree; it holds no agent's claim.`);
    const owned = claim.readClaim(wr.gitDir);
    if (!owned) {
      console.log(JSON.stringify({ worktree: posix(wr.top), released: false, note: 'there was no claim' }, null, 2));
      return;
    }
    const live = claim.isFresh(owned);
    if (live && !rest.includes('--stopped')) refuse(`Refusing: ${owned.agent} still looks live in ${posix(wr.top)} (its last ref write was ${dur(Date.now() - owned.at)} ago, and its transcript does not show it finished). Stop that agent first (TaskStop), then: node .claude/scripts/worktree.js release --worktree "${posix(wr.top)}" --stopped`);
    claim.releaseClaim(wr.gitDir);
    console.log(JSON.stringify({ worktree: posix(wr.top), released: true, heldBy: owned.agent, lastRefWrite: new Date(owned.at).toISOString(), wasFresh: live }, null, 2));
  } else if (cmd === 'release') {
    requireMain(r);
    const [run, task] = positional;
    if (!run || !task) refuse('Usage: worktree.js release <run> <task>');
    const m = needRun(r, run);
    const { t, dest } = ownedWorktree(r, m, task);
    const dir = claimDir(dest, t);
    const held = claim.readClaim(dir);
    claim.releaseClaim(dir);
    console.log(JSON.stringify(held ? { run, task, released: true, heldBy: held.agent, lastRefWrite: new Date(held.at).toISOString(), wasFresh: claim.isFresh(held) } : { run, task, released: false, note: 'there was no claim' }, null, 2));
  } else if (cmd === 'cleanup') {
    requireMain(r);
    // Every active task whose work is merged goes, worktree and branches; the rest are listed as waiting.
    const report = { removed: [], waiting: [] };
    for (const run of runNames(r, positional[0])) {
      const m = needRun(r, run);
      for (const [task, t] of Object.entries(m.tasks)) {
        if (t.status !== 'active') continue;
        const res = await cleanupTask(r, m, task);
        if (res.removed) report.removed.push(res.removed);
        else report.waiting.push(res.waiting);
      }
    }
    console.log(JSON.stringify(report, null, 2));
  } else if (cmd === 'sweep') {
    console.log(JSON.stringify(await sweep(r, { dryRun: rest.includes('--dry-run') }), null, 2));
  } else if (cmd === 'level') {
    await level(r, { branch: flag('--branch'), to: flag('--to') });
  } else if (cmd === 'mark') {
    // The run's record: a phase starting (or ending, with --end), a workflow's run id, and each task's
    // workflow entry. The timings calibrate the next run's estimate; the saved entries feed a relaunch
    // after a restart (args.reports, from `result --reports`), which the workflow re-checks.
    requireMain(r);
    const [run, phase] = positional;
    if (!run || !phase || !NAME.test(phase)) refuse('Usage: worktree.js mark <run> <phase> [--end] [--task <id>] [--workflow <runId>] [--ready <workflow task entry json file>]  (phase: lowercase letters, digits, dashes)');
    const task = flag('--task');
    let ready = null;
    if (flag('--ready') !== null) {
      if (!task) refuse('--ready needs --task <id>.');
      try {
        ready = JSON.parse(fs.readFileSync(path.resolve(flag('--ready')), 'utf8'));
      } catch (e) {
        refuse(`--ready: ${firstLine(e)}`);
      }
      ready = workflowEntry(ready, '--ready');
    }
    const entry = { phase, at: new Date().toISOString(), ...(rest.includes('--end') ? { end: true } : {}), ...(task ? { task } : {}), ...(flag('--workflow') ? { workflow: flag('--workflow') } : {}) };
    const m = updateManifest(r, run, (fresh) => {
      if (!fresh) needRun(r, run);
      if (task !== null && !(fresh.tasks[task] || {}).branch) refuse(`No task "${task}" in run ${run}.`);
      const ambiguous = entry.end && !entry.workflow ? openStarts(fresh.marks, entry) : [];
      if (ambiguous.length > 1 && !ambiguous.includes('')) refuse(`Several ${phase} phases${task ? ` of ${task}` : ''} are open (${ambiguous.join(', ')}); end one with --workflow <id>.`);
      if (ready) saveEntry(fresh.tasks[task], ready);
      (fresh.marks = fresh.marks || []).push(entry);
      return fresh;
    });
    console.log(JSON.stringify({ run, ...entry, timings: phaseTimings(m.marks) }));
  } else if (cmd === 'result') {
    if (!positional[0]) refuse('Usage: worktree.js result <workflow output file> [--task <id>[,<id>...]] [--reports] [--save <run>]');
    console.log(JSON.stringify(resultCommand(r, positional[0], { task: flag('--task'), reports: rest.includes('--reports'), save: flag('--save') }), null, 2));
  } else if (cmd === 'progress') {
    if (!positional[0]) refuse('Usage: worktree.js progress <wf_id or workflow folder>');
    console.log(JSON.stringify(progress(r, positional[0]), null, 2));
  } else if (cmd === 'land') {
    if (!positional[0] || !flag('--result')) refuse('Usage: worktree.js land <run> --result <saved result or workflow output file>');
    console.log(JSON.stringify(await land(r, positional[0], flag('--result')), null, 2));
  } else if (cmd === 'list') {
    const now = Date.now();
    console.log(JSON.stringify(runNames(r, positional[0]).map((run) => readManifest(r, run)).filter(Boolean).map((m) => ({ ...m, timings: phaseTimings(m.marks), ...(m.deadline ? { overCeiling: now > Date.parse(m.deadline) } : {}) })), null, 2));
  } else {
    refuse('Usage: worktree.js new-run|add|remove|release|cleanup|sweep|level|suite|mark|result|progress|land|approval|list … (see the header of this file)');
  }
}

// Each phase's duration in minutes, from a start mark to the end mark of the same phase, task and
// workflow id: two build workflows of one run (two per-task chains) each get their own. An end mark
// with no workflow id closes the single open start of its phase and task (a start with no workflow id
// first); `mark` refuses one that could close several.
const markKey = (k, workflow) => `${k.phase}\u0000${k.task || ''}\u0000${workflow || ''}`;
function startFor(open, k) {
  if (k.workflow) return markKey(k, k.workflow);
  const prefix = markKey(k, '');
  const keys = [...open.keys()].filter((key) => key.startsWith(prefix));
  return keys.length === 1 ? keys[0] : prefix;
}
function pairMarks(marks = []) {
  const open = new Map();
  const out = [];
  for (const k of marks) {
    const key = k.end ? startFor(open, k) : markKey(k, k.workflow);
    if (!k.end) open.set(key, k.at);
    else if (open.has(key)) {
      const workflow = key.split('\u0000')[2];
      out.push({ phase: k.phase, ...(k.task ? { task: k.task } : {}), ...(workflow ? { workflow } : {}), minutes: Math.round((Date.parse(k.at) - Date.parse(open.get(key))) / 6000) / 10 });
      open.delete(key);
    }
  }
  return { out, open };
}
function phaseTimings(marks) {
  return pairMarks(marks).out;
}
// A task the developer said to hold: a `mark <run> hold --task <id>` with no --end after it.
const heldTask = (m, task) => openStarts(m.marks, { phase: 'hold', task }).length > 0;
// The workflow ids ('' for none) of the open starts an end mark of this phase and task could close.
function openStarts(marks, k) {
  const prefix = markKey(k, '');
  return [...pairMarks(marks).open.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length));
}

// A task entry of the workflow's result ({ state, headSha, verified, unresolved, prFragment, ... }),
// the shape args.reports takes. A lead's own READY report (status, checks, no unresolved) is refused:
// relaunched from it, a run would drop the task's unresolved findings and its PR fragment.
function workflowEntry(x, who) {
  const state = isObj(x) ? x.state : null;
  if (!['READY', 'BLOCKED'].includes(state)) refuse(`${who}: not a workflow task entry (its state must be READY or BLOCKED)${isObj(x) && x.status ? "; a lead's own report is not one: save the workflow's result with worktree.js result <output> --save <run>" : ''}.`);
  if (!Array.isArray(x.unresolved) || typeof x.prFragment !== 'string' || !('verified' in x)) {
    refuse(`${who}: not a workflow task entry (it needs unresolved, prFragment and verified); save the workflow's result with worktree.js result <output> --save <run>.`);
  }
  return x;
}
// Saving a BLOCKED entry keeps the task's last READY under lastReady, which a relaunch starts from.
function saveEntry(t, e) {
  const { lastReady: _drop, ...entry } = e;
  const prev = t.ready;
  const lastReady = prev && (prev.state === 'READY' ? prev : prev.lastReady);
  t.ready = entry.state === 'BLOCKED' && lastReady ? { ...entry, lastReady } : entry;
}

function cli(argv) {
  return main(argv).catch((e) => {
    console.error(e instanceof Refusal ? e.message : `worktree.js: ${e && e.stack ? e.stack : e}`);
    process.exitCode = e instanceof Refusal && /^Usage:/.test(e.message) ? 2 : 1;
  });
}

if (require.main === module) cli(process.argv.slice(2));

module.exports = { io, cli, folderMissing };
