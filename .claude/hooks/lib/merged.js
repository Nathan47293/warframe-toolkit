'use strict';
// Is a branch provably merged, and provably the developer's, so that deleting it loses nobody's work?
// Shared by the git-policy guard (an agent's `git branch -D` and `git push --delete`) and worktree.js
// (a run's cleanup, the sweep, leveling the working branch), so they can never judge the same branch
// differently.
//
// Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.
//
// It reads only git and GitHub, never a run manifest: a manifest is a plain file any agent can edit,
// so trusting one would let an agent call any branch "merged". A tip is merged when it is an ancestor
// of a lasting branch on origin (production, integration, or the checkout's own branch when that is
// not a temp branch), when it is superseded by one (everything on it is already there: cherry-picked,
// squash-merged, re-applied; see `superseded`), or when it is the head of a PR merged into production
// or integration (a squash merge leaves no ancestry). A PR merged into anything else, a parent branch
// in a stack say, has not reached a lasting branch, so it does not count.
//
// It also owns the commit-identity helpers the merge and push rules read authorship with.

const fs = require('node:fs');
const path = require('node:path');

const CO_AUTHOR = /^co-authored-by:\s*(.*?)\s*<([^>]+)>\s*$/gim;
// `git log` with each commit as email, name and message, separated by bytes a person never types.
const LOG_FORMAT = '--format=%ae%x1f%an%x1f%B%x1e';

// `git log` in LOG_FORMAT: one { email, name, body } per commit. A \x1f inside a message stays in the
// body (cutting it there once hid a Co-authored-by line after it); a \x1e inside a message splits a
// record, which only a caller that knows how many commits it asked for can notice, so callers compare
// the count (`rev-list --count`).
function parseLog(out) {
  return String(out)
    .split('\x1e')
    .map((s) => s.replace(/^\s+/, ''))
    .filter(Boolean)
    .map((s) => {
      const [email = '', name = '', ...body] = s.split('\x1f');
      return { email, name, body: body.join('\x1f') };
    });
}

// The session developer: the gh login, git's user.email and any `agent.identity` values (a
// developer's gh login and commit name can differ), lower-cased. A name alone is never trusted:
// anyone can set one. `tryGit(args)` returns stdout or null.
function sessionIds(tryGit, login) {
  return new Set(
    [login, tryGit(['config', 'user.email'])]
      .concat((tryGit(['config', '--get-all', 'agent.identity']) || '').split(/\r?\n/))
      .map((s) => String(s || '').trim().toLowerCase())
      .filter(Boolean),
  );
}

// The authors and co-authors of local commits who are not in `ids`. A local commit names no GitHub
// login, so its author is known by email, and a GitHub noreply address also gives its login.
function strangers(commits, ids) {
  const out = new Set();
  for (const c of commits) {
    const email = c.email.trim().toLowerCase();
    const noreply = /^(?:\d+\+)?([^@\s]+)@users\.noreply\.github\.com$/.exec(email);
    if (!ids.has(email) && !(noreply && ids.has(noreply[1]))) out.add(c.name || c.email || 'unknown');
    for (const t of c.body.matchAll(CO_AUTHOR)) if (!ids.has(t[2].toLowerCase())) out.add(t[1] || t[2]);
  }
  return out;
}

// The lasting branches a merged tip must sit in, as remote-tracking refs: production, integration,
// and the checkout's own branch when it is not a temp branch. Never HEAD as such: checking out a
// throwaway branch at the tip would make anything look merged.
function lastingRefs({ production = [], integration = null, current = null, isTemp = () => false }) {
  const names = [...production, integration];
  if (current && !isTemp(current)) names.push(current);
  return [...new Set(names.filter(Boolean))].map((b) => `refs/remotes/origin/${b}`);
}

const sameSha = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();

// The empty tree, per object format: as `--attr-source` it means "no attributes at all", and git
// knows it without the object being stored.
const EMPTY_TREE = {
  sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
  sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321',
};
// The null device as core.attributesFile: Linux reads /dev/null, and Git for Windows maps the same
// spelling to NUL (and a missing file reads as empty, so no spelling could bring attributes back).
const NULL_DEVICE = '/dev/null';
const MERGE_DRIVER = /^merge\..+\.driver$/i;

