'use strict';
// Which gitignored files would be LOST if a worktree were removed. Shared by check-git-policy.js
// (which asks before `git worktree remove`, `ExitWorktree` remove and `git clean -x`) and by
// .claude/scripts/worktree.js (which refuses to remove a worktree until they are safe). Vendored
// by Marshal's sync.js; change it upstream.
//
// Why this exists: `git status` never shows ignored files, and `git worktree remove` deletes them
// silently. On 2026-09-30 that deleted the only copy of a hand-built expected-results file. A file
// is safe when it is rebuildable (dependencies, build output, caches) or an identical copy already
// sits at the same path in the main checkout; anything else is at risk.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Directory names whose contents are always rebuildable, and file suffixes likewise. A repo can
// add more in repo.json (`worktrees.rebuildable`), never remove these.
const REBUILDABLE_DIRS = [
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.turbo',
  '.cache',
  'coverage',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.parcel-cache',
  '.vite',
  'target',
];
const REBUILDABLE_SUFFIXES = ['.pyc', '.tsbuildinfo', '.eslintcache', '.DS_Store', '.log'];
// Paths from the worktree root whose contents are disposable: the context autopilot's handoff notes
// and state, scratch for one session that no other checkout needs.
const DISPOSABLE_PREFIXES = ['.agent-tooling/handoff/'];
const ENUMERATE_CAP = 2000;

function git(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 20000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function isRebuildable(rel, extra = []) {
  const norm = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (DISPOSABLE_PREFIXES.some((p) => norm.startsWith(p))) return true;
  const parts = norm.split('/').filter(Boolean);
  const dirs = REBUILDABLE_DIRS.concat(extra.filter((p) => !p.startsWith('*')));
  if (parts.some((p) => dirs.includes(p))) return true;
  const suffixes = REBUILDABLE_SUFFIXES.concat(extra.filter((p) => p.startsWith('*')).map((p) => p.slice(1)));
  return suffixes.some((s) => rel.endsWith(s));
}

// How many bytes one process may read comparing worktree files with their main-checkout copies.
// The guard runs inside a hook timeout, and ignored data files can run to hundreds of megabytes
// (one report input was 171 MB), so a file the budget cannot cover is treated as at risk.
const COMPARE = { budget: 256 * 1024 * 1024 };
const CHUNK = 1024 * 1024;

// Identical content, compared chunk by chunk and stopping at the first difference.
function sameFile(a, b) {
  let fa = null;
  let fb = null;
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    if (sa.size > COMPARE.budget) return false;
    COMPARE.budget -= sa.size;
    fa = fs.openSync(a, 'r');
    fb = fs.openSync(b, 'r');
    const ba = Buffer.allocUnsafe(CHUNK);
    const bb = Buffer.allocUnsafe(CHUNK);
    for (let pos = 0; pos < sa.size; ) {
      const na = fs.readSync(fa, ba, 0, CHUNK, pos);
      const nb = fs.readSync(fb, bb, 0, CHUNK, pos);
      if (na === 0 || na !== nb) return false;
      if (ba.compare(bb, 0, nb, 0, na) !== 0) return false;
      pos += na;
    }
    return true;
  } catch {
    return false;
  } finally {
    for (const fd of [fa, fb]) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // already closed
        }
      }
    }
  }
}

// The main checkout of the repository `dir` belongs to (null for a bare repository).
function mainCheckout(dir) {
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], dir).trim();
  return path.basename(common) === '.git' ? path.dirname(common) : null;
}

// { atRisk: [rel...], truncated: bool, error: string|null } for the worktree at `worktreeDir`.
// `copySuffix` (worktree.js passes `.<run>-<task>`): an identical copy at `<path><copySuffix>` in the
// main checkout is safe too. The orchestrate skill writes a lead's file there when the main checkout
// already holds a different one at the same path, and without this the worktree could never go.
function ignoredAtRisk(dir, { extraRebuildable = [], mainRoot, copySuffix = '' } = {}) {
  let main = mainRoot;
  let worktreeDir;
  try {
    // Work from the worktree's TOP level: status paths are root-relative, but a pathspec is read
    // relative to the cwd, so starting in a subdirectory once made the check see nothing.
    worktreeDir = git(['rev-parse', '--show-toplevel'], dir).trim();
    if (!main) main = mainCheckout(worktreeDir);
  } catch (e) {
    return { atRisk: [], truncated: false, error: `not a git worktree (${String(e.message || e).slice(0, 120)})` };
  }
  let status;
  try {
    // traditional: a fully ignored directory is listed once (`dir/`), so node_modules costs one line.
    status = git(['status', '--porcelain=v1', '-z', '--ignored=traditional', '--untracked-files=normal'], worktreeDir);
  } catch (e) {
    return { atRisk: [], truncated: false, error: String(e.message || e).slice(0, 160) };
  }
  const candidates = [];
  let truncated = false;
  for (const entry of status.split('\0')) {
    if (!entry.startsWith('!! ')) continue;
    const rel = entry.slice(3);
    if (isRebuildable(rel, extraRebuildable)) continue;
    if (!rel.endsWith('/')) {
      candidates.push(rel);
      continue;
    }
    // An ignored directory with a name we do not recognise: look inside, bounded.
    let files = [];
    try {
      files = git(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', rel], worktreeDir)
        .split('\0')
        .filter(Boolean);
    } catch {
      files = [rel];
    }
    for (const f of files) {
      if (candidates.length >= ENUMERATE_CAP) {
        truncated = true;
        break;
      }
      if (!isRebuildable(f, extraRebuildable)) candidates.push(f);
    }
  }
  const copiedTo = (rel, suffix) => sameFile(path.join(worktreeDir, rel), path.join(main, rel + suffix));
  const atRisk = candidates.filter((rel) => !(main && path.resolve(main) !== path.resolve(worktreeDir) && (copiedTo(rel, '') || (copySuffix && copiedTo(rel, copySuffix)))));
  return { atRisk, truncated, error: null, mainRoot: main };
}

module.exports = { ignoredAtRisk, isRebuildable, mainCheckout, sameFile, COMPARE, REBUILDABLE_DIRS, REBUILDABLE_SUFFIXES, DISPOSABLE_PREFIXES };