// A merge judge for this repository, or null when none can be trusted here. `merge(tip, ref)` merges
// `tip` into `ref` with no attributes from anywhere (the empty tree as the attribute source, the null
// device as the global attributes file) and says whether the result is exactly `ref`'s tree.
// Attributes choose merge drivers: a configured driver (`merge.<name>.driver`) can return anything,
// and the built-in `union` quietly keeps both sides of a conflict, so either could make real work on
// the tip look merged already. The repository's own info/attributes cannot be switched off from the
// command line, so its presence, like any configured driver, means no judge at all.
function neutralMerger(tryGit) {
  const [format = '', common = ''] = (tryGit(['rev-parse', '--show-object-format', '--path-format=absolute', '--git-common-dir']) || '').split(/\r?\n/).map((s) => s.trim());
  const empty = EMPTY_TREE[format];
  if (!empty || !common || fs.existsSync(path.join(common, 'info', 'attributes'))) return null;
  const config = tryGit(['config', '--list', '--name-only']);
  if (config === null || config.split(/\r?\n/).some((k) => MERGE_DRIVER.test(k.trim()))) return null;
  return (tip, ref) => {
    // A clean merge exits 0 (a conflict exits 1, unrelated histories 128) and prints its tree first.
    const out = tryGit([`--attr-source=${empty}`, '-c', `core.attributesFile=${NULL_DEVICE}`, 'merge-tree', '--write-tree', ref, tip]);
    const tree = out && out.split(/\r?\n/)[0].trim();
    return Boolean(tree) && sameSha(tree, tryGit(['rev-parse', '--verify', '--quiet', `${ref}^{tree}`]));
  };
}

// Is everything on `tip` already on `ref`? True when merging `tip` into `ref` changes nothing, so a
// cherry-picked, squash-merged or re-applied branch counts, and a branch with even one real change
// of its own does not. `tryGit(args)` returns stdout or null.
function superseded(tip, ref, tryGit) {
  const merge = neutralMerger(tryGit);
  return Boolean(merge) && merge(tip, ref);
}

// { merged, via } for the commit `tip` (a full sha). `tryGit(args)` returns stdout or null;
// `mergedPrs()` lists the branch's merged PRs as [{ headRefOid, baseRefName }] (it may throw or
// reject, and is called only when no lasting branch holds the tip); `bases` are the PR bases that
// count (production and integration).
async function provablyMerged(tip, { tryGit, refs, mergedPrs, bases }) {
  const via = (r) => r.replace(/^refs\/remotes\//, '');
  for (const r of refs) if (tryGit(['merge-base', '--is-ancestor', tip, r]) !== null) return { merged: true, via: via(r) };
  const merge = refs.length ? neutralMerger(tryGit) : null;
  if (merge) for (const r of refs) if (merge(tip, r)) return { merged: true, via: `${via(r)} (superseded)` };
  if (!mergedPrs) return { merged: false };
  const prs = await mergedPrs();
  const hit = (prs || []).find((p) => bases.includes(p.baseRefName) && sameSha(p.headRefOid, tip));
  return hit ? { merged: true, via: `a PR merged into ${hit.baseRefName}` } : { merged: false };
}

// The commits a merged branch carries, the tip's included, as parseLog gives them, or null when they
// cannot be read (or number more than 200). A merged branch's commits already sit on its base, so its
// own are those the base did not have before the merge: for each of `refs` (remote-tracking, as
// lastingRefs gives them) that holds the tip, what the merge that brought it in added (the oldest
// commit on that ref's first-parent line that descends from the tip; its first parent is the base
// before it); for each one that does not (squashed or cherry-picked, so superseded), what that ref
// does not hold. A tip on a ref's own first-parent line (a fast-forward) leaves only the tip itself.
// The whole set counts: a branch whose tip is the developer's merge or fix on top of a teammate's
// commits is not the developer's to delete (2026-10-26).
const MAX_BRANCH_COMMITS = 200;
function branchCommits(tryGit, tip, refs) {
  const not = [];
  const list = (args) => (tryGit(args) || '').split(/\s+/).filter(Boolean);
  for (const r of refs) {
    if (tryGit(['merge-base', '--is-ancestor', tip, r]) === null) {
      if (tryGit(['rev-parse', '--verify', '--quiet', r]) !== null) not.push(r);
      continue;
    }
    const after = new Set(list(['rev-list', '--ancestry-path', `${tip}..${r}`]));
    const merge = list(['rev-list', '--first-parent', `${tip}..${r}`]).filter((c) => after.has(c)).pop();
    not.push(merge ? `${merge}^1` : tip);
  }
  const range = [`--max-count=${MAX_BRANCH_COMMITS + 1}`, tip, '--not', ...not];
  const count = tryGit(['rev-list', '--count', ...range]);
  const out = tryGit(['log', LOG_FORMAT, ...range]);
  const head = tryGit(['log', LOG_FORMAT, '-1', tip]);
  if (count === null || out === null || head === null || Number(count) > MAX_BRANCH_COMMITS) return null;
  const commits = parseLog(out);
  // A separator byte inside a message splits its record: git's own count says whether they match.
  return commits.length === Number(count) ? commits.concat(parseLog(head)) : null;
}

module.exports = { CO_AUTHOR, LOG_FORMAT, EMPTY_TREE, NULL_DEVICE, parseLog, sessionIds, strangers, lastingRefs, provablyMerged, superseded, branchCommits, sameSha };
