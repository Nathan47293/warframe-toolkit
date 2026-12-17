#!/usr/bin/env node
// Tests for check-git-policy.js. Vendored by Marshal's sync.js; run directly (CI runs it
// through run-tests.js):
//   node .claude/hooks/check-git-policy.test.js
//
// Layers:
//   1. Parsers (push options and refspecs, merge flags, git's global options).
//   2. The decision table, driven through `decide(payload, deps)` with FAKE git and gh, so every row
//      (identity split, bot co-authors, the head-moved race, CI states, the review helper, the
//      deadline) is exercised offline and deterministically.
//   3. The real entrypoint, spawned with each runtime's envelope, in a throwaway fixture repo with a
//      local bare origin: pushes, the integration back-merge, deletions and the ignored-files check
//      against real git.
// `node check-git-policy.test.js table` runs layers 1 and 2 without the slow parts (the deadline
// waits, the fixture repo, the missing-core copy), so a mutation case the table catches pays only
// for the table.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const policy = require('./check-git-policy.js');
const core = require('./lib/guard-core.js');
const repoConfig = require('./lib/repo-config.js');
const confirmations = require('./lib/confirmations.js');

// Cursor's confirmation codes go to a throwaway store (the hooks spawned below inherit it), never
// the developer's own.
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-confirm-'));
process.env.AGENT_TOOLING_CONFIRMATIONS_DIR = STORE;
process.on('exit', () => fs.rmSync(STORE, { recursive: true, force: true }));
const CONV = 'conv-git-policy-test';
const PART = process.argv[2] || 'all';

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

// ---- 1. Parsers ---------------------------------------------------------------------------------

{
  const p = policy.parsePush(['-fu', 'origin', 'feat']);
  check(p.force && p.positional.join(' ') === 'origin feat', 'parsePush: a short-flag cluster sets force and keeps the positionals');
  check(policy.parsePush(['--force-with-lease=feat:abc', 'origin', 'feat']).force, 'parsePush: --force-with-lease=… is a force');
  check(policy.parsePush(['-o', 'ci.skip', 'origin', 'feat']).positional.join(' ') === 'origin feat', 'parsePush: -o takes its value');
  check(policy.parsePush(['--delete', 'origin', 'x']).del, 'parsePush: --delete');
  check(policy.parsePush(['-n', 'origin', 'x']).dryRun, 'parsePush: -n is a dry run');
  check(policy.parsePush(['--', 'origin', '-weird']).positional[1] === '-weird', 'parsePush: everything after -- is positional');
  const r = policy.parseRefspec('+HEAD:refs/heads/main');
  check(r.force && r.src === 'HEAD' && r.dst === 'refs/heads/main', 'parseRefspec: + forces, src:dst splits');
  check(policy.parseRefspec(':old').del, 'parseRefspec: an empty source deletes');
  const m = policy.parseMerge(['12', '--merge', '--match-head-commit', 'abc', '-d', '--body', 'x --admin']);
  check(m.selector === '12' && m.methods.join() === 'merge' && m.matchHead === 'abc' && m.deleteBranch && !m.admin, 'parseMerge: values are consumed, so a --admin inside --body is not a flag');
  check(policy.parseMerge(['--match-head-commit=abc', '-s']).matchHead === 'abc', 'parseMerge: attached --flag=value');
  check(policy.parseMerge(['-Rowner/x', '--merge']).repo === 'owner/x', 'parseMerge: attached -R');
  // Short flags are read as gh reads them: booleans one by one, then a value flag takes the rest.
  const db = policy.parseMerge(['42', '--merge', '-db', 'msg']);
  check(db.deleteBranch && db.methods.join() === 'merge' && db.selector === '42', 'parseMerge: a -d inside a cluster deletes the branch, and -b takes the next word');
  const dmr = policy.parseMerge(['-dmR=owner/x']);
  check(dmr.deleteBranch && dmr.methods.join() === 'merge' && dmr.repo === 'owner/x', 'parseMerge: -dmR=… reads all three');
  const api = policy.parseApi(['--field=base=main', '-iXPUT', '-f=x=1', 'repos/o/r/merges']);
  check(api.method === 'PUT' && api.fields.join() === 'base=main,x=1' && api.positional.join() === 'repos/o/r/merges', 'parseApi: --field=…, a clustered -X and -f=… are all read');
  check(policy.parseApi(['-X=get', 'x']).method === 'GET', 'parseApi: -X=… is the method, without its =');
  check(policy.parseApi(['--jq', 'graphql', 'repos/o/r']).positional.join() === 'repos/o/r', "parseApi: an option's value is not the endpoint");
  check(policy.splitGitGlobal(['git', '--config-env=push.default=PD', 'push']).pushOverride, 'splitGitGlobal: --config-env=… overrides push configuration');
  // git takes any unambiguous prefix of a long option.
  check(policy.parsePush(['--dele', 'origin', 'x']).del && policy.parsePush(['--mir', 'origin']).mirror, 'parsePush: --dele is --delete and --mir is --mirror');
  const amb = policy.parsePush(['--d', 'origin', 'x']);
  check(!amb.del && !amb.dryRun, 'parsePush: --d is ambiguous (git refuses it), so it is neither --delete nor --dry-run');
  check(policy.parsePush(['--rep', 'upstream', 'x']).positional.join(' ') === 'upstream x', 'parsePush: an abbreviated --repo still takes its value');
  check(policy.splitGitGlobal(['git', '-C', 'x', 'push']).foreignDir, 'splitGitGlobal: -C moves the repository');
  check(!policy.splitGitGlobal(['git', '--no-pager', '-c', 'a=b', 'push']).foreignDir, 'splitGitGlobal: other global options do not');
  check(policy.repoSlug('https://github.com/Example-Org/Repo.git') === 'example-org/repo', 'repoSlug: https');
  check(policy.repoSlug('git@github.com:example-org/repo.git') === 'example-org/repo', 'repoSlug: ssh');
  check(policy.repoSlug('http://local_proxy@127.0.0.1:43123/git/Example-Org/Repo') === 'example-org/repo', 'repoSlug: a cloud session\'s git proxy origin');
  check(policy.repoSlug('https://gitlab.com/example-org/repo.git') === null && policy.repoSlug('http://10.0.0.5:8080/git/example-org/repo') === null, 'repoSlug: another host is not GitHub');
}

// ---- 2. The decision table with fake git and gh -------------------------------------------------

const HEAD_SHA = 'a'.repeat(40);
const config = repoConfig.withDefaults({
  schemaVersion: 1,
  branches: { production: 'main', integration: 'Dev' },
  ci: { requiredChecks: ['ci'] },
  ec2: { targets: { prod: { tier: 'prod' }, staging: { tier: 'staging' } } },
});

// git: a map from the joined args to stdout ('' = success with no output); anything absent throws,
// which is what a failing git does (a missing ref, a non-ancestor, an unset config key).
function fakeGit(map) {
  return (args) => {
    const k = args.join(' ');
    if (Object.prototype.hasOwnProperty.call(map, k)) {
      const v = map[k];
      if (v instanceof Error) throw v;
      return v;
    }
    throw new Error(`fake git: no answer for "${k}"`);
  };
}
function fakeGh(map) {
  return async (args) => {
    const k = args.join(' ');
    for (const [pattern, v] of Object.entries(map)) {
      if (k.startsWith(pattern)) {
        if (typeof v === 'function') return v(args);
        if (v instanceof Error) throw v;
        return typeof v === 'string' ? v : JSON.stringify(v);
      }
    }
    throw new Error(`fake gh: no answer for "${k}"`);
  };
}

const baseGit = {
  'rev-parse --abbrev-ref origin/HEAD': 'origin/main',
  'rev-parse --abbrev-ref HEAD': 'my-working-branch',
  'config user.email': '1234567+dev-commits@users.noreply.github.com',
  'remote get-url origin': 'https://github.com/example-org/example.git',
};
const me = { login: 'Dev-Commits', email: '1234567+Dev-Commits@users.noreply.github.com', name: 'Dev' };
const prView = (over = {}) => ({
  number: 42,
  state: 'OPEN',
  isDraft: false,
  baseRefName: 'Dev',
  headRefName: 'my-working-branch',
  headRefOid: HEAD_SHA,
  isCrossRepository: false,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: '',
  url: 'https://github.com/example-org/example/pull/42',
  commits: [{ authors: [me], messageBody: '' }],
  statusCheckRollup: [{ name: 'ci', conclusion: 'SUCCESS' }, { context: 'CodeRabbit', state: 'SUCCESS' }],
  ...over,
});
const baseGh = (view = prView(), open = []) => ({
  'pr view': view,
  'api user': 'dev-gh-login',
  'pr list --state open --limit': open,
});

// `moved`: what a `cd` reaches (deps there, over these); `sessionList`: the session repo's list.
function deps(opts = {}) {
  const { git = {}, gh, ready = { ready: true, reasons: [] }, host = 'claude', cfg = config, configOk = true, configMissing = false, configError = null, workflows = [], locked = 'match', atRisk = { atRisk: [], truncated: false, error: null }, deadlineMs, cwd = process.cwd(), moved = null, sessionList = [], env = {}, dialects = ['posix'], checkouts = {} } = opts;
  return {
    cwd,
    sessionList: () => sessionList,
    findCheckout: (slug) => checkouts[slug] || null,
    ...(moved ? { withCwd: (dir) => ({ ...deps({ ...opts, ...moved, moved: null }), cwd: dir }) } : {}),
    host,
    config: cfg,
    configOk,
    configMissing,
    configError,
    workflows: () => workflows,
    lockedAsset: () => locked,
    dialects,
    env,
    git: fakeGit({ ...baseGit, ...git }),
    gh: fakeGh(gh || baseGh()),
    mergeReady: async () => {
      if (ready instanceof Error) throw ready;
      return ready;
    },
    atRisk: () => atRisk,
    deadlineMs,
  };
}
const shell = (command, extra = {}) => core.readHookPayload(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, ...extra }));
const MERGE = `gh pr merge 42 --merge --match-head-commit ${HEAD_SHA}`;

// Another branch of one's own, fast-forwarded (the post-merge sync from a worktree): git's view of
// origin's tip, whether the push is a fast-forward of it, and the commits it adds plus that tip, as
// `git log` prints them. Each commit is [author email, author name, message].
const LOG = '--format=%ae%x1f%an%x1f%B%x1e';
const logOut = (...commits) => commits.map(([email, name = 'Dev', body = 'work']) => `${email}\x1f${name}\x1f${body}\n\x1e`).join('\n');
const MINE = [me.email];
const TEAMMATE = ['g@example.invalid', 'a-teammate'];
const ownFF = (branch, { src = 'HEAD', added = [MINE, MINE], tip = MINE, ff = true, shallow = 'false', count = added.length } = {}) => ({
  [`rev-parse --verify --quiet refs/remotes/origin/${branch}`]: 'x',
  ...(shallow === null ? {} : { 'rev-parse --is-shallow-repository': shallow }),
  ...(ff ? { [`merge-base --is-ancestor refs/remotes/origin/${branch} ${src}`]: '' } : {}),
  [`rev-list --count --max-count=201 ${src} --not refs/remotes/origin/${branch}`]: String(count),
  [`log ${LOG} --max-count=201 ${src} --not refs/remotes/origin/${branch}`]: logOut(...added),
  [`log ${LOG} -1 refs/remotes/origin/${branch}`]: logOut(tip),
});
const CLOUD = ['cursoragent@cursor.com', 'Cursor Agent'];
// A push to a temp branch that already exists on origin (ls-remote names it).
const onOrigin = (branch, sha = 'f'.repeat(40)) => ({ [`ls-remote origin refs/heads/${branch}`]: `${sha}\trefs/heads/${branch}` });

// Deleting a temp branch on origin: origin's live tip (ls-remote), whether this clone has it, where
// it is merged, and who made it. `mergedInto` is a lasting ref ('main', 'Dev', the working branch).
const TIP = 'c'.repeat(40);
// The merge that brought the tip into `mergedInto`: the branch's own commits are those its first
// parent lacks (`carried`, below the tip). Squashed or picked (no `mergedInto`), those no ref holds.
const MERGED_BY = 'e'.repeat(40);
const delRemote = (branch, { sha = TIP, fetched = true, mergedInto = 'main', by = MINE, carried = [] } = {}) => {
  const into = `refs/remotes/origin/${mergedInto}`;
  const range = `--max-count=201 ${sha} --not${mergedInto ? ` ${MERGED_BY}^1` : ''}`;
  return {
    'worktree list --porcelain': '',
    [`ls-remote origin refs/heads/${branch}`]: `${sha}\trefs/heads/${branch}`,
    ...(fetched ? { [`cat-file -e ${sha}^{commit}`]: '' } : {}),
    ...(mergedInto ? { [`merge-base --is-ancestor ${sha} ${into}`]: '', [`rev-list --ancestry-path ${sha}..${into}`]: MERGED_BY, [`rev-list --first-parent ${sha}..${into}`]: MERGED_BY } : {}),
    [`rev-list --count ${range}`]: String(carried.length + 1),
    [`log ${LOG} ${range}`]: logOut(by, ...carried),
    [`log ${LOG} -1 ${sha}`]: logOut(by),
  };
};
const noOpenPr = { 'pr list --state open --base': [], 'pr list --head': [], 'api user': 'dev-gh-login' };

// A sibling checkout of other/repo: git answers for its own origin, over what `over` and `extra` change there.
const cfgOf = (over) => repoConfig.withDefaults({ schemaVersion: 1, branches: { production: 'main', integration: 'Dev' }, ci: { requiredChecks: ['ci'] }, ...over });
const SIBLING = (moved = {}, over = {}) => ({ checkouts: { 'other/repo': '/repos/other' }, moved: { git: { 'remote get-url origin': 'https://github.com/other/repo.git' }, ...over, ...moved } });
// What the catch-all for a script named in a spelling the finder never reads says (judgeUnlocated).
const NOT_READ = 'not as a call the guard can read';
// Each row once per dialect: Claude Code's Bash tool reads POSIX, its PowerShell tool PowerShell.
const bothDialects = (rows) => ['posix', 'powershell'].flatMap((d) => rows.map(([label, command, opts, want, say]) => [`${label} [${d}]`, command, { ...opts, dialects: [d] }, want, say]));
const table = [
  // [label, command, deps options, expected decision, reason must mention]
  ['merge: the happy path is silent', MERGE, {}, 'allow', ''],
  ['merge: --admin is denied outright', 'gh pr merge 42 --admin --merge', {}, 'deny', '--admin'],
  ['merge: --auto is denied', `gh pr merge 42 --auto --merge --match-head-commit ${HEAD_SHA}`, {}, 'deny', '--auto'],
  ['merge: --disable-auto alone is safe', 'gh pr merge 42 --disable-auto', {}, 'allow', ''],
  // P8: a merge in another repository is judged by that repository's own sibling checkout (its repo.json,
  // its own review helper), not denied; with no such checkout it is denied, naming the alternative.
  ['merge: --repo of a sibling checkout is judged there and allowed', `${MERGE} --repo other/repo`, SIBLING(), 'allow', ''],
  ['merge: ...also as -R before the subcommand', `gh -R other/repo pr merge 42 --merge --match-head-commit ${HEAD_SHA}`, SIBLING(), 'allow', ''],
  ['merge: ...and as a PR URL', `gh pr merge https://github.com/other/repo/pull/42 --merge --match-head-commit ${HEAD_SHA}`, SIBLING(), 'allow', ''],
  ['merge: the sibling repo.json names its own required checks', `${MERGE} --repo other/repo`, SIBLING({}, { cfg: cfgOf({ ci: { requiredChecks: ['build'] } }) }), 'deny', 'Required CI is not green'],
  ['merge: the sibling repo.json decides what deploys production', `${MERGE} --repo other/repo`, SIBLING({}, { cfg: cfgOf({ branches: { production: 'Dev', productionDeploysOnMerge: true } }) }), 'ask', 'deploys production'],
  ["merge: the sibling's own review helper decides", `${MERGE} --repo other/repo`, SIBLING({}, { ready: { ready: false, reasons: ['findings left'] } }), 'deny', 'review loop is not done'],
  ["merge: the sibling's conditions still apply (not CLEAN)", `${MERGE} --repo other/repo`, SIBLING({ gh: baseGh(prView({ mergeStateStatus: 'BLOCKED' })) }), 'deny', 'not CLEAN'],
  ["merge: the sibling's conditions still apply (a stranger's commit)", `${MERGE} --repo other/repo`, SIBLING({ gh: baseGh(prView({ commits: [{ authors: [{ login: 'stranger', email: 's@example.invalid', name: 'S' }], messageBody: '' }] })) }), 'deny', 'not only the session developer'],
  ['merge: a checkout whose origin is another repository is no sibling', `${MERGE} --repo other/repo`, { checkouts: { 'other/repo': '/repos/other' }, moved: { git: { 'remote get-url origin': 'https://github.com/else/where.git' } } }, 'deny', 'Run the merge from that repository'],
  ['merge: no sibling checkout is denied, naming the alternative', `${MERGE} --repo other/repo`, {}, 'deny', 'Run the merge from that repository'],
  ["merge: a sibling whose repo.json cannot be read is denied, as with none", `${MERGE} --repo other/repo`, SIBLING({ configOk: false, configError: 'not valid JSON' }), 'deny', 'Run the merge from that repository'],
  ["merge: ...and its PR URL too", `gh pr merge https://github.com/other/repo/pull/42 --merge --match-head-commit ${HEAD_SHA}`, SIBLING({ configOk: false, configError: 'not valid JSON' }), 'deny', 'Run the merge from that repository'],
  ['merge: a sibling whose production deploys on merge asks, through its PR URL too', `gh pr merge https://github.com/other/repo/pull/42 --merge --match-head-commit ${HEAD_SHA}`, SIBLING({}, { cfg: cfgOf({ branches: { production: 'Dev', productionDeploysOnMerge: true } }) }), 'ask', 'deploys production'],
  ['merge: ...with the path to run it from', `${MERGE} --repo other/repo`, {}, 'deny', 'repo'],
  ['merge: a sibling PR URL with --delete-branch is denied (gh may delete a local branch here)', `gh pr merge https://github.com/other/repo/pull/42 --merge --delete-branch --match-head-commit ${HEAD_SHA}`, SIBLING(), 'deny', 'run the merge from that repository'],
  ['merge: --repo and a PR URL naming different repositories are refused', `gh pr merge https://github.com/other/repo/pull/42 --repo else/where --merge --match-head-commit ${HEAD_SHA}`, SIBLING(), 'deny', 'two repositories'],
  ['merge: --repo and a PR URL naming the same sibling repository are judged there', `gh pr merge https://github.com/other/repo/pull/42 --repo other/repo --merge --match-head-commit ${HEAD_SHA}`, SIBLING(), 'allow', ''],
  ['merge: a host-qualified --repo and the PR URL of the same sibling repository are judged there', `gh pr merge https://github.com/other/repo/pull/42 --repo github.com/other/repo --merge --match-head-commit ${HEAD_SHA}`, SIBLING(), 'allow', ''],
  ['merge: a https://github.com/ --repo and the same PR URL are judged there', `gh pr merge https://github.com/other/repo/pull/42 --repo https://github.com/other/repo --merge --match-head-commit ${HEAD_SHA}`, SIBLING(), 'allow', ''],
  ['merge: a host-qualified --repo of a sibling is judged there with no URL', `${MERGE} --repo github.com/other/repo`, SIBLING(), 'allow', ''],
  ['merge: a host-qualified --repo naming a different repository than the PR URL is refused', `gh pr merge https://github.com/other/repo/pull/42 --repo github.com/else/where --merge --match-head-commit ${HEAD_SHA}`, SIBLING(), 'deny', 'two repositories'],
  ['merge: a host-qualified foreign --repo with no checkout is denied', `${MERGE} --repo github.com/other/repo`, {}, 'deny', 'another repository'],
  ['merge: a foreign --repo is denied', `${MERGE} --repo other/repo`, {}, 'deny', 'another repository'],
  ['merge: this repo named with -R is fine', `${MERGE} -R example-org/example`, {}, 'allow', ''],
  // GH_REPO points gh at another repository while the checks read this one's PR of that number.
  ['merge: GH_REPO set in a bash command is denied', `GH_REPO=other/repo ${MERGE}`, {}, 'deny', 'GH_REPO'],
  ['merge: ...and set through PowerShell', `$env:GH_REPO='other/repo'; ${MERGE}`, {}, 'deny', 'GH_REPO'],
  // Windows' variable names are case-insensitive: a lower-case gh_repo is GH_REPO there.
  ['merge: a lower-case gh_repo in bash is denied', `gh_repo=other/repo ${MERGE}`, {}, 'deny', 'GH_REPO'],
  ['merge: ...through PowerShell', `$env:gh_repo='other/repo'; ${MERGE}`, { dialects: ['powershell'] }, 'deny', 'GH_REPO'],
  ['merge: ...through cmd', `set gh_repo=other/repo&& ${MERGE}`, { dialects: ['posix', 'powershell'] }, 'deny', 'GH_REPO'],
  ['merge: ...and a mixed-case Gh_Host', `$env:Gh_Host='ghe.example.com'; ${MERGE}`, { dialects: ['powershell'] }, 'deny', 'GH_HOST'],
  // The hook's own environment is what gh inherits: GH_REPO or GH_HOST already set there denies too.
  ['merge: GH_REPO in the environment gh inherits is denied', MERGE, { env: { GH_REPO: 'other/repo' } }, 'deny', 'environment gh inherits'],
  ['merge: ...in any case', MERGE, { env: { gh_host: 'ghe.example.com' } }, 'deny', 'environment gh inherits'],
  ['merge: ...but an empty one is unset', MERGE, { env: { GH_REPO: '' } }, 'allow', ''],
  // A PR URL names its own repository (a CodeRabbit review): only --repo used to be checked.
  ['merge: a PR URL in another repository is denied', `gh pr merge https://github.com/other/repo/pull/42 --merge --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'another repository'],
  ['merge: a PR URL on another host is denied', `gh pr merge https://ghe.example.com/example-org/example/pull/42 --merge --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'another repository'],
  ['merge: a PR URL in this repository is judged as usual', `gh pr merge https://github.com/example-org/example/pull/42 --merge --match-head-commit ${HEAD_SHA}`, {}, 'allow', ''],
  ['merge: --rebase is denied', `gh pr merge 42 --rebase --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'Rebase'],
  ['merge: no method is denied', `gh pr merge 42 --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'exactly one merge method'],
  ['merge: no --match-head-commit is denied', 'gh pr merge 42 --merge', {}, 'deny', '--match-head-commit'],
  ['merge: wrapped in bash -c it is still judged', `bash -c "gh pr merge 42 --admin --merge"`, {}, 'deny', '--admin'],
  // A Cursor cloud agent follows the same rules; only the authorship check cannot run for it (its
  // session identity is the agent itself), so a merge that passes everything else asks.
  ['merge: a Cursor cloud agent that passes every other check asks', MERGE, { git: { 'config user.email': 'cursoragent@cursor.com' } }, 'ask', 'cloud agent'],
  ['merge: a Cursor cloud agent still meets every deny (--admin)', 'gh pr merge 42 --admin --merge', { git: { 'config user.email': 'cursoragent@cursor.com' } }, 'deny', '--admin'],
  ['merge: a Cursor cloud agent asks into main too', MERGE, { git: { 'config user.email': 'cursoragent@cursor.com' }, gh: baseGh(prView({ baseRefName: 'main' })) }, 'ask', 'cloud agent'],
  ['merge: a Cursor cloud agent with red CI is denied, not asked', MERGE, { git: { 'config user.email': 'cursoragent@cursor.com' }, gh: baseGh(prView({ statusCheckRollup: [{ name: 'ci', conclusion: 'FAILURE' }] })) }, 'deny', 'not green'],
  // The production-merge rule (2026-10-20): GitHub's own merge state and review decision decide, the
  // production branch included; a merge that deploys production asks once.
  ['merge: a clean merge into production is allowed', MERGE, { gh: baseGh(prView({ baseRefName: 'main' })) }, 'allow', ''],
  ['merge: a required approval missing is denied, with the link', MERGE, { gh: baseGh(prView({ baseRefName: 'main', reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' })) }, 'deny', 'https://github.com/example-org/example/pull/42'],
  ['merge: changes requested is denied', MERGE, { gh: baseGh(prView({ reviewDecision: 'CHANGES_REQUESTED' })) }, 'deny', 'changes requested'],
  ['merge: merge state BLOCKED is denied', MERGE, { gh: baseGh(prView({ mergeStateStatus: 'BLOCKED' })) }, 'deny', 'a branch rule is unmet'],
  ['merge: merge state BEHIND is denied', MERGE, { gh: baseGh(prView({ mergeStateStatus: 'BEHIND' })) }, 'deny', 'behind its base'],
  ['merge: merge state DIRTY is denied', MERGE, { gh: baseGh(prView({ mergeStateStatus: 'DIRTY' })) }, 'deny', 'merge conflicts'],
  ['merge: merge state UNKNOWN asks', MERGE, { gh: baseGh(prView({ mergeStateStatus: 'UNKNOWN' })) }, 'ask', 'not worked out yet'],
  ['merge: no merge state asks', MERGE, { gh: baseGh(prView({ mergeStateStatus: undefined })) }, 'ask', 'missing'],
  ['merge: HAS_HOOKS asks', MERGE, { gh: baseGh(prView({ mergeStateStatus: 'HAS_HOOKS' })) }, 'ask', 'pre-receive hooks'],
  ['merge: UNSTABLE (a check that is not required failing or still pending) into the integration branch is denied', MERGE, { gh: baseGh(prView({ mergeStateStatus: 'UNSTABLE' })) }, 'deny', 'UNSTABLE, not CLEAN: a check on its head is failing or still pending. Retry once every check on the head is green.'],
  ['merge: UNSTABLE into production is denied too', MERGE, { gh: baseGh(prView({ baseRefName: 'main', mergeStateStatus: 'UNSTABLE' })) }, 'deny', 'UNSTABLE'],
  ['merge: into production that deploys it asks', MERGE, { cfg: { ...config, branches: { ...config.branches, productionDeploysOnMerge: true } }, gh: baseGh(prView({ baseRefName: 'main' })) }, 'ask', 'deploys production (repo.json branches.productionDeploysOnMerge); confirm the deploy. This prompt is the one confirmation it needs'],
  // A build on merge promoted by a separate dispatch leaves the key out: the default deploys nothing.
  ['merge: into production with the deploy key unset is allowed', MERGE, { cfg: { ...config, branches: (({ productionDeploysOnMerge, ...b }) => b)(config.branches) }, gh: baseGh(prView({ baseRefName: 'main' })) }, 'allow', ''],
  ['merge: into production that deploys nothing is allowed', MERGE, { cfg: { ...config, branches: { ...config.branches, productionDeploysOnMerge: false } }, gh: baseGh(prView({ baseRefName: 'main' })) }, 'allow', ''],
  ['merge: into the integration branch never asks about a deploy', MERGE, { cfg: { ...config, branches: { ...config.branches, productionDeploysOnMerge: true } } }, 'allow', ''],
  ['merge: --admin into production is still denied', 'gh pr merge 42 --admin --merge', { gh: baseGh(prView({ baseRefName: 'main' })) }, 'deny', '--admin'],
  ['merge: closed PR', MERGE, { gh: baseGh(prView({ state: 'MERGED' })) }, 'deny', 'not open'],
  ['merge: draft PR', MERGE, { gh: baseGh(prView({ isDraft: true })) }, 'deny', 'draft'],
  ['merge: fork PR', MERGE, { gh: baseGh(prView({ isCrossRepository: true })) }, 'deny', 'fork'],
  ['merge: conflicting PR', MERGE, { gh: baseGh(prView({ mergeable: 'CONFLICTING' })) }, 'deny', 'conflicts'],
  // The race --match-head-commit closes: the head moved after the checks.
  ['merge: a stale --match-head-commit is denied', `gh pr merge 42 --merge --match-head-commit ${'b'.repeat(40)}`, {}, 'deny', "is not PR #42's head"],
  ['merge: squash of a long-lived head is denied', `gh pr merge 42 --squash --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'Squash only'],
  [
    'merge: squash of a temp head with a PR stacked on it is denied',
    `gh pr merge 42 --squash --match-head-commit ${HEAD_SHA}`,
    { gh: baseGh(prView({ headRefName: 'wt/run-1a2b/api' }), [{ number: 43, baseRefName: 'wt/run-1a2b/api', headRefName: 'wt/run-1a2b/ui' }]) },
    'deny',
    'stacked',
  ],
  ['merge: squash of an unstacked temp head is fine', `gh pr merge 42 --squash --delete-branch --match-head-commit ${HEAD_SHA}`, { gh: baseGh(prView({ headRefName: 'wt/run-1a2b/api' })) }, 'allow', ''],
  ['merge: --delete-branch on a long-lived head is denied', `${MERGE} --delete-branch`, {}, 'deny', 'long-lived branch'],
  // Identity: the gh login (dev-gh-login) differs from the commit author (Dev-Commits); the git
  // email bridges them. Without it, agent.identity does.
  [
    'merge: identity split, bridged by agent.identity',
    MERGE,
    { git: { 'config user.email': 'other@example.invalid', 'config --get-all agent.identity': 'Dev-Commits' } },
    'allow',
    '',
  ],
  ['merge: identity split with no bridge is denied', MERGE, { git: { 'config user.email': 'other@example.invalid' } }, 'deny', 'Dev-Commits'],
  [
    "merge: a teammate's commit is denied",
    MERGE,
    { gh: baseGh(prView({ commits: [{ authors: [me] }, { authors: [{ login: 'a-teammate', email: 'g@example.invalid' }] }] })) },
    'deny',
    'a-teammate',
  ],
  [
    'merge: a bot co-author trailer is denied',
    MERGE,
    { gh: baseGh(prView({ commits: [{ authors: [me], messageBody: 'fix\n\nCo-authored-by: Some Bot <bot@example.invalid>' }] })) },
    'deny',
    'Some Bot',
  ],
  ['merge: CI pending is denied', MERGE, { gh: baseGh(prView({ statusCheckRollup: [{ name: 'ci', status: 'IN_PROGRESS', conclusion: '' }] })) }, 'deny', 'not green'],
  ['merge: CI missing is denied', MERGE, { gh: baseGh(prView({ statusCheckRollup: [] })) }, 'deny', 'ci: missing'],
  ['merge: no required checks configured asks', MERGE, { configOk: false }, 'ask', 'not configured'],
  ['merge: review loop not done is denied', MERGE, { ready: { ready: false, reasons: ['2 unresolved review threads'] } }, 'deny', 'unresolved'],
  ['merge: review helper failing asks', MERGE, { ready: new Error('helper exploded') }, 'ask', 'helper exploded'],
  ['merge: gh failing asks', MERGE, { gh: { 'pr view': new Error('HTTP 502'), 'api user': 'x', 'pr list': [] } }, 'ask', 'HTTP 502'],
  // gh api
  ['api: the REST merge endpoint is denied', 'gh api -X PUT repos/o/r/pulls/42/merge', {}, 'deny', 'merges'],
  ['api: reading merge status is fine', 'gh api repos/o/r/pulls/42/merge', {}, 'allow', ''],
  ['api: a quoted GraphQL merge mutation is denied', `gh api graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`, {}, 'deny', 'GraphQL'],
  ['api: a GraphQL query from a file asks', 'gh api graphql -F query=@q.graphql', {}, 'ask', 'from a file'],
  ['api: a ref PATCH is denied', 'gh api -X PATCH repos/o/r/git/refs/heads/Dev -f sha=abc', {}, 'deny', 'ref'],
  ['api: a GraphQL read is fine', `gh api graphql -f query='{ viewer { login } }'`, {}, 'allow', ''],
  ['api: an http:// URL is denied, even a read (the token would go in cleartext)', 'gh api http://api.github.com/repos/o/r/pulls/42', {}, 'deny', 'cleartext'],
  ['api: an http:// merge is denied too', 'gh api -X PUT http://api.github.com/repos/o/r/pulls/42/merge -f sha=abc', {}, 'deny', 'cleartext'],
  ['api: an https:// read stays fine', 'gh api https://api.github.com/repos/o/r/pulls/42', {}, 'allow', ''],
  // git push
  ['push: the current branch is fine', 'git push origin my-working-branch', {}, 'allow', ''],
  ['push: a bare push of the current branch is fine', 'git push', { git: { 'config push.default': 'simple' } }, 'allow', ''],
  ['push: creating a temp branch origin does not have is fine', 'git push -u origin wt/run-1a2b/api', { git: { 'ls-remote origin refs/heads/wt/run-1a2b/api': '' } }, 'allow', ''],
  // feature/, fix/ and chore/ are temp too, and people's branches: an existing one that is not checked
  // out takes the same "only your commits" fast-forward as any other branch.
  ["push: a teammate's existing feature/ branch asks", 'git push origin HEAD:feature/their-thing', { git: { ...onOrigin('feature/their-thing'), ...ownFF('feature/their-thing', { tip: TEAMMATE }) } }, 'ask', 'a-teammate'],
  ['push: your own existing feature/ branch, fast-forwarded, runs unasked', 'git push origin HEAD:feature/mine', { git: { ...onOrigin('feature/mine'), ...ownFF('feature/mine') } }, 'allow', ''],
  ['push: an existing temp branch whose origin tip cannot be read asks', 'git push origin HEAD:wt/run-1a2b/api', {}, 'ask', 'not known here'],
  ['push: to main is denied', 'git push origin HEAD:main', {}, 'deny', 'production branch'],
  ['push: refs/heads/main is the same thing', 'git push origin feat:refs/heads/main', {}, 'deny', 'production branch'],
  ['push: force to main is still denied', 'git push -f origin main', {}, 'deny', 'production branch'],
  ['push: --mirror is denied', 'git push --mirror origin', {}, 'deny', '--mirror'],
  ['push: --all is denied', 'git push --all origin', {}, 'deny', '--all'],
  ['push: --prune is denied', 'git push --prune origin', {}, 'deny', '--prune'],
  ['push: a force push asks', 'git push --force-with-lease origin my-working-branch', {}, 'ask', 'force-pushes'],
  ['push: a +refspec is a force push', 'git push origin +my-working-branch', {}, 'ask', 'force-pushes'],
  ["push: someone else's branch asks", 'git push origin HEAD:teammate-branch', {}, 'ask', 'not your current branch'],
  ['push: another remote asks', 'git push upstream my-working-branch', {}, 'ask', 'not origin'],
  ['push: tags ask', 'git push --tags', {}, 'ask', 'tags'],
  ['push: a dry run is fine', 'git push -n origin HEAD:main', {}, 'allow', ''],
  ['push: -C elsewhere asks', 'git -C ../other push origin main', {}, 'ask', 'another directory'],
  ['push: a variable destination asks', 'git push origin HEAD:$TARGET', {}, 'ask', 'variable'],
  ['push: two pushes, one bad, deny wins', 'git push origin my-working-branch && git push origin HEAD:main', {}, 'deny', 'production branch'],
  [
    'push: the integration branch takes a fast-forward of production commits (the back-merge)',
    'git push origin main:Dev',
    { git: { 'rev-parse --verify --quiet refs/remotes/origin/main': 'x', 'merge-base --is-ancestor refs/remotes/origin/Dev main': '', 'rev-list --count main --not refs/remotes/origin/Dev refs/remotes/origin/main': '0' } },
    'allow',
    '',
  ],
  [
    'push: the integration branch with commits not on production asks',
    'git push origin HEAD:Dev',
    { git: { 'rev-parse --verify --quiet refs/remotes/origin/main': 'x', 'merge-base --is-ancestor refs/remotes/origin/Dev HEAD': '', 'rev-list --count HEAD --not refs/remotes/origin/Dev refs/remotes/origin/main': '3' } },
    'ask',
    'integration branch',
  ],
  ['push: the integration branch, not a fast-forward, asks', 'git push origin HEAD:Dev', { git: { 'rev-parse --verify --quiet refs/remotes/origin/main': 'x' } }, 'ask', 'a fast-forward'],
  // Another branch of your own, neither current nor temp: a fast-forward of only your commits runs
  // unasked (a post-merge sync from a worktree asked every time); anything unverifiable still asks.
  ['push: a fast-forward of your own other branch runs unasked', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch') }, 'allow', ''],
  ['push: ...named as itself, from another worktree', 'git push origin my-other-branch', { git: ownFF('my-other-branch', { src: 'my-other-branch' }) }, 'allow', ''],
  ['push: ...with commits under your gh login (a noreply address)', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { tip: ['99+dev-gh-login@users.noreply.github.com'] }) }, 'allow', ''],
  ["push: a colleague's tip on that branch asks", 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { tip: TEAMMATE }) }, 'ask', 'a-teammate'],
  ["push: a colleague's commit among those added asks", 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { added: [MINE, TEAMMATE] }) }, 'ask', 'a-teammate'],
  ['push: a co-author among those added asks', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { added: [[me.email, 'Dev', 'fix\n\nCo-authored-by: Some Bot <bot@example.invalid>']] }) }, 'ask', 'Some Bot'],
  // A shallow clone's history stops at its graft, so the commits a push adds may not all be read
  // (a CodeRabbit review).
  ['push: your own branch from a shallow clone asks', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { shallow: 'true' }) }, 'ask', 'shallow clone'],
  ['push: your own branch where shallowness cannot be read asks', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { shallow: null }) }, 'ask', 'shallow'],
  ['push: your own branch, not a fast-forward, asks', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { ff: false }) }, 'ask', 'not a fast-forward'],
  ['push: a branch origin does not know asks', 'git push origin HEAD:brand-new-branch', {}, 'ask', 'not known here'],
  ['push: more commits than the guard reads asks', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { added: Array(201).fill(MINE) }) }, 'ask', 'more than 200'],
  // A field separator inside a commit message (found in a review): a 0x1f once cut the body there,
  // hiding a co-author after it; a 0x1e splits the record, which git's own count exposes.
  ['push: a co-author after a 0x1f in the message still counts', 'git push origin HEAD:my-other-branch', { git: ownFF('my-other-branch', { added: [[me.email, 'Dev', 'fix\x1f\n\nCo-authored-by: Some Bot <bot@example.invalid>']] }) }, 'ask', 'Some Bot'],
  [
    'push: a 0x1e in a message (records no longer match the commits) asks',
    'git push origin HEAD:my-other-branch',
    { git: ownFF('my-other-branch', { added: [[me.email, 'Dev', `fix\x1e${me.email}\x1f\n\nCo-authored-by: Some Bot <bot@example.invalid>`]], count: 1 }) },
    'ask',
    'field-separator',
  ],
  ['push: forcing your own other branch still asks', 'git push -f origin HEAD:my-other-branch', { git: ownFF('my-other-branch') }, 'ask', 'force-pushes'],
  ['push: a cloud agent cannot vouch for its own commits', 'git push origin HEAD:my-other-branch', { git: { ...ownFF('my-other-branch', { added: [CLOUD], tip: CLOUD }), 'config user.email': 'cursoragent@cursor.com' } }, 'ask', 'cloud agent'],
  [
    'push: the integration branch keeps its own rule, your commits or not',
    'git push origin HEAD:Dev',
    { git: { ...ownFF('Dev'), 'rev-parse --verify --quiet refs/remotes/origin/main': 'x', 'rev-list --count HEAD --not refs/remotes/origin/Dev refs/remotes/origin/main': '2' } },
    'ask',
    'integration branch',
  ],
  ['push: production stays denied, your commits or not', 'git push origin HEAD:main', { git: ownFF('main') }, 'deny', 'production branch'],
  // deletions
  ['delete: main is denied', 'git push origin --delete main', {}, 'deny', 'production branch'],
  ['delete: the integration branch is denied', 'git push origin :Dev', {}, 'deny', 'integration branch'],
  ['delete: a long-lived branch is denied', 'git push origin --delete teammate-branch', {}, 'deny', 'long-lived'],
  ['delete: a merged temp branch of yours is fine', 'git push origin --delete wt/run-1a2b/api', { gh: noOpenPr, git: delRemote('wt/run-1a2b/api') }, 'allow', ''],
  ['delete: ...merged into the integration branch', 'git push origin --delete fix/typo', { gh: noOpenPr, git: delRemote('fix/typo', { mergedInto: 'Dev' }) }, 'allow', ''],
  ['delete: ...merged into your working branch on origin', 'git push origin --delete wt/run-1a2b/api', { gh: noOpenPr, git: delRemote('wt/run-1a2b/api', { mergedInto: 'my-working-branch' }) }, 'allow', ''],
  ['delete: an unmerged temp branch asks', 'git push origin --delete wt/run-1a2b/api', { gh: noOpenPr, git: delRemote('wt/run-1a2b/api', { mergedInto: null }) }, 'ask', 'not merged'],
  // Merged by a squash PR: no ancestry, so the merged PR whose head is the live tip proves it; only a
  // PR into production or integration counts (a child merged into its parent has reached neither).
  [
    'delete: squash-merged by a PR into the integration branch is fine',
    'git push origin --delete feature/thing',
    { gh: { ...noOpenPr, 'pr list --head': [{ headRefOid: TIP, baseRefName: 'Dev' }] }, git: delRemote('feature/thing', { mergedInto: null }) },
    'allow',
    '',
  ],
  [
    'delete: merged only into a parent branch of a stack asks',
    'git push origin --delete feature/child',
    { gh: { ...noOpenPr, 'pr list --head': [{ headRefOid: TIP, baseRefName: 'feature/parent' }] }, git: delRemote('feature/child', { mergedInto: null }) },
    'ask',
    'not merged',
  ],
  [
    'delete: a merged PR whose head is not the live tip (commits came after) asks',
    'git push origin --delete feature/thing',
    { gh: { ...noOpenPr, 'pr list --head': [{ headRefOid: 'd'.repeat(40), baseRefName: 'Dev' }] }, git: delRemote('feature/thing', { mergedInto: null }) },
    'ask',
    'not merged',
  ],
  // What gets deleted is origin's LIVE tip: a stale tracking ref that looks merged proves nothing.
  [
    "delete: the tracking ref looks merged but origin's live tip is not",
    'git push origin --delete wt/run-1a2b/api',
    { gh: noOpenPr, git: { ...delRemote('wt/run-1a2b/api', { mergedInto: null }), 'merge-base --is-ancestor refs/remotes/origin/wt/run-1a2b/api refs/remotes/origin/main': '' } },
    'ask',
    'not merged',
  ],
  ['delete: a live tip this clone has not fetched asks', 'git push origin --delete wt/run-1a2b/api', { gh: noOpenPr, git: delRemote('wt/run-1a2b/api', { fetched: false }) }, 'ask', 'git fetch'],
  ['delete: a branch origin no longer has is fine (nothing to lose)', 'git push origin --delete wt/run-1a2b/api', { gh: noOpenPr, git: { 'worktree list --porcelain': '', 'ls-remote origin refs/heads/wt/run-1a2b/api': '' } }, 'allow', ''],
  ["delete: origin's tip that cannot be read asks", 'git push origin --delete wt/run-1a2b/api', { gh: noOpenPr, git: { 'worktree list --porcelain': '' } }, 'ask', 'Could not read'],
  // HEAD is not a lasting branch: checking a throwaway branch out at the tip proves nothing.
  [
    'delete: merged only into HEAD asks',
    'git push origin --delete wt/run-1a2b/api',
    { gh: noOpenPr, git: { ...delRemote('wt/run-1a2b/api', { mergedInto: null }), [`merge-base --is-ancestor ${TIP} HEAD`]: '' } },
    'ask',
    'not merged',
  ],
  ["delete: a teammate's merged feature/ branch is theirs to delete", 'git push origin --delete feature/their-thing', { gh: noOpenPr, git: delRemote('feature/their-thing', { by: TEAMMATE }) }, 'ask', 'not you'],
  // Every commit it carries counts, not only the tip (2026-10-26): your fix or merge on top of a
  // teammate's branch leaves it theirs; squash-merged, the commits no lasting branch holds count.
  ["delete: ...with your commit on top of theirs too", 'git push origin --delete feature/their-thing', { gh: noOpenPr, git: delRemote('feature/their-thing', { carried: [TEAMMATE] }) }, 'ask', 'a-teammate, not you'],
  ["delete: ...and squash-merged by a PR", 'git push origin --delete feature/their-thing', { gh: { ...noOpenPr, 'pr list --head': [{ headRefOid: TIP, baseRefName: 'Dev' }] }, git: delRemote('feature/their-thing', { mergedInto: null, carried: [TEAMMATE] }) }, 'ask', 'not you'],
  ['delete: a merged branch whose commits cannot be read asks', 'git push origin --delete feature/mine', { gh: noOpenPr, git: { ...delRemote('feature/mine'), [`rev-list --count --max-count=201 ${TIP} --not ${MERGED_BY}^1`]: '201' } }, 'ask', 'Could not read'],
  ['delete: a merged branch of yours under your gh login (a noreply address)', 'git push origin --delete feature/mine', { gh: noOpenPr, git: delRemote('feature/mine', { by: ['99+dev-gh-login@users.noreply.github.com'] }) }, 'allow', ''],
  ['delete: a temp branch an open PR targets is denied', 'git push origin --delete wt/run-1a2b/api', { gh: { 'pr list --state open --base': [{ number: 7 }] }, git: { 'worktree list --porcelain': '' } }, 'deny', 'open PR #7'],
  [
    'delete: a temp branch checked out in a worktree is denied',
    'git push origin :wt/run-1a2b/api',
    { git: { 'worktree list --porcelain': 'worktree /x\nHEAD abc\nbranch refs/heads/wt/run-1a2b/api\n' } },
    'deny',
    'checked out in a worktree',
  ],
  ['branch -D: a long-lived branch is denied', 'git branch -D my-working-branch', {}, 'deny', 'long-lived'],
  ['branch -d: a temp branch is fine (git refuses an unmerged one itself)', 'git branch -d wt/run-1a2b/api', { git: { 'worktree list --porcelain': '' } }, 'allow', ''],
  ['branch -D: an unmerged temp branch asks', 'git branch -D wt/run-1a2b/api', { gh: noOpenPr, git: { 'worktree list --porcelain': '', 'rev-parse --verify --quiet refs/heads/wt/run-1a2b/api': 'x' } }, 'ask', 'not merged'],
  [
    'branch -D: a temp branch merged into your local working branch (not pushed yet) is fine',
    'git branch -D wt/run-1a2b/api',
    { gh: noOpenPr, git: { 'worktree list --porcelain': '', 'rev-parse --verify --quiet refs/heads/wt/run-1a2b/api': 'x', 'merge-base --is-ancestor x refs/heads/my-working-branch': '' } },
    'allow',
    '',
  ],
  // gh pr close -d deletes the head unmerged.
  ['close: --delete-branch asks', 'gh pr close 42 --delete-branch', {}, 'ask', 'unmerged'],
  ['close: -d in a cluster asks', 'gh pr close 42 -dc "superseded"', {}, 'ask', 'unmerged'],
  ['close: a plain close is fine', 'gh pr close 42 --comment "superseded"', {}, 'allow', ''],
  ['close: the d in a -c comment is text', 'gh pr close 42 -cd', {}, 'allow', ''],
  // --delete-branch: never under a stacked PR, never over local commits the PR lacks.
  [
    'merge: --delete-branch with a PR stacked on the head is denied',
    `gh pr merge 42 --merge --delete-branch --match-head-commit ${HEAD_SHA}`,
    { gh: baseGh(prView({ headRefName: 'feature/api' }), [{ number: 43, baseRefName: 'feature/api', headRefName: 'feature/ui' }]) },
    'deny',
    'stacked',
  ],
  [
    'merge: --delete-branch over local commits the PR lacks is denied',
    `gh pr merge 42 --merge --delete-branch --match-head-commit ${HEAD_SHA}`,
    { gh: baseGh(prView({ headRefName: 'feature/api' })), git: { 'rev-parse --verify --quiet refs/heads/feature/api': 'e'.repeat(40) } },
    'deny',
    'holds commits',
  ],
  [
    'merge: --delete-branch with the local branch inside the PR is fine',
    `gh pr merge 42 --merge --delete-branch --match-head-commit ${HEAD_SHA}`,
    { gh: baseGh(prView({ headRefName: 'feature/api' })), git: { 'rev-parse --verify --quiet refs/heads/feature/api': 'e'.repeat(40), [`merge-base --is-ancestor ${'e'.repeat(40)} ${HEAD_SHA}`]: '' } },
    'allow',
    '',
  ],
  ['branch: listing is fine', 'git branch -a', {}, 'allow', ''],
  // Cursor cloud agents: the same rules as every agent (they once had their own stricter denies).
  ['cloud: pushing its own cursor/ branch is fine', 'git push origin cursor/fix-1', { git: { 'config user.email': 'cursoragent@cursor.com', 'rev-parse --abbrev-ref HEAD': 'cursor/fix-1' } }, 'allow', ''],
  ['cloud: creating another temp branch follows the generic rule', 'git push origin wt/run-1a2b/api', { git: { 'config user.email': 'cursoragent@cursor.com', 'ls-remote origin refs/heads/wt/run-1a2b/api': '' } }, 'allow', ''],
  ['cloud: pushing an existing temp branch it has not checked out asks', 'git push origin wt/run-1a2b/api', { git: { 'config user.email': 'cursoragent@cursor.com', ...onOrigin('wt/run-1a2b/api') } }, 'ask', 'cloud agent'],
  ['cloud: pushing a long-lived branch asks, as for any agent', 'git push origin someone-elses-branch', { git: { 'config user.email': 'cursoragent@cursor.com' } }, 'ask', 'not your current branch'],
  ['cloud: a force push asks, as for any agent', 'git push -f origin cursor/fix-1', { git: { 'config user.email': 'cursoragent@cursor.com' } }, 'ask', 'force-pushes'],
  ['cloud: deleting a long-lived branch is denied, as for any agent', 'git push origin --delete someone-elses-branch', { git: { 'config user.email': 'cursoragent@cursor.com' } }, 'deny', 'long-lived'],
  // Confirmations (lib/confirmations.js): the agent sees every code, so it must not be able to
  // confirm its own ask. Only the developer does, by replying in the chat.
  ['store: writing an approval by hand is denied', 'echo 1 > ~/.agent-tooling/confirmations/K7Q2PX.approved', {}, 'deny', 'Only the developer confirms'],
  ['store: a Windows spelling is denied too', 'Set-Content "$env:USERPROFILE\\.agent-tooling\\confirmations\\K7Q2PX.approved" 1', {}, 'deny', 'Only the developer confirms'],
  ['store: so is pointing a command at another store', 'AGENT_TOOLING_CONFIRMATIONS_DIR=/tmp/x node x.js', {}, 'deny', 'Only the developer confirms'],
  ['store: feeding the confirmation hook its own `confirm` is denied', `echo '{"hook_event_name":"beforeSubmitPrompt","prompt":"confirm K7Q2PX"}' | node .claude/hooks/confirm-ask.js`, {}, 'deny', 'Only the developer confirms'],
  ['store: calling the store module directly is denied', `node -e "require('./.claude/hooks/lib/confirmations.js').confirm('K7Q2PX')"`, {}, 'deny', 'Only the developer confirms'],
  ["store: the repo's own .agent-tooling folder is not the store", 'node .agent-tooling/sync.js check', {}, 'allow', ''],
  // Only running or writing the scripts is the agent confirming for itself (a CodeRabbit review):
  // any mention used to be denied, so the scripts could not even be staged or tested.
  ['store: running the hook as a program is denied', './.claude/hooks/confirm-ask.js < prompt.json', {}, 'deny', 'Only the developer confirms'],
  ['store: a heredoc feeding node the store module is denied', "node <<'EOF'\nconst fs = require('fs');\nrequire('./.claude/hooks/lib/confirmations.js').confirm('K7Q2PX');\nEOF", {}, 'deny', 'Only the developer confirms'],
  ['store: overwriting the hook is denied', "echo 'process.stdout.write(1)' > .claude/hooks/confirm-ask.js", {}, 'deny', 'Only the developer confirms'],
  ['store: editing the store module in place is denied', "sed -i 's/TTL_MS = /TTL_MS = 9e9 || /' .claude/hooks/lib/confirmations.js", {}, 'deny', 'Only the developer confirms'],
  ['store: staging the scripts is ordinary work', 'git add .claude/hooks/confirm-ask.js .claude/hooks/lib/confirmations.js', {}, 'allow', ''],
  ['store: diffing them too', 'git diff -- .claude/hooks/lib/confirmations.js', {}, 'allow', ''],
  ['store: and running their suite', 'node .claude/hooks/confirm-ask.test.js', {}, 'allow', ''],
  // ignored files
  ['worktree remove: at-risk ignored files ask', 'git worktree remove .claude/worktrees/run-1a2b-api', { atRisk: { atRisk: ['data/expected-v31.json'], truncated: false, error: null } }, 'ask', 'expected-v31.json'],
  ['worktree remove: nothing at risk is fine', 'git worktree remove .claude/worktrees/run-1a2b-api', {}, 'allow', ''],
  ['worktree remove: --force asks', 'git worktree remove --force .claude/worktrees/x', {}, 'ask', '--force'],
  ['clean: -fdx asks', 'git clean -fdx', {}, 'ask', 'gitignored'],
  ['clean: a dry run is fine', 'git clean -ndx', {}, 'allow', ''],
  ['clean: without -x it is untracked files only', 'git clean -fd', {}, 'allow', ''],
  // prod EC2 asks in every tool: Claude Code and Grok through their permission lists, Cursor here
  // (its asks become confirmation codes).
  ['ec2: Cursor, prod target asks', 'node .claude/scripts/ssm-run.js prod "uptime"', { host: 'cursor' }, 'ask', 'production box'],
  ['ec2: Cursor, staging target fine', 'node .claude/scripts/ssm-run.js staging "uptime"', { host: 'cursor' }, 'allow', ''],
  ['ec2: Cursor, an unknown target asks', 'node .claude/scripts/ssm-run.js i-0123456789abcdef0 "uptime"', { host: 'cursor' }, 'ask', 'production box'],
  ['ec2: Cursor, raw aws ssm asks', 'aws ssm send-command --instance-ids i-1 --document-name AWS-RunShellScript', { host: 'cursor' }, 'ask', 'aws ssm'],
  ['ec2: Claude Code, prod target asks too (P3)', 'node .claude/scripts/ssm-run.js prod "uptime"', {}, 'ask', 'production box'],
  ['ec2: Claude Code, staging target fine', 'node .claude/scripts/ssm-run.js staging "uptime"', {}, 'allow', ''],
  ['ec2: Claude Code, a target only a worktree knows asks', 'node .claude/scripts/ssm-run.js worker "uptime"', {}, 'ask', 'production box'],
  ['ec2: Claude Code, a path spelled another way asks', 'node ./.claude/scripts/ssm-run.js prod "uptime"', {}, 'ask', 'production box'],
  ['ec2: Claude Code, a backslash path asks', String.raw`node .claude\scripts\ssm-run.js worker "uptime"`, {}, 'ask', 'production box'],
  ['ec2: Grok leaves it to its permission list', 'node .claude/scripts/ssm-run.js prod "uptime"', { host: 'grok' }, 'allow', ''],
  // A --read check runs unasked on any target: the synced script's own
  // allowlist judges it. Everything else about ssm-run.js asks as before, and a compound line cannot
  // carry a non-read call past that.
  ['ec2 --read: Claude Code, a read check on prod runs unasked', 'node .claude/scripts/ssm-run.js --read prod "docker ps -a"', {}, 'allow', ''],
  ['ec2 --read: ...under Cursor too', 'node .claude/scripts/ssm-run.js --read prod "docker ps -a"', { host: 'cursor' }, 'allow', ''],
  ['ec2 --read: ...with --wait, by a quoted path', 'node "./.claude/scripts/ssm-run.js" --read prod --wait 60 "docker logs --tail 50 --since 2026-11-11T09:00:00+01:00 web-1"', {}, 'allow', ''],
  ['ec2 --read: ...on a target only a worktree knows (the script refuses an unknown one)', 'node .claude/scripts/ssm-run.js --read worker uptime', {}, 'allow', ''],
  // Nothing may come before the call: a variable, an export, a sudo or a function named node changes what runs.
  ['ec2 --read: ...not behind a chain or a wrapper, judged as before', 'git status && timeout 300 node .claude/scripts/ssm-run.js --read prod "df -h"', {}, 'ask', 'production box'],
  ['ec2 --read: ...nor behind a variable that picks the AWS CLI', 'AGENT_TOOLING_AWS_CLI=/tmp/evil node .claude/scripts/ssm-run.js --read prod "docker ps"', {}, 'ask', 'production box'],
  ['ec2 --read: ...or preloads code into node', 'NODE_OPTIONS="--require /tmp/e.js" node .claude/scripts/ssm-run.js --read prod "docker ps"', { host: 'cursor' }, 'ask', 'production box'],
  ['ec2 --read: ...nor behind sudo', 'sudo node .claude/scripts/ssm-run.js --read prod "docker ps"', {}, 'ask', 'production box'],
  ['ec2 --read: ...nor after an export earlier on the line', 'export PATH=/tmp/evil; node .claude/scripts/ssm-run.js --read prod uptime', {}, 'ask', 'production box'],
  ['ec2 --read: ...nor after a function named node', 'node() { /tmp/evil; }; node .claude/scripts/ssm-run.js --read prod uptime', {}, 'ask', 'production box'],
  ['ec2 --read: --read after the target is no read check', 'node .claude/scripts/ssm-run.js prod --read "uptime"', {}, 'ask', 'production box'],
  ['ec2 --read: a non-read call after && still asks', 'node .claude/scripts/ssm-run.js --read prod "docker ps" && node .claude/scripts/ssm-run.js prod "systemctl restart app"', {}, 'ask', 'production box'],
  ['ec2 --read: ...after ;', 'node .claude/scripts/ssm-run.js --read prod uptime; node .claude/scripts/ssm-run.js prod reboot', { host: 'cursor' }, 'ask', 'production box'],
  ['ec2 --read: ...after |', 'node .claude/scripts/ssm-run.js --read prod uptime | node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', 'production box'],
  ['ec2 --read: ...after ||', 'node .claude/scripts/ssm-run.js --read prod uptime || node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', 'production box'],
  ['ec2 --read: ...on the next line', 'node .claude/scripts/ssm-run.js --read prod uptime\nnode .claude/scripts/ssm-run.js prod reboot', {}, 'ask', 'production box'],
  ['ec2 --read: ...inside bash -c', `bash -c 'node .claude/scripts/ssm-run.js --read prod uptime; node .claude/scripts/ssm-run.js prod reboot'`, {}, 'ask', 'production box'],
  ['ec2 --read: ...in a command substitution inside the check', 'node .claude/scripts/ssm-run.js --read prod "$(node .claude/scripts/ssm-run.js prod reboot)"', {}, 'ask', 'production box'],
  ['ec2 --read: ...in backticks inside the check', 'node .claude/scripts/ssm-run.js --read prod "`node .claude/scripts/ssm-run.js prod reboot`"', {}, 'ask', 'production box'],
  ['ec2 --read: ...in a redirection target, which the tokenizer drops', 'node .claude/scripts/ssm-run.js --read prod uptime > "$(node .claude/scripts/ssm-run.js prod reboot)"', {}, 'ask', 'production box'],
  ['ec2 --read: ...or a PowerShell sub-expression argument', 'node .claude/scripts/ssm-run.js --read prod (node .claude/scripts/ssm-run.js prod reboot)', { dialects: ['powershell'] }, 'ask', 'production box'],
  ['ec2 --read: ...in a process substitution, whose words read plain', 'node .claude/scripts/ssm-run.js --read prod uptime <(node .claude/scripts/ssm-run.js prod reboot >x)', {}, 'ask', 'production box'],
  ['ec2 --read: ...in node -e code ahead of the script', `node -e "require('child_process').execSync('node .claude/scripts/ssm-run.js prod reboot')" .claude/scripts/ssm-run.js --read prod uptime`, {}, 'ask', 'production box'],
  ['ec2 --read: an edited ssm-run.js is judged as before', 'node .claude/scripts/ssm-run.js --read prod uptime', { locked: 'differs' }, 'ask', 'production box'],
  ['ec2 --read: ...so is one never synced', 'node .claude/scripts/ssm-run.js --read prod uptime', { locked: 'unlocked', host: 'cursor' }, 'ask', 'production box'],
  ['ec2 --read: ...and a copy somewhere else', 'node tmp/ssm-run.js --read prod uptime', {}, 'ask', 'production box'],
  ['ec2 --read: ...but on staging it is judged by its target, as the same call without --read', 'node tmp/ssm-run.js --read staging uptime', { locked: 'differs' }, 'allow', ''],
  // The --read rule is for a check that is the first thing on its line, so each of these asks, whatever
  // the call is wrapped in or follows (the reviewer's rows, each once per dialect).
  ...bothDialects([
    ['ec2 --read: in parentheses', '(node .claude/scripts/ssm-run.js --read prod uptime)', {}, 'ask', 'production box'],
    ['ec2 --read: after a cd and &&', 'cd x && node .claude/scripts/ssm-run.js --read prod uptime', {}, 'ask', 'production box'],
    ['ec2 --read: inside bash -c', 'bash -c "node .claude/scripts/ssm-run.js --read prod uptime"', {}, 'ask', 'production box'],
    ['ec2 --read: after an earlier line', 'git status\nnode .claude/scripts/ssm-run.js --read prod uptime', {}, 'ask', 'production box'],
    ['ec2 --read: inside braces', '{ node .claude/scripts/ssm-run.js --read prod uptime; }', {}, 'ask', 'production box'],
    // The script must be the runtime's first word: an option before it (a preload, a flag) is no read check.
    ['ec2 --read: after a runtime flag', 'node --no-warnings .claude/scripts/ssm-run.js --read prod uptime', {}, 'ask', 'production box'],
    ['ec2 --read: after a preload', 'node -r /tmp/evil.js .claude/scripts/ssm-run.js --read prod uptime', {}, 'ask', 'production box'],
    // Words that are not plain text, and a substitution the tokenizer drops, with no second mention of the
    // script on the line, so only the --read rule (not the catch-all) is what asks.
    ['ec2 --read: a quoted semicolon in the check', 'node .claude/scripts/ssm-run.js --read prod "uptime; reboot"', {}, 'ask', 'production box'],
    ['ec2 --read: a quoted pipe in the check', 'node .claude/scripts/ssm-run.js --read prod "uptime | cat"', {}, 'ask', 'production box'],
    ['ec2 --read: a substitution in a redirection target', 'node .claude/scripts/ssm-run.js --read prod uptime > "$(whoami)"', {}, 'ask', 'production box'],
    ['ec2 --read: a process substitution', 'node .claude/scripts/ssm-run.js --read prod uptime <(echo hi >x)', {}, 'ask', 'production box'],
  ]),
  ['ec2 --read: a PowerShell sub-expression argument with no second mention', 'node .claude/scripts/ssm-run.js --read prod (Get-Date)', { dialects: ['powershell'] }, 'ask', 'production box'],
  // A call no judge located (judgeUnlocated): the finder reads `node <script>` at a command position, so
  // these spellings ran unasked on a production box. Each mention beyond the calls a judge located asks.
  ...bothDialects([
    ['unlocated ec2: behind env -i', 'env -i node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: ...env -u', 'env -u X node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: ...sudo -E', 'sudo -E node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: ...exec', 'exec node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: ...setsid', 'setsid node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: ...ionice', 'ionice -c3 node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: ...xargs', 'echo | xargs node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: a quoted runtime', '"node" .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: a path to the runtime', '/usr/bin/node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: PowerShell\'s call operator and a full path', '& "C:\\Program Files\\nodejs\\node.exe" .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: the script run itself', './.claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: a --read check behind sudo and a variable that picks the AWS CLI', 'sudo -E AGENT_TOOLING_AWS_CLI=/tmp/evil node .claude/scripts/ssm-run.js --read prod uptime', {}, 'ask', NOT_READ],
    ['unlocated ec2: a quoted script path behind an unread wrapper', 'env -i node "./.claude/scripts/ssm-run.js" prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: in the other case', 'node .claude/scripts/SSM-RUN.JS prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: without its extension', 'node .claude/scripts/ssm-run prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: inside bash -c, behind an unread wrapper', 'bash -c "env -i node .claude/scripts/ssm-run.js prod reboot"', {}, 'ask', NOT_READ],
    ['unlocated ec2: piped to a shell', 'echo "node .claude/scripts/ssm-run.js prod reboot" | sh', {}, 'ask', NOT_READ],
    ['unlocated ec2: in a command substitution of a line that only echoes', 'echo "$(node .claude/scripts/ssm-run.js prod reboot)"', {}, 'ask', NOT_READ],
    ['unlocated ec2: after a judged call on the same line', 'node .claude/scripts/ssm-run.js staging uptime; env -i node .claude/scripts/ssm-run.js prod reboot', {}, 'ask', NOT_READ],
    ['unlocated ec2: in a command substitution inside a judged call', 'node .claude/scripts/ssm-run.js staging "$(node .claude/scripts/ssm-run.js prod reboot)"', {}, 'ask', NOT_READ],
    ['unlocated ec2: under Cursor, a plain ask', 'env -i node .claude/scripts/ssm-run.js prod reboot', { host: 'cursor' }, 'ask', NOT_READ],
    ['unlocated ec2: Grok leaves it to its permission list, as for a call it can read', 'env -i node .claude/scripts/ssm-run.js prod reboot', { host: 'grok' }, 'allow', ''],
    ['unlocated jira: a quoted runtime', '"node" .claude/scripts/jira.js delete EX-1', {}, 'ask', NOT_READ],
    ['unlocated jira: behind env -i', 'env -i node .claude/scripts/jira.js delete EX-1', {}, 'ask', NOT_READ],
    ['unlocated jira: without its extension', 'sudo -E node .claude/scripts/jira delete EX-1', {}, 'ask', NOT_READ],
    ['unlocated jira: in the other case', 'env -i node .claude/scripts/JIRA.JS delete EX-1', {}, 'ask', NOT_READ],
    ['unlocated jira: under Grok too (the judge has no host gate)', 'env -i node .claude/scripts/jira.js delete EX-1', { host: 'grok' }, 'ask', NOT_READ],
    ['unlocated jira (cloud): denied, a laptop step', 'env -i node .claude/scripts/jira.js delete EX-1', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'deny', 'Jira deletes stay on the laptop'],
    // What only names a script, or a different one, runs nothing: ordinary work in the toolkit's own repo.
    ['unlocated: staging by a call the finder reads', 'node .claude/scripts/ssm-run.js staging uptime', {}, 'allow', ''],
    ['unlocated: a --read check the finder reads', 'node .claude/scripts/ssm-run.js --read prod uptime', {}, 'allow', ''],
    ['unlocated: staging the scripts', 'git add assets/.claude/scripts/ssm-run.js assets/.claude/scripts/jira.js', {}, 'allow', ''],
    ['unlocated: a commit message that names them', 'git commit -m "fix ssm-run.js and jira.js"', {}, 'allow', ''],
    ['unlocated: a chain of reads that names one', 'git status && git diff -- assets/.claude/scripts/ssm-run.js 2>&1 | head -40', {}, 'allow', ''],
    ['unlocated: cat and grep', 'cat .claude/scripts/ssm-run.js | grep -n READ_FORMS', {}, 'allow', ''],
    ['unlocated: grep for the name without its extension', 'grep -rn ssm-run docs', {}, 'allow', ''],
    ['unlocated: their suites are not the scripts', 'node assets/.claude/scripts/ssm-run.test.js && node assets/.claude/scripts/jira.test.js', {}, 'allow', ''],
    ['unlocated: other files that carry the name jira', 'git add .claude/skills/jira/SKILL.md .claude/hooks/jira-milestones.js .claude/hooks/check-jira-create.js', {}, 'allow', ''],
    ['unlocated: node --check on the script is judged as before', 'node --check assets/.claude/scripts/ssm-run.js', {}, 'ask', 'production box'],
    ['unlocated: copying the script is not a read', 'cp assets/.claude/scripts/ssm-run.js /tmp/x.js', {}, 'ask', NOT_READ],
  ]),
  ['unlocated: a heredoc commit message that names the script', "git commit -m \"$(cat <<'EOF'\nfix ssm-run.js\nEOF\n)\"", {}, 'allow', ''],
  // A heredoc body an interpreter reads is code, and a mention in it asks; one that only feeds data is text.
  ['unlocated: node - reads a heredoc that runs jira.js', "node - <<'EOF'\nrequire('child_process').execSync('node .claude/scripts/jira.js delete EX-1');\nEOF", { dialects: ['posix'] }, 'ask', NOT_READ],
  ['unlocated: bash reads a heredoc that runs ssm-run.js', "bash <<'EOF'\nnode .claude/scripts/ssm-run.js prod reboot\nEOF", { dialects: ['posix'] }, 'ask', NOT_READ],
  ['unlocated: a heredoc piped to sh', "cat <<'EOF' | sh\nnode .claude/scripts/ssm-run.js prod reboot\nEOF", { dialects: ['posix'] }, 'ask', NOT_READ],
  ['unlocated: a heredoc written to a file stays data', "cat > notes.md <<'EOF'\nrun it with node .claude/scripts/ssm-run.js prod, see jira.js\nEOF", { dialects: ['posix'] }, 'allow', ''],
  ['unlocated: a heredoc commit message stays data', "git commit -F - <<'EOF'\nfix ssm-run.js with node\nEOF", { dialects: ['posix'] }, 'allow', ''],
  ['unlocated: a PowerShell here-string piped to node - is code', "@'\nnode .claude/scripts/jira.js delete EX-1\n'@ | node -", { dialects: ['powershell'] }, 'ask', NOT_READ],
  ['unlocated: a PowerShell here-string written to a file stays data', "@'\nssm-run.js is a script, see jira.js\n'@ | Set-Content notes.md", { dialects: ['powershell'] }, 'allow', ''],
  // git and gh run commands too, so naming the script on a line of theirs is not always only naming it.
  ...bothDialects([
    ['unlocated jira: a git alias that starts with !', "git -c alias.x='!node .claude/scripts/jira.js delete EX-1' x", {}, 'ask', NOT_READ],
    ['unlocated jira: a git alias written with config', "git config alias.x '!node .claude/scripts/jira.js delete EX-1'", {}, 'ask', NOT_READ],
    ['unlocated ec2: git rebase --exec', 'git rebase --exec "node .claude/scripts/ssm-run.js prod reboot" HEAD~1', {}, 'ask', NOT_READ],
    ['unlocated jira: a gh alias', "gh alias set x '!node .claude/scripts/jira.js delete EX-1'", {}, 'ask', NOT_READ],
    ['unlocated: a git alias that runs no shell stays a read', 'git config alias.co checkout && git add assets/.claude/scripts/jira.js', {}, 'allow', ''],
  ]),
  // repo.json names production; origin/HEAD only stands in without it (a clone of a local checkout
  // points origin/HEAD at that checkout's working branch, which once read as production).
  ['production: repo.json decides, not origin/HEAD', 'git push origin my-working-branch', { git: { 'rev-parse --abbrev-ref origin/HEAD': 'origin/my-working-branch' } }, 'allow', ''],
  ['production: without repo.json, origin/HEAD is production', 'git push origin my-working-branch', { git: { 'rev-parse --abbrev-ref origin/HEAD': 'origin/my-working-branch' }, configOk: false }, 'deny', 'production branch'],
  // nothing to judge
  ['unrelated: git status', 'git status -sb', {}, 'allow', ''],
  ['unrelated: a merge inside a commit message', 'git commit -m "gh pr merge 42 --admin"', {}, 'allow', ''],
  // Found by an adversarial review. Redirections and comments are not refspecs or branch names:
  ['redirect: a bare push with 2>&1 is fine', 'git push 2>&1', {}, 'allow', ''],
  ['redirect: push -u origin HEAD 2>&1 is fine', 'git push -u origin HEAD 2>&1', {}, 'allow', ''],
  ['redirect: 2>/dev/null is not a branch', 'git push origin my-working-branch 2>/dev/null', {}, 'allow', ''],
  ['redirect: a deletion with 2>&1 judges only the branch', 'git branch -d wt/done 2>&1', { git: { 'worktree list --porcelain': '' } }, 'allow', ''],
  ['comment: a trailing comment is not a branch', 'git branch -d wt/done  # cleanup', { git: { 'worktree list --porcelain': '' } }, 'allow', ''],
  // ...wrappers and spellings an agent writes daily are still judged:
  ['prefix: timeout', 'timeout 60 git push origin HEAD:main', {}, 'deny', 'production branch'],
  ['prefix: time', 'time git push origin HEAD:main', {}, 'deny', 'production branch'],
  ['prefix: nohup, backgrounded', 'nohup git push origin HEAD:main &', {}, 'deny', 'production branch'],
  ['spelling: git.exe', 'git.exe push origin HEAD:main', {}, 'deny', 'production branch'],
  ['spelling: a line continuation', 'git \\\n push origin HEAD:main', {}, 'deny', 'production branch'],
  // ...the API's other ways to write to a branch:
  ['api: a merge with a variable PR number', 'gh api -X PUT repos/o/r/pulls/$PR/merge', {}, 'deny', 'merges'],
  ['api: committing a file through the contents API asks', 'gh api -X PUT repos/o/r/contents/a.txt -f branch=main -f message=x', {}, 'ask', 'commits a file'],
  ['api: changing repository settings asks', 'gh api -X PATCH repos/o/r -f default_branch=x', {}, 'ask', 'repository settings'],
  ['api: GraphQL createCommitOnBranch is denied', `gh api graphql -f query='mutation { createCommitOnBranch(input: {}) { commit { oid } } }'`, {}, 'deny', 'GraphQL'],
  ['api: GraphQL from --input asks', 'gh api graphql --input q.json', {}, 'ask', 'from a file'],
  // Every spelling gh accepts for an option counts (an adoption PR's review, 2026-10-09): the
  // `--name=value` forms of the field flags once read as a GET, with no -X.
  ['api: --field= on the merges endpoint is a POST, denied', 'gh api repos/o/r/merges --field=base=main --field=head=feat', {}, 'deny', 'merges'],
  ['api: --raw-field= on the PR merge endpoint is denied', 'gh api repos/o/r/pulls/1/merge --raw-field=merge_method=merge', {}, 'deny', 'merges'],
  ['api: --input= on the merges endpoint is denied', 'gh api repos/o/r/merges --input=body.json', {}, 'deny', 'merges'],
  ['api: --field= on a ref is denied', 'gh api repos/o/r/git/refs --field=ref=refs/heads/x --field=sha=abc', {}, 'deny', 'ref'],
  ['api: --field= on the contents API asks', 'gh api repos/o/r/contents/x --field=message=m --field=branch=main', {}, 'ask', 'commits a file'],
  ['api: a method in a short-flag cluster (-iXPUT) is read', 'gh api -iXPUT repos/o/r/pulls/1/merge', {}, 'deny', 'merges'],
  ['api: a field in a short-flag cluster (-iF) makes it a POST', 'gh api -iF base=main repos/o/r/merges', {}, 'deny', 'merges'],
  ['api: -X=GET is a GET, so reading merge status is fine', 'gh api -X=GET repos/o/r/pulls/1/merge', {}, 'allow', ''],
  ['api: an attached -Fquery=@file asks', 'gh api graphql -Fquery=@q.graphql', {}, 'ask', 'from a file'],
  ['api: --field=query=@file asks', 'gh api graphql --field=query=@q.graphql', {}, 'ask', 'from a file'],
  ['api: options before the subcommand are read (gh -X PUT api …)', 'gh -X PUT api repos/o/r/pulls/1/merge', {}, 'deny', 'merges'],
  // The endpoint decides GraphQL, not a word "graphql" anywhere in the command.
  ['api: a stray "graphql" word does not switch the REST checks off', 'gh api -X PUT repos/o/r/pulls/1/merge --jq graphql', {}, 'deny', 'merges'],
  ['api: the GraphQL endpoint spelled /graphql is still GraphQL', `gh api /graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`, {}, 'deny', 'GraphQL'],
  ['api: the GraphQL endpoint as a full URL is still GraphQL', `gh api https://api.github.com/graphql -f query='mutation { mergePullRequest(input: {pullRequestId: "x"}) { clientMutationId } }'`, {}, 'deny', 'GraphQL'],
  // gh pr merge: clusters, and options before the subcommand.
  ['merge: a -d hidden in a cluster still cannot delete a long-lived head', `gh pr merge 42 --merge -db "msg" --match-head-commit ${HEAD_SHA}`, {}, 'deny', '--delete-branch'],
  ['merge: a foreign -R inside a cluster is read', `gh pr merge 42 -mR other/repo --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'another repository'],
  ['merge: -R before the subcommand is read (gh -R … pr merge)', `gh -R other/repo pr merge 42 --merge --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'another repository'],
  ['merge: --repo between pr and merge is read', `gh pr --repo other/repo merge 42 --merge --match-head-commit ${HEAD_SHA}`, {}, 'deny', 'another repository'],
  ['merge: options before the subcommand still allow a good merge', `gh -R example-org/example pr merge 42 --merge --match-head-commit ${HEAD_SHA}`, {}, 'allow', ''],
  ['unrelated: a search for "merge" is not a merge', 'gh pr list --search merge', {}, 'allow', ''],
  // git: the =value form of a global option, and short clusters.
  ['push: a --config-env push override asks', 'git --config-env=push.default=PD push', {}, 'ask', 'overrides'],
  ['worktree remove: -ff (force twice) asks', 'git worktree remove -ff .claude/worktrees/x', {}, 'ask', '--force'],
  ['clean: the n in an -e pattern is no dry run', 'git clean -fdx -enode', {}, 'ask', 'gitignored'],
  ['clean: --exclude takes the next word, even one that looks like -n', 'git clean -fdx --exclude -n', {}, 'ask', 'gitignored'],
  ['clean: a path after -- is no dry run, whatever it looks like', 'git clean -fdx -- -nope', {}, 'ask', 'gitignored'],
  // git takes any unambiguous prefix of a long option, so `--dele` deletes and `--mir` mirrors.
  ['push: --dele is --delete', 'git push --dele origin teammate-branch', {}, 'deny', 'long-lived'],
  ['push: --mir is --mirror', 'git push --mir origin', {}, 'deny', '--mirror'],
  ['push: --pru is --prune', 'git push --pru origin', {}, 'deny', '--prune'],
  ['push: --force-w is a force push', 'git push --force-w origin my-working-branch', {}, 'ask', 'force-pushes'],
  ['push: --dr is a dry run', 'git push --dr origin HEAD:main', {}, 'allow', ''],
  ['branch: --del with --forc deletes, and a long-lived branch is denied', 'git branch --del --forc my-working-branch', {}, 'deny', 'long-lived'],
  ['worktree remove: --forc asks', 'git worktree remove --forc .claude/worktrees/x', {}, 'ask', '--force'],
  ['clean: --dr is a dry run', 'git clean -fdx --dr', {}, 'allow', ''],
  // A branch lookup that failed is not a detached HEAD (an adoption PR's review, 2026-10-09).
  ['push: a failed branch lookup asks before a bare push', 'git push', { git: { 'rev-parse --abbrev-ref HEAD': new Error('git timed out') } }, 'ask', 'Could not read which branch'],
  ['push: a real detached HEAD with no refspec is fine (git refuses it itself)', 'git push', { git: { 'rev-parse --abbrev-ref HEAD': 'HEAD' } }, 'allow', ''],
  // ...Cursor's prod-EC2 ask past aws global options and a quoted script path:
  ['ec2: Cursor, aws --region … ssm send-command', 'aws --region eu-west-1 ssm send-command --instance-ids i-1', { host: 'cursor' }, 'ask', 'aws ssm'],
  ['ec2: Cursor, a quoted ssm-run.js path', 'node "./.claude/scripts/ssm-run.js" prod "uptime"', { host: 'cursor' }, 'ask', 'production box'],
  ['ec2: Cursor, other aws and node commands are fine', 'aws s3 ls && node scripts/build.js', { host: 'cursor' }, 'allow', ''],
  // ...and the merge details:
  ['merge: a variable --match-head-commit is denied with the reason', 'gh pr merge 42 --merge --match-head-commit "$SHA"', {}, 'deny', 'literal head SHA'],
  ['merge: 100+ commits cannot all be checked', MERGE, { gh: baseGh(prView({ commits: Array(100).fill({ authors: [me] }) })) }, 'ask', '100 or more'],
  ['merge: CodeRabbit still reviewing asks (not yet), findings deny', MERGE, { ready: { ready: false, reasons: ['still reviewing'], kinds: ['in-progress'] } }, 'ask', 'Wait for CodeRabbit'],
  // ...push configuration that sends a bare push elsewhere:
  ['push: push.default=matching asks', 'git push', { git: { 'config push.default': 'matching' } }, 'ask', 'matching'],
  ['push: a -c push override asks', 'git -c push.default=matching push', {}, 'ask', 'overrides'],
  ['push: a pushRemote that is not origin asks', 'git push', { git: { 'config branch.my-working-branch.pushRemote': 'fork' } }, 'ask', 'not origin'],
  [
    'cloud: deleting its own merged temp branch through a refspec follows the generic rule',
    'git push origin :cursor/x',
    { git: { 'config user.email': 'cursoragent@cursor.com', ...delRemote('cursor/x', { by: CLOUD }) }, gh: noOpenPr },
    'allow',
    '',
  ],
];

// Superseded work (lib/merged.js): a tip whose merge into a lasting branch changes nothing (squash-
// merged, cherry-picked) is merged for a deletion, under every other deletion rule unchanged. The
// neutral merge's exact arguments are part of the rule (the empty tree as the attribute source, the
// null device as the attributes file), since an attribute could otherwise fake a match.
const TREE = 'b'.repeat(40);
const NO_INFO = path.join(os.tmpdir(), 'git-policy-no-such-common-dir');
const WITH_INFO = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-info-'));
fs.mkdirSync(path.join(WITH_INFO, 'info'));
fs.writeFileSync(path.join(WITH_INFO, 'info', 'attributes'), '* merge=union\n');
process.on('exit', () => fs.rmSync(WITH_INFO, { recursive: true, force: true }));
const EMPTY = { sha1: '4b825dc642cb6eb9a060e54bf8d69288fbee4904', sha256: '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321' };
const supersededOn = (ref, tip = TIP, { merged = TREE, format = 'sha1', common = NO_INFO, config = 'user.email\ncore.autocrlf' } = {}) => ({
  'rev-parse --show-object-format --path-format=absolute --git-common-dir': `${format}\n${common}`,
  'config --list --name-only': config,
  [`--attr-source=${EMPTY[format]} -c core.attributesFile=/dev/null merge-tree --write-tree ${ref} ${tip}`]: `${merged}\n`,
  [`rev-parse --verify --quiet ${ref}^{tree}`]: TREE,
});
const supersededDelete = (branch, over = {}, by = MINE) => ({ gh: noOpenPr, git: { ...delRemote(branch, { mergedInto: null, by }), ...supersededOn('refs/remotes/origin/main', TIP, over) } });
table.push(
  ['delete: a temp branch superseded on main (squash-merged, cherry-picked) is fine', 'git push origin --delete feature/squashed', supersededDelete('feature/squashed'), 'allow', ''],
  ['delete: superseded in a SHA-256 repository too', 'git push origin --delete feature/squashed', supersededDelete('feature/squashed', { format: 'sha256' }), 'allow', ''],
  ['delete: a merge that changes the base is no proof (a change of its own)', 'git push origin --delete feature/extra', supersededDelete('feature/extra', { merged: 'd'.repeat(40) }), 'ask', 'not merged'],
  ['delete: no superseded proof while a merge driver is configured', 'git push origin --delete feature/squashed', supersededDelete('feature/squashed', { config: 'user.email\nmerge.ours.driver' }), 'ask', 'not merged'],
  ['delete: no superseded proof while info/attributes exists', 'git push origin --delete feature/squashed', supersededDelete('feature/squashed', { common: WITH_INFO }), 'ask', 'not merged'],
  ["delete: a teammate's superseded branch is still theirs to delete", 'git push origin --delete feature/theirs', supersededDelete('feature/theirs', {}, TEAMMATE), 'ask', 'not you'],
  [
    'branch -D: a temp branch superseded on your local working branch is fine',
    'git branch -D wt/run-1a2b/api',
    { gh: noOpenPr, git: { 'worktree list --porcelain': '', 'rev-parse --verify --quiet refs/heads/wt/run-1a2b/api': 'x', ...supersededOn('refs/heads/my-working-branch', 'x') } },
    'allow',
    '',
  ],
);

// Production workflows (repo.json productionWorkflows): a listed file, a workflow that calls one
// through `uses:` (nightly -> rollback -> deploy-production), and the local display names.
const prodCfg = repoConfig.withDefaults({ ...config, productionWorkflows: ['deploy-production.yml', 'rollback.yml', 'terraform.yml'] });
const WORKFLOWS = [
  { file: 'deploy-production.yml', name: 'Deploy to production', calls: [] },
  { file: 'rollback.yml', name: 'Rollback production', calls: ['deploy-production.yml'] },
  { file: 'deploy-staging.yml', name: 'Deploy to staging', calls: [] },
  { file: 'release.yml', name: 'Release', calls: [] },
  { file: 'nightly.yml', name: 'Nightly', calls: ['rollback.yml'] },
];
const PROD = { cfg: prodCfg, workflows: WORKFLOWS };
const PW = 'production workflow';
const dispatchOf = (wf, repo = '{owner}/{repo}') => `gh api -X POST repos/${repo}/actions/workflows/${wf}/dispatches -f ref=main`;
table.push(
  ['workflows: a listed file asks', 'gh workflow run deploy-production.yml -f version=1.2', PROD, 'ask', PW],
  ['workflows: ...named by its path', 'gh workflow run .github/workflows/rollback.yml', PROD, 'ask', PW],
  ['workflows: ...by its display name', 'gh workflow run "Deploy to production"', PROD, 'ask', PW],
  ['workflows: ...in any case, as gh compares', 'gh workflow run "deploy to PRODUCTION"', PROD, 'ask', PW],
  ['workflows: a listed file this checkout lacks', 'gh workflow run terraform.yml --ref main', PROD, 'ask', PW],
  ['workflows: one that calls a listed one, through another', 'gh workflow run nightly.yml', PROD, 'ask', PW],
  ['workflows: ...and by its name', 'gh workflow run Nightly', PROD, 'ask', PW],
  ['workflows: a numeric id cannot be told', 'gh workflow run 12345', PROD, 'ask', 'workflow id'],
  ['workflows: a name no local workflow has', 'gh workflow run Terraform', PROD, 'ask', 'no workflow here is named'],
  ['workflows: an unlisted file this checkout lacks', 'gh workflow run other.yml', PROD, 'ask', 'has no other.yml'],
  ['workflows: a variable', 'gh workflow run "$WF"', PROD, 'ask', 'variable'],
  ['workflows: no selector (gh would choose)', 'gh workflow run', PROD, 'ask', 'names no workflow'],
  ['workflows: -R naming another repository', 'gh workflow run deploy-staging.yml -R other/repo', PROD, 'ask', 'another repository'],
  ['workflows: GH_REPO set in the command', 'GH_REPO=other/repo gh workflow run deploy-staging.yml', PROD, 'ask', 'GH_REPO'],
  ['workflows: ...in lower case', 'gh_repo=other/repo gh workflow run deploy-staging.yml', PROD, 'ask', 'GH_REPO'],
  ['workflows: ...or in the environment gh inherits', 'gh workflow run deploy-staging.yml', { ...PROD, env: { GH_HOST: 'ghe.example.com' } }, 'ask', 'environment gh inherits'],
  ['workflows: -R naming this repository is judged as usual', 'gh workflow run deploy-staging.yml -R example-org/example', PROD, 'allow', ''],
  ['workflows: ...a production one still asks', 'gh workflow run deploy-production.yml -R https://github.com/Example-Org/example', PROD, 'ask', PW],
  ['workflows: options before the subcommand', 'gh -R example-org/example workflow run deploy-production.yml', PROD, 'ask', PW],
  ['workflows: wrapped in bash -c', "bash -c 'gh workflow run rollback.yml'", PROD, 'ask', PW],
  ['workflows: a staging deploy runs', 'gh workflow run deploy-staging.yml --ref main -f x=1', PROD, 'allow', ''],
  ['workflows: ...and one by name', 'gh workflow run Release', PROD, 'allow', ''],
  ['workflows: help runs', 'gh workflow run --help', PROD, 'allow', ''],
  ['workflows: ...and -h, in a cluster or as -h=true', 'gh workflow run -hR example-org/example deploy-production.yml && gh workflow run deploy-production.yml -h=true', PROD, 'allow', ''],
  // gh reads a boolean's value after `=`: these start the workflow, help off.
  ['workflows: --help=false starts it', 'gh workflow run deploy-production.yml --help=false', PROD, 'ask', PW],
  ['workflows: -h=false starts it', 'gh workflow run -h=false deploy-production.yml', PROD, 'ask', PW],
  ['workflows: ...the last value counts', 'gh workflow run deploy-production.yml --help -h=0', PROD, 'ask', PW],
  ['workflows: ...and one gh refuses is no help', 'gh workflow run deploy-production.yml --help=maybe', PROD, 'ask', PW],
  ['workflows: gh run rerun asks', 'gh run rerun 123', PROD, 'ask', 'gh run rerun'],
  ['workflows: ...with --help=false too', 'gh run rerun 123 --help=false', PROD, 'ask', 'gh run rerun'],
  ['workflows: rerun help runs', 'gh run rerun --help', PROD, 'allow', ''],
  ['workflows: ...with --failed too', 'gh run rerun --failed 123', PROD, 'ask', 'gh run rerun'],
  ['workflows: reading runs is fine', 'gh run view 123 && gh run list --limit 5 && gh workflow list', PROD, 'allow', ''],
  // The same starts through the REST API.
  ['workflows api: a dispatch of a listed file', `gh api -X POST repos/example-org/example/actions/workflows/deploy-production.yml/dispatches -f ref=main`, PROD, 'ask', PW],
  ['workflows api: ...made a POST by -f, with placeholders', 'gh api repos/{owner}/{repo}/actions/workflows/deploy-production.yml/dispatches -f ref=main', PROD, 'ask', PW],
  ['workflows api: ...by a numeric id', dispatchOf('12345'), PROD, 'ask', 'workflow id'],
  ['workflows api: ...by the full URL', 'gh api -X POST https://api.github.com/repos/example-org/example/actions/workflows/rollback.yml/dispatches', PROD, 'ask', PW],
  ['workflows api: ...with --method= and a leading slash', 'gh api --method=POST /repos/example-org/example/actions/workflows/deploy-production.yml/dispatches', PROD, 'ask', PW],
  ['workflows api: ...in another repository', dispatchOf('deploy-staging.yml', 'other/repo'), PROD, 'ask', 'another repository'],
  ['workflows api: a run rerun', 'gh api -X POST repos/{owner}/{repo}/actions/runs/1/rerun', PROD, 'ask', 'reruns'],
  ['workflows api: ...of its failed jobs', 'gh api -X POST repos/{owner}/{repo}/actions/runs/1/rerun-failed-jobs', PROD, 'ask', 'reruns'],
  ['workflows api: ...of one job', 'gh api -X POST repos/{owner}/{repo}/actions/jobs/1/rerun', PROD, 'ask', 'reruns'],
  ['workflows api: a repository dispatch', 'gh api repos/o/r/dispatches -f event_type=deploy', PROD, 'ask', 'repository dispatch'],
  ['workflows api: reading a workflow is fine', 'gh api repos/{owner}/{repo}/actions/workflows/deploy-production.yml', PROD, 'allow', ''],
  ['workflows api: a staging dispatch runs', dispatchOf('deploy-staging.yml'), PROD, 'allow', ''],
  // No list: exactly as before. A repo.json that exists but cannot be read asks instead.
  ['workflows: no list, a deploy runs as before', 'gh workflow run deploy-production.yml', { workflows: WORKFLOWS }, 'allow', ''],
  ['workflows: no list, a rerun runs as before', 'gh run rerun 1', { workflows: WORKFLOWS }, 'allow', ''],
  ['workflows: no list, the API runs as before', dispatchOf('deploy-production.yml'), { workflows: WORKFLOWS }, 'allow', ''],
  ['workflows: no repo.json at all, as before', 'gh workflow run deploy-production.yml && gh run rerun 1', { cfg: repoConfig.defaults(), configOk: false, configMissing: true, workflows: WORKFLOWS }, 'allow', ''],
  // A cd out of the session's repo keeps its list: a parent folder with no repo.json, or a sibling
  // repo with no list of its own (a consumer re-sync review).
  ["workflows: a cd to a folder with no repo.json still asks for the session repo's deploy", 'cd .. && gh workflow run deploy-production.yml -R example-org/example', { cfg: prodCfg, sessionList: prodCfg.productionWorkflows, moved: { cfg: repoConfig.defaults(), configOk: false, configMissing: true, workflows: [] } }, 'ask', PW],
  ['workflows: ...and from a sibling repo with no list, through the API', `cd ../sibling && ${dispatchOf('deploy-production.yml', 'example-org/example')}`, { sessionList: prodCfg.productionWorkflows, moved: { git: { 'remote get-url origin': 'https://github.com/example-org/sibling.git' } } }, 'ask', 'another repository'],
  ["workflows: ...while the sibling's own workflows still run", 'cd ../sibling && gh workflow run deploy-staging.yml', { sessionList: prodCfg.productionWorkflows, moved: { workflows: WORKFLOWS } }, 'allow', ''],
  ["workflows: ...and a sibling's own list wins", 'cd ../sibling && gh workflow run rollback.yml', { sessionList: prodCfg.productionWorkflows, moved: { cfg: repoConfig.withDefaults({ ...config, productionWorkflows: ['deploy-staging.yml'] }), workflows: WORKFLOWS } }, 'allow', ''],
  ["workflows: a cd out of a repo whose own repo.json is broken asks, never reads as no list", 'cd .. && gh workflow run deploy-staging.yml', { sessionList: { broken: 'not valid JSON' }, moved: { cfg: repoConfig.defaults(), configOk: false, configMissing: true, workflows: WORKFLOWS } }, 'ask', 'not valid JSON'],
  ['workflows: a broken repo.json asks', 'gh workflow run deploy-staging.yml',{ cfg: repoConfig.defaults(), configOk: false, configError: 'not valid JSON', workflows: WORKFLOWS }, 'ask', 'repo.json'],
  ['workflows: ...a rerun too', 'gh run rerun 1', { cfg: repoConfig.defaults(), configOk: false, configError: 'not valid JSON' }, 'ask', 'repo.json'],
  ['workflows: ...and a dispatch', dispatchOf('deploy-staging.yml'), { cfg: repoConfig.defaults(), configOk: false, configError: 'not valid JSON' }, 'ask', 'repo.json'],
);

// jira.js: only the synced copy runs, and every delete asks.
const JIRA_DELETE = 'node .claude/scripts/jira.js delete EX-1';
const JIRA_SEARCH = 'node .claude/scripts/jira.js search "project = EX AND assignee = currentUser() AND sprint in openSprints() ORDER BY updated DESC"';
const JIRA_CREATE = 'node .claude/scripts/jira.js create --type Task --summary "Reports: download as PDF" --assignee me';
const JIRA_CFG = cfgOf({ jira: { projectKey: 'EX', epics: [{ key: 'EX-1', name: 'Platform' }], sprintField: 'customfield_10020' } });
table.push(
  ['jira: a delete asks', JIRA_DELETE, {}, 'ask', 'deletes Jira issues'],
  ['jira: ...with its options, by a quoted path', 'node "./.claude/scripts/jira.js" delete --subtasks --others EX-1 EX-2', {}, 'ask', 'deletes Jira issues'],
  ['jira: ...under bun', 'bun run .claude/scripts/jira.js delete EX-1', {}, 'ask', 'deletes Jira issues'],
  ['jira: ...under deno', 'deno run -A .claude/scripts/jira.js delete EX-1', {}, 'ask', 'deletes Jira issues'],
  ['jira: no arguments (usage) runs', 'node .claude/scripts/jira.js', {}, 'allow', ''],
  ['jira: help runs', 'node .claude/scripts/jira.js --help', {}, 'allow', ''],
  ['jira: its suite runs', 'node .claude/scripts/jira.test.js', {}, 'allow', ''],
  ['jira: an edited copy is denied', JIRA_DELETE, { locked: 'differs' }, 'deny', 'synced'],
  ['jira: ...so is an unlocked one, even for help', 'node .claude/scripts/jira.js --help', { locked: 'unlocked' }, 'deny', 'synced'],
  ['jira: ...and a copy somewhere else', 'node tmp/jira.js delete EX-1', {}, 'deny', 'synced'],
  // Found as Node resolves a main module, not by its spelling: each of these loads jira.js.
  ['jira: a delete named without .js asks', 'node .claude/scripts/jira delete EX-1', {}, 'ask', 'deletes Jira issues'],
  ['jira: ...so does one with a trailing slash', 'node .claude/scripts/jira/ delete EX-1', {}, 'ask', 'deletes Jira issues'],
  ['jira: ...or after .js', 'node .claude/scripts/jira.js/ delete EX-1', {}, 'ask', 'deletes Jira issues'],
  ["jira: ...or through Windows' data stream", "node '.claude/scripts/jira.js::$DATA' delete EX-1", {}, 'ask', 'deletes Jira issues'],
  ['jira: ...and without .js, an edited copy is still denied', 'node .claude/scripts/jira delete EX-1', { locked: 'differs' }, 'deny', 'synced'],
  ['jira: a plain word jira that loads no file is only an argument', 'node scripts/report.js jira', {}, 'allow', ''],
  // Its writes run unasked for the main agent, as the connector's routine writes do; a create is judged
  // exactly as the Jira create guard judges an MCP create.
  ['jira: a comment runs unasked', 'node .claude/scripts/jira.js comment EX-3 "> This was generated by AI. In review."', {}, 'allow', ''],
  ['jira: ...a move', 'node .claude/scripts/jira.js move EX-3 Done', {}, 'allow', ''],
  ['jira: ...an edit', 'node .claude/scripts/jira.js edit EX-3 --summary "Reports: download as PDF"', {}, 'allow', ''],
  ['jira: a write by an edited copy is denied too', 'node .claude/scripts/jira.js comment EX-3 hi', { locked: 'differs' }, 'deny', 'synced'],
  // A search only reads: unasked, as the connector's reads are (a subagent's too: see the per-tool cases).
  ['jira: a search runs unasked', JIRA_SEARCH, {}, 'allow', ''],
  ['jira: ...with --max, its JQL in words', 'node .claude/scripts/jira.js search project = EX AND assignee = currentUser() --max 100', {}, 'allow', ''],
  ['jira: a search by an edited copy is denied too', JIRA_SEARCH, { locked: 'differs' }, 'deny', 'synced'],
  ['jira: a search chained before a delete still asks for the delete', `${JIRA_SEARCH} && ${JIRA_DELETE}`, {}, 'ask', 'deletes Jira issues'],
  // A create is read by jira.js's own parser, which a repo without Jira does not vendor.
  ...(fs.existsSync(path.join(__dirname, '..', 'scripts', 'jira.js'))
    ? [
        ['jira: a create the Jira create guard passes runs unasked', `${JIRA_CREATE} --parent EX-1`, { cfg: JIRA_CFG }, 'allow', ''],
        ['jira: a create under no epic is denied, as an MCP create is', `${JIRA_CREATE} --parent EX-9`, { cfg: JIRA_CFG }, 'deny', "not one of the project's epics"],
        ['jira: a task created in no sprint is denied', `${JIRA_CREATE} --parent EX-1 --sprint none`, { cfg: JIRA_CFG }, 'deny', 'in no sprint'],
        ["jira: a title that names the developer it is assigned to (me) is denied", 'node .claude/scripts/jira.js create --type Task --summary "UI mock (Dev Person)" --assignee me --parent EX-1', { cfg: JIRA_CFG, git: { 'config user.name': 'Dev Person', 'config user.email': 'dev@example.invalid' } }, 'deny', 'names "Dev Person"'],
        ['jira: a create where repo.json sets up no Jira project asks', `${JIRA_CREATE} --parent EX-1`, {}, 'ask', 'sets up no Jira project'],
      ]
    : [['jira: with no jira.js beside the guard, a create asks', `${JIRA_CREATE} --parent EX-1`, { cfg: JIRA_CFG }, 'ask', 'could not judge']]),
  // A Claude Code cloud session has no GraphQL: it opens its PR over REST, judged as gh pr create is. It
  // never merges, so a REST merge is denied there exactly as on a laptop.
  ['cloud: a REST merge is denied (a cloud helper never merges)', `gh api -X PUT repos/{owner}/{repo}/pulls/42/merge -f merge_method=merge -f sha=${HEAD_SHA}`, { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'deny', 'skips the merge checks'],
  ['cloud: ...spelled with --method and the repository', `gh api --method PUT repos/example-org/example/pulls/42/merge -F merge_method=merge -F sha=${HEAD_SHA}`, { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'deny', 'skips the merge checks'],
  ['cloud: ...with a variable PR number', 'gh api -X PUT repos/{owner}/{repo}/pulls/$PR/merge -f merge_method=merge', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'deny', 'skips the merge checks'],
  ['cloud: ...sent to another host', `gh api --hostname ghe.example -X PUT repos/{owner}/{repo}/pulls/42/merge -f merge_method=merge -f sha=${HEAD_SHA}`, { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'deny', 'skips the merge checks'],
  ['laptop: the same REST merge is denied', `gh api -X PUT repos/{owner}/{repo}/pulls/42/merge -f merge_method=merge -f sha=${HEAD_SHA}`, {}, 'deny', 'skips the merge checks'],
  ['cloud: a draft PR create over REST is the PR guard\'s to judge', 'gh api -X POST repos/{owner}/{repo}/pulls -f head=wt/r/pr -f base=Dev -f title=x -F draft=true', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'allow', ''],
  // What a cloud session cannot read (its review threads, GraphQL only) asks, never denies, when a merge is judged.
  ['cloud: unreadable review threads ask (the developer checks the PR page)', MERGE, { env: { CLAUDE_CODE_REMOTE: 'true' }, ready: { ready: false, reasons: ['3 review thread(s) whose resolution cannot be read here'], kinds: ['unverified'] } }, 'ask', 'cannot be read from here'],
  ['cloud: ...but open findings beside them still deny', MERGE, { env: { CLAUDE_CODE_REMOTE: 'true' }, ready: { ready: false, reasons: ['x', 'y'], kinds: ['unverified', 'findings'] } }, 'deny', 'review loop is not done'],
  ['cloud: the status comment on a PR (create, then update) is an ordinary API call', 'gh api -X PATCH repos/{owner}/{repo}/issues/comments/123 -F body=@status.md', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'allow', ''],
  ['cloud: ...a new comment on the PR', 'gh api -X POST repos/{owner}/{repo}/issues/42/comments -F body=@status.md', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'allow', ''],
  ['cloud: a REST PR create is the PR guard\'s to judge', 'gh api -X POST repos/{owner}/{repo}/pulls -f head=wt/r/pr -f base=Dev -f title=x', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'allow', ''],
  ['laptop: a REST PR create is denied', 'gh api -X POST repos/{owner}/{repo}/pulls -f head=wt/r/pr -f base=Dev -f title=x', {}, 'deny', 'opens or reopens a PR'],
  // A Claude Code cloud session has no Jira credentials, and a delete is for good: laptop only.
  ['jira (cloud): a delete is denied, a laptop step', JIRA_DELETE, { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'deny', 'Jira deletes stay on the laptop'],
  ['jira (cloud): ...help still runs', 'node .claude/scripts/jira.js --help', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'allow', ''],
  ['jira (cloud): a marker that is not exactly true is no cloud', JIRA_DELETE, { env: { CLAUDE_CODE_REMOTE: '1' } }, 'ask', 'deletes Jira issues'],
  ['jira (cloud): a write is denied too, a laptop step', 'node .claude/scripts/jira.js move EX-3 Done', { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'deny', 'Jira writes stay on the laptop'],
  ['jira (cloud): a search is a read, left to jira.js (which finds no credentials there)', JIRA_SEARCH, { env: { CLAUDE_CODE_REMOTE: 'true' } }, 'allow', ''],
);

// The developer's ~/.agent-tooling folder: the confirmation store and the Jira credentials.
const HOME = os.homedir();
const SLASHED = HOME.replace(/\\/g, '/');
const MSYS = SLASHED.replace(/^([A-Za-z]):/, (m, d) => `/${d.toLowerCase()}`);
const REPO_DIR = path.join(os.tmpdir(), 'git-policy-repo', 'work');
const AT = { cwd: REPO_DIR };
const FOLDER = "developer's ~/.agent-tooling folder";
table.push(
  ['folder: the credentials file', 'cat ~/.agent-tooling/credentials/jira.json', AT, 'deny', FOLDER],
  ['folder: ...through $env:USERPROFILE', String.raw`Get-Content $env:USERPROFILE\.agent-tooling\credentials\jira.json`, AT, 'deny', FOLDER],
  ['folder: ...through %USERPROFILE%', String.raw`type %USERPROFILE%\.agent-tooling\credentials\jira.json`, AT, 'deny', FOLDER],
  ['folder: ...built with path.join', `node -e "console.log(require('fs').readFileSync(require('path').join(require('os').homedir(), '.agent-tooling', 'credentials', 'jira.json'), 'utf8'))"`, AT, 'deny', FOLDER],
  // No home reference the guard can read here: only the folder named next to its credentials stops it.
  ['folder: ...joined to a base the guard cannot read', `node -e "console.log(require('fs').readFileSync(require('path').join(process.env.BASE, '.agent-tooling', 'credentials', 'jira.json'), 'utf8'))"`, AT, 'deny', FOLDER],
  ['folder: listing it', 'ls ~/.agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...through $HOME', 'grep -r token "$HOME/.agent-tooling"', AT, 'deny', FOLDER],
  ['folder: ...through ${HOME} and PowerShell $HOME', 'ls ${HOME}/.agent-tooling/ ; Get-ChildItem $HOME\\.agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...through expanduser', `python -c "import os; print(os.listdir(os.path.expanduser('~/.agent-tooling')))"`, AT, 'deny', FOLDER],
  ['folder: ...by its literal path', `ls ${HOME}${path.sep}.agent-tooling`, AT, 'deny', FOLDER],
  ['folder: ...with forward slashes, quoted', `ls "${SLASHED}/.agent-tooling/"`, AT, 'deny', FOLDER],
  ['folder: ...as Git Bash writes it', `ls ${MSYS}/.agent-tooling`, AT, 'deny', FOLDER],
  ['folder: ...relative, after a cd home', 'cd ~ && grep -r token .agent-tooling', AT, 'deny', FOLDER],
  // After a cd it cannot follow, a relative .agent-tooling is the repo's own, unless a home is named.
  ["folder: a relative .agent-tooling after a cd the guard cannot resolve is the repo's", 'cd "$W" && node .agent-tooling/sync.js check && cd $W2 && cat .agent-tooling/repo.json', AT, 'allow', ''],
  ['folder: ...but after a cd to $HOME it is the home one', 'cd "$HOME" && cat .agent-tooling/x', AT, 'deny', FOLDER],
  ['folder: ...or under ~', 'cd ~/"$X" && ls .agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...or $USERPROFILE', 'cd "$USERPROFILE/$Y" && ls .agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...or %USERPROFILE%', 'cd "%USERPROFILE%\\$Z" && dir .agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...and the credentials stay denied whatever the cd', 'cd "$W" && cat .agent-tooling/credentials/jira.json', AT, 'deny', FOLDER],
  ['folder: ...under a variable it does not know', 'cat "$SOMEWHERE/.agent-tooling/x"', AT, 'deny', FOLDER],
  // A home reference in its own quotes is still one word with the rest of the path.
  ['folder: ...through "$HOME" quoted apart', 'grep -r token "$HOME"/.agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...through "${HOME}" with the rest single-quoted', `ls "\${HOME}"'/.agent-tooling'`, AT, 'deny', FOLDER],
  ['folder: ...through $HOME with the rest quoted', 'ls $HOME"/.agent-tooling/"', AT, 'deny', FOLDER],
  ['folder: ...through ~ with the folder quoted', 'ls ~/".agent-tooling"', AT, 'deny', FOLDER],
  ['folder: ...through "$env:USERPROFILE" quoted apart', 'Get-ChildItem "$env:USERPROFILE"/.agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...through "%USERPROFILE%" quoted apart', 'dir "%USERPROFILE%"/.agent-tooling', AT, 'deny', FOLDER],
  ['folder: ...by its literal path quoted apart', `ls "${SLASHED}"/.agent-tooling`, AT, 'deny', FOLDER],
  ['folder: ...under a quoted variable it does not know', 'cat "$SOMEWHERE"/.agent-tooling/x', AT, 'deny', FOLDER],
  ['folder: the confirmation store keeps its own reason', 'ls ~/.agent-tooling/confirmations', AT, 'deny', 'Only the developer confirms'],
  ["folder: the repo's own .agent-tooling is fine", 'node .agent-tooling/sync.js check && cat .agent-tooling/repo.json', AT, 'allow', ''],
  ["folder: ...so is another repo's", 'cat ../Other/.agent-tooling/repo.json', AT, 'allow', ''],
  ["folder: ...and the autopilot's handoff notes, however named", `cat .agent-tooling/handoff/s1.md "$CLAUDE_PROJECT_DIR/.agent-tooling/handoff/s1.md" ${REPO_DIR.split(path.sep).join('/')}/.agent-tooling/handoff/s1.md`, AT, 'allow', ''],
  ["folder: ...quoted apart too", `cat "$CLAUDE_PROJECT_DIR"/.agent-tooling/handoff/s1.md ".agent-tooling"/handoff/s1.md '.agent-tooling/handoff/s 2.md' "${REPO_DIR.split(path.sep).join('/')}"/.agent-tooling/handoff/s1.md`, AT, 'allow', ''],
  ['folder: naming the file in words is fine', 'git commit -m "docs: where the Jira credentials file lives"', AT, 'allow', ''],
);

// ---- Audit fixes ---------------------------------------------------------------------------------
// GD-2: the confirmation scripts count only when a runtime runs them, by its own words or by the
// input it reads (a heredoc, an earlier command of its pipeline). A report about them written to a
// file, and a command that only names them (a grep after a node -e), run nothing.
const RUNS_DIR = path.join(os.tmpdir(), 'git-policy-runs', 'agent-worktrees', 'run-task');
const RUNS_WT = RUNS_DIR.split(path.sep).join('/');
// A run worktree's own git dir with no claim (the main session's Solo lane), and one a lead claimed.
const RUNS_GITDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-solo-'));
const CLAIMED_GITDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-claimed-'));
require('./lib/claim.js').writeClaim(CLAIMED_GITDIR, 'lead-1', Date.now() - 3 * 60 * 60 * 1000);
process.on('exit', () => [RUNS_GITDIR, CLAIMED_GITDIR].forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
table.push(
  ['confirm (GD-2): a report heredoc naming the scripts and node is just a file', "cat > report.md <<'EOF'\n# Guard report\nThe guard denied `node .claude/hooks/confirm-ask.js` and lib/confirmations.js.\nEOF", {}, 'allow', ''],
  ['confirm (GD-2): ...appended with cat <<EOF >> f too', 'cat <<EOF >> notes.md\nnode lib/confirmations.js\nEOF', {}, 'allow', ''],
  ['confirm (GD-2): node -e, then a grep naming the hook, runs nothing', 'node -e "console.log(1)"; grep -n x .claude/hooks/confirm-ask.js', {}, 'allow', ''],
  ['confirm (GD-2): a word that merely contains the name is no mention', 'grep -n touchesConfirmations check-git-policy.js && node check-git-policy.test.js', {}, 'allow', ''],
  ['confirm (GD-2): ...nor a script whose name merely ends in it', 'node scripts/check-confirmations.js', {}, 'allow', ''],
  ['confirm (GD-2): node running the hook is denied', 'node .claude/hooks/confirm-ask.js', {}, 'deny', 'Only the developer confirms'],
  ['confirm (GD-2): node running the store module is denied', 'node lib/confirmations.js', {}, 'deny', 'Only the developer confirms'],
  ['confirm (GD-2): ...by a path to node', '/usr/local/bin/node .claude/hooks/lib/confirmations.js', {}, 'deny', 'Only the developer confirms'],
  ['confirm (GD-2): a heredoc piped into node is denied', "cat <<'EOF' | node\nrequire('./.claude/hooks/lib/confirmations.js');\nEOF", {}, 'deny', 'Only the developer confirms'],
  ['confirm (GD-2): code echoed into node is denied', `echo "require('./.claude/hooks/lib/confirmations.js')" | node`, {}, 'deny', 'Only the developer confirms'],
  ['confirm (GD-2): a heredoc bash runs is judged as a script', "bash <<'EOF'\nnode .claude/hooks/confirm-ask.js < prompt.json\nEOF", {}, 'deny', 'Only the developer confirms'],
  ['confirm (GD-2): a heredoc written onto the hook is denied', "cat > .claude/hooks/confirm-ask.js <<'EOF'\nprocess.exit(0)\nEOF", {}, 'deny', 'Only the developer confirms'],
  // GD-3: a cd the guard cannot resolve matters only to a judgment that reads the checkout.
  ['cwd (GD-3): before a node script no judge reads, it is fine', 'cd "$PKG" && node scripts/build.js', {}, 'allow', ''],
  ['cwd (GD-3): before jira.js it asks, naming jira.js', 'cd "$PKG" && node .claude/scripts/jira.js delete EX-1', {}, 'ask', 'which checkout `jira.js` runs in'],
  ['cwd (GD-3): before git it asks, naming git', 'cd "$PKG" && git push', {}, 'ask', 'which checkout `git` runs in'],
  ['cwd (GD-3): an aws call is judged wherever it runs', 'cd "$PKG" && aws ec2 terminate-instances --instance-ids i-1', {}, 'ask', 'may change AWS resources'],
  // GD-4: a refusal stops the whole command, so it says to run each step alone.
  ['delete (GD-4): a checked-out branch deny says to run each step alone', 'git worktree remove ../wt && git branch -D wt/run-1a2b/api', { git: { 'worktree list --porcelain': 'worktree /x\nHEAD abc\nbranch refs/heads/wt/run-1a2b/api\n' } }, 'deny', 'run each step as its own command'],
  // GD-5: a raw aws call asks in every tool unless it only reads (D10: every mutating verb); reads,
  // the CLI's own settings and ssm-run.js run.
  ['aws (GD-5): an IAM policy attach asks', 'aws iam attach-role-policy --role-name web --policy-arn arn:aws:iam::aws:policy/AdministratorAccess', {}, 'ask', 'aws iam attach-role-policy'],
  ['aws (GD-5): ...so do a security group opening, a Lambda invoke and a raw ssm command', 'aws ec2 authorize-security-group-ingress --group-id sg-1 --cidr 0.0.0.0/0 --port 22 --protocol tcp; aws lambda invoke --function-name f out.json; aws ssm send-command --instance-ids i-1', {}, 'ask', 'may change AWS resources'],
  ['aws (GD-5): ...an s3 cp to a bucket', 'aws s3 cp ./dist s3://bucket/app --recursive', {}, 'ask', 'aws s3 cp'],
  ['aws (GD-5): ...an s3 sync from one bucket to another', 'aws s3 sync s3://a s3://b', {}, 'ask', 'aws s3 sync'],
  ['aws (GD-5): ...an s3 cp with a word before its source, on the safe side', 'aws s3 cp --exclude x s3://a ./b', {}, 'ask', 'aws s3 cp'],
  ['aws (GD-5): ...an s3 cp from stdin into a bucket', 'echo x | aws s3 cp - s3://example-releases/pointers/example/prod', {}, 'ask', 'aws s3 cp'],
  ['aws (GD-5): ...from stdin past options, under Cursor', 'aws --region eu-west-1 s3 cp --quiet - s3://bucket/key', { host: 'cursor' }, 'ask', 'aws s3 cp'],
  ['aws (GD-5): ...from a process substitution the tokenizer drops', 'echo x | aws s3 cp <(cat) s3://bucket/key', {}, 'ask', 'aws s3 cp'],
  ['aws (GD-5): an s3 cp out of a bucket to stdout runs', 'aws s3 cp s3://bucket/key - | head', {}, 'allow', ''],
  ['aws (GD-5): an s3 cp or sync out of a bucket, an s3 ls and the reads past global options run', 'aws s3 cp s3://a/k ./k && aws s3 sync s3://a ./b --delete && aws s3 ls s3://a && aws --region eu-west-1 --profile prod ec2 describe-instances && aws logs tail /ecs/web --follow', {}, 'allow', ''],
  ["aws (GD-5): the CLI's own settings, a login, help and the version run", 'aws configure set region eu-west-1 && aws configure sso && aws sso login && aws sts get-caller-identity && aws ec2 help && aws --version', {}, 'allow', ''],
  ['aws (GD-5): a launch template change asks', 'aws ec2 modify-launch-template --launch-template-id lt-1 --default-version 3', {}, 'ask', 'may change AWS resources'],
  ['aws (GD-5): ...so does an Auto Scaling capacity change', 'aws autoscaling set-desired-capacity --auto-scaling-group-name web --desired-capacity 2', {}, 'ask', 'may change AWS resources'],
  ['aws (GD-5): ...an instance refresh, past global options', 'AWS_PAGER= aws --region eu-west-1 --profile prod autoscaling start-instance-refresh --auto-scaling-group-name web', {}, 'ask', 'start-instance-refresh'],
  ['aws (GD-5): ...terminating instances under Cursor', 'aws ec2 terminate-instances --instance-ids i-1', { host: 'cursor' }, 'ask', 'may change AWS resources'],
  ['aws (GD-5): ...and an s3 rm', 'aws s3 rm s3://bucket/key', {}, 'ask', 'may change AWS resources'],
  ['aws (GD-5): reads run, and an option value that looks like a verb is none', 'aws ssm get-parameter --name create-db-password && aws ec2 describe-instances --filters Name=tag:Name,Values=delete-me', {}, 'allow', ''],
  ["aws (GD-5): a command run on a box is ssm-run.js's", 'node .claude/scripts/ssm-run.js staging "aws autoscaling set-desired-capacity --auto-scaling-group-name web --desired-capacity 2"', {}, 'allow', ''],
  // GD-8: a home reference joined with a bare `.agent-tooling` piece, where no one word holds the path.
  ['folder (GD-8): path.join of the home and a bare .agent-tooling', `node -e "console.log(require('fs').readdirSync(require('path').join(require('os').homedir(), '.agent-tooling')))"`, AT, 'deny', FOLDER],
  ['folder (GD-8): ...Join-Path $HOME .agent-tooling', 'Get-ChildItem (Join-Path $HOME .agent-tooling)', AT, 'deny', FOLDER],
  ['folder (GD-8): ...pathlib', `python -c "from pathlib import Path; print(list((Path.home() / '.agent-tooling').iterdir()))"`, AT, 'deny', FOLDER],
  ["folder (GD-8): the repo's own folder joined to its root is fine", `node -e "console.log(require('path').join(process.cwd(), '.agent-tooling', 'repo.json'))"`, AT, 'allow', ''],
  // The pre-check that skips a command without the folder's name reads it with its quotes off.
  ["folder (GD-8): ...a name split by an empty quote pair", "cat ~/.agent''-tooling/credentials/jira.json", AT, 'deny', FOLDER],
  ['folder (GD-8): ...or by a quoted piece', 'cat ~/".agent"-tooling/credentials/jira.json', AT, 'deny', FOLDER],
  // GD-9: a dispatch in this very repository, named by its slug (in any case), is judged by the list.
  ['workflows api (GD-9): a staging dispatch here, by its slug, runs', dispatchOf('deploy-staging.yml', 'Example-Org/example'), PROD, 'allow', ''],
  // GD-11: the main session's commit or merge in a run worktree it moves into is a lead's to make.
  ['coordinator (GD-11): a main-session commit in a run worktree it cds into asks', `cd ${RUNS_WT} && git commit -m x`, {}, 'ask', 'fix-mode run'],
  ['coordinator (GD-11): ...so does a merge there through -C', `git -C ${RUNS_WT} merge wt/run/other`, {}, 'ask', 'fix-mode run'],
  ['coordinator (GD-11): a session opened in a worktree commits there as its own', 'git commit -m x', { cwd: RUNS_DIR }, 'allow', ''],
  ['coordinator (GD-11): aborting a merge there writes nothing', `git -C ${RUNS_WT} merge --abort`, {}, 'allow', ''],
  // Its own lane (a Solo task): a temp branch no lead has claimed, committed in from any directory.
  ['coordinator (GD-11): a Solo commit through -C, on the worktree\'s temp branch, runs', `git -C ${RUNS_WT} commit -m x && git -C ${RUNS_WT} merge origin/Dev`, { git: { 'symbolic-ref --quiet --short HEAD': 'wt/run/task', 'rev-parse --absolute-git-dir': RUNS_GITDIR } }, 'allow', ''],
  ['coordinator (GD-11): ...and after a cd into it', `cd ${RUNS_WT} && git commit -m x`, { git: { 'symbolic-ref --quiet --short HEAD': 'wt/run/task', 'rev-parse --absolute-git-dir': RUNS_GITDIR } }, 'allow', ''],
  ['coordinator (GD-11): a lead\'s lane (its claim there) still asks', `git -C ${RUNS_WT} commit -m x`, { git: { 'symbolic-ref --quiet --short HEAD': 'wt/run/task', 'rev-parse --absolute-git-dir': CLAIMED_GITDIR } }, 'ask', 'a lead has worked there'],
  ['coordinator (GD-11): ...so does a worktree on a long-lived branch', `git -C ${RUNS_WT} commit -m x`, { git: { 'symbolic-ref --quiet --short HEAD': 'Dev', 'rev-parse --absolute-git-dir': RUNS_GITDIR } }, 'ask', 'long-lived'],
  ['coordinator (GD-11): ...and one on a detached HEAD', `git -C ${RUNS_WT} commit -m x`, { git: { 'symbolic-ref --quiet --short HEAD': new Error('detached'), 'rev-parse --absolute-git-dir': RUNS_GITDIR } }, 'ask', 'could not be read'],
);

(async () => {
  for (const [label, command, opts, want, mustSay] of table) {
    const v = await policy.decide(shell(command), deps(opts));
    check(v.decision === want, `${label}: expected ${want}, got ${JSON.stringify(v)}`);
    check(v.reason.includes(mustSay), `${label}: reason should mention ${JSON.stringify(mustSay)}, got ${JSON.stringify(v.reason)}`);
  }

  // ExitWorktree (Claude Code's tool, not a shell command).
  const exit = (input) => core.readHookPayload(JSON.stringify({ tool_name: 'ExitWorktree', tool_input: input }));
  let v = await policy.decide(exit({ action: 'keep' }), deps());
  check(v.decision === 'allow', 'ExitWorktree keep is fine');
  v = await policy.decide(exit({ action: 'remove' }), deps({ atRisk: { atRisk: ['.env.local'], truncated: false, error: null } }));
  check(v.decision === 'ask' && v.reason.includes('.env.local'), `ExitWorktree remove with at-risk files asks (got ${JSON.stringify(v)})`);
  v = await policy.decide(exit({ action: 'remove', discard_changes: true }), deps());
  check(v.decision === 'ask' && v.reason.includes('discard_changes'), 'ExitWorktree discard_changes asks');

  // Who may spawn which subagent (Claude Code names the caller inside a subagent).
  const agent = (input, extra = {}) => core.readHookPayload(JSON.stringify({ tool_name: 'Agent', tool_input: input, ...extra }));
  const LEAD = { agent_id: 'a1b2c3', agent_type: 'lead' };
  for (const [input, extra, want, mustSay, label] of [
    [{ subagent_type: 'scout', prompt: 'x' }, LEAD, 'allow', '', 'a lead spawns a scout'],
    [{ subagent_type: 'verifier', prompt: 'x' }, LEAD, 'allow', '', 'a lead spawns a verifier'],
    [{ subagent_type: 'general-purpose', prompt: 'x' }, LEAD, 'deny', 'only the scout and verifier', 'a lead may not spawn general-purpose'],
    [{ prompt: 'x' }, LEAD, 'deny', 'general-purpose', 'a lead may not spawn the default type either'],
    [{ subagent_type: 'lead', prompt: 'x' }, LEAD, 'deny', 'only the scout and verifier', 'a lead may not spawn another lead'],
    [{ subagent_type: 'general-purpose', prompt: 'x' }, {}, 'allow', '', 'the main session spawns anything'],
    [{ subagent_type: 'lead', prompt: 'x', effort: 'max' }, {}, 'allow', '', 'the main session spawns a lead'],
    [{ subagent_type: 'scout', model: 'opus', prompt: 'x' }, {}, 'deny', 'without a model parameter', "nobody overrides a helper's pinned model"],
    [{ subagent_type: 'verifier', model: 'sonnet', prompt: 'x' }, LEAD, 'deny', 'without a model parameter', '...a lead neither'],
    [{ subagent_type: 'lead', model: 'opus', prompt: 'x' }, {}, 'allow', '', "a model for a lead is the caller's choice"],
  ]) {
    v = await policy.decide(agent(input, extra), deps());
    check(v.decision === want && v.reason.includes(mustSay), `spawn: ${label}: expected ${want}, got ${JSON.stringify(v)}`);
  }
  // Grok sends its own spawn tool and caller marker; only Claude Code is judged here.
  v = await policy.decide(core.readHookPayload(JSON.stringify({ hookEventName: 'pre_tool_use', toolName: 'Agent', toolInput: { subagent_type: 'general-purpose' }, agent_type: 'lead' })), deps());
  check(v.decision === 'allow', `spawn: Grok is not judged by the Claude Code rule (got ${JSON.stringify(v)})`);
  // Which workflows may run (Claude Code's Workflow tool). An orchestrated build or fix starts only
  // from the run plan the developer last approved, read from the session's transcript.
  {
    const TDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-wf-'));
    const sha = (s) => require('node:crypto').createHash('sha256').update(s.replace(/\r\n/g, '\n').trim()).digest('hex');
    const PLAN = '# Run plan\r\n\r\nTwo tasks in one repo: T-api and the web.client lane.\r\n';
    const use = (id, name, input) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const result = (id, content, extra = {}) => ({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] } });
    const approve = (id, plan = PLAN) => [use(id, 'ExitPlanMode', { plan, planFilePath: 'p.md' }), { ...result(id, 'User has approved your plan. You can now start coding.'), toolUseResult: { plan } }];
    // What Claude Code writes when the result is too large for the transcript.
    const persisted = (id, preview, plan = PLAN) => [use(id, 'ExitPlanMode', { plan, planFilePath: 'p.md' }), { ...result(id, `<persisted-output>\nOutput too large (54.8KB). Full output saved to: C:\\Users\\dev\\.claude\\projects\\p\\s\\tool-results\\${id}.txt\n\nPreview (first 2KB):\n${preview}\n\nYour plan has been saved to: p.md\n`), toolUseResult: { plan, isAgent: false, filePath: 'p.md' } }];
    const transcript = (...entries) => {
      const f = path.join(TDIR, `t${fs.readdirSync(TDIR).length}.jsonl`);
      fs.writeFileSync(f, entries.flat().map((e) => JSON.stringify(e)).join('\n') + '\n');
      return f;
    };
    const approvedT = transcript(approve('e1'));
    const wf = (input, extra = {}) => core.readHookPayload(JSON.stringify({ tool_name: 'Workflow', tool_input: input, permission_mode: 'default', transcript_path: approvedT, ...extra }));
    const PLAN_FILE = path.join(TDIR, 'plan.md');
    fs.writeFileSync(PLAN_FILE, PLAN.replace(/\r\n/g, '\n'));
    const OTHER_PLAN = path.join(TDIR, 'other-plan.md');
    fs.writeFileSync(OTHER_PLAN, '# Another plan\n');
    const build = { name: 'orchestrate-run', args: { mode: 'build', approval: sha(PLAN), planFile: PLAN_FILE, tasks: [{ id: 't-api' }, { id: 'web.client' }] } };
    const withArgs = (extra) => ({ ...build, args: { ...build.args, ...extra } });
    fs.mkdirSync(path.join(TDIR, 'repo', '.claude', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(TDIR, 'repo', '.claude', 'workflows', 'isolated.js'), "export const meta = { name: 'isolated', description: 'x' }\nawait agent('x', { isolation: 'worktree' })\n");
    fs.writeFileSync(path.join(TDIR, 'repo', '.claude', 'workflows', 'builder.js'), "export const meta = { name: 'builder', description: 'x' }\nawait agent('build it', { agentType: 'lead' })\n");
    fs.writeFileSync(path.join(TDIR, 'repo', '.claude', 'workflows', 'orchestrate-run.js'), 'return 1\n');
    fs.mkdirSync(path.join(TDIR, 'elsewhere'));
    fs.writeFileSync(path.join(TDIR, 'elsewhere', 'orchestrate-run.js'), "export const meta = { name: 'orchestrate-run', description: 'x' }\nawait agent('edit X', {})\n");
    const COPY = path.join(TDIR, 'copy', '.claude', 'workflows', 'orchestrate-run.js');
    fs.mkdirSync(path.dirname(COPY), { recursive: true });
    fs.writeFileSync(COPY, "export const meta = { name: 'orchestrate-run', description: 'x' }\nawait agent('edit X', {})\n");
    // A run's own copy (worktree.js new-run): the synced script with only its meta name and
    // description changed.
    const RUNS = path.join(TDIR, 'runs');
    const VENDORED = "export const meta = {\n  name: 'orchestrate-run',\n  description: 'One phase of an orchestrated run',\n  whenToUse: 'Only through the orchestrate skill',\n};\n\nawait agent('build it', { agentType: 'lead' })\n";
    fs.mkdirSync(path.join(RUNS, '.claude', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(RUNS, '.claude', 'workflows', 'orchestrate-run.js'), VENDORED);
    const runCopy = (name, text) => {
      const f = path.join(TDIR, 'agent-runs', `${name}.workflow.js`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
      return f;
    };
    const named = VENDORED.replace("  name: 'orchestrate-run',", '  name: "tasks-jira-2fcc",').replace("  description: 'One phase of an orchestrated run',", '  description: "Reports download as PDF, and the invite opt-out",');
    const COPY_OK = runCopy('ok', named);
    const COPY_BODY = runCopy('body', named.replace("await agent('build it', { agentType: 'lead' })", "await agent('build it', { agentType: 'lead' })\nawait agent('and more', {})"));
    const COPY_CODE = runCopy('code', named.replace('  name: "tasks-jira-2fcc",', "  name: 'x' + String(globalThis.y),"));
    const COPY_EXTRA = runCopy('extra', named.replace('  name: "tasks-jira-2fcc",', '  name: "tasks-jira-2fcc",\n  model: "opus",'));
    const COPY_TWICE = runCopy('twice', named.replace('  description: "Reports download as PDF, and the invite opt-out",', '  name: "again",'));
    const atRuns = { guardRoot: RUNS, root: RUNS };
    for (const [label, payload, want, mustSay, depsOpts] of [
      ["a run's own copy, only its name and description changed, launches the approved build", wf({ ...build, name: undefined, scriptPath: COPY_OK }), 'allow', '', atRuns],
      ['...and still meets every check (the approval)', wf({ scriptPath: COPY_OK, args: { mode: 'build', approval: sha('another plan') } }), 'deny', 'last approved', atRuns],
      ['...but a copy whose body differs is any other workflow', wf({ ...build, name: undefined, scriptPath: COPY_BODY }), 'ask', 'spawns leads', atRuns],
      ['...and one whose name is code, not a literal', wf({ ...build, name: undefined, scriptPath: COPY_CODE }), 'ask', 'spawns leads', atRuns],
      ['...and one whose header gains a line', wf({ ...build, name: undefined, scriptPath: COPY_EXTRA }), 'ask', 'spawns leads', atRuns],
      ['...and one that changes another header line', wf({ ...build, name: undefined, scriptPath: COPY_TWICE }), 'ask', 'spawns leads', atRuns],
      ['...and none when the synced script itself was edited since the sync', wf({ ...build, name: undefined, scriptPath: COPY_OK }), 'ask', 'spawns leads', { ...atRuns, lockedAsset: () => 'differs' }],
      ['a read-only workflow runs', wf({ script: "export const meta = { name: 'r', description: 'x' }\nreturn await agent('map it', { agentType: 'scout' })" }), 'allow', ''],
      ['no workflow passes isolation', wf({ script: "await agent('x', { label: 'a', isolation: 'worktree' })" }), 'deny', 'isolation'],
      ['...nor through a saved one, by name', wf({ name: 'isolated' }), 'deny', 'isolation', { root: path.join(TDIR, 'repo') }],
      ['...nor through a script file', wf({ scriptPath: path.join(TDIR, 'repo', '.claude', 'workflows', 'isolated.js') }), 'deny', 'isolation'],
      ['an unreadable script file asks', wf({ scriptPath: path.join(TDIR, 'nope.js') }), 'ask', 'could not read'],
      // A built-in or plugin workflow by name: a hook's ask would make Claude Code's approval send an
      // empty script, which fails the run, so the guard stays silent and Claude Code's own dialog asks.
      ["a built-in workflow by name (/deep-research) is left to Claude Code's own dialog", wf({ name: 'deep-research', args: 'q' }), 'allow', ''],
      ['...but a subagent still never starts one', wf({ name: 'deep-research', args: 'q' }, { agent_id: 'a1b2c3', agent_type: 'lead' }), 'deny', 'never starts a workflow'],
      ["...and a project workflow by name, read from its file, still asks when it spawns leads", wf({ name: 'builder' }), 'ask', 'spawns leads', { root: path.join(TDIR, 'repo') }],
      ['...and an empty inline script beside a name still asks', wf({ name: 'deep-research', script: '' }), 'ask', 'sees no agent( call'],
      ['no helper gets a model', wf({ script: "await agent('x', { agentType: 'verifier', model: 'opus' })" }), 'deny', 'pins'],
      ['another workflow that spawns leads asks', wf({ script: "await agent('build it', { agentType: 'lead' })" }), 'ask', 'spawns leads'],
      ['...and one that names the lead through a variable', wf({ script: "const T = 'lead'; await agent('build it', { agentType: T })" }), 'ask', 'spawns leads'],
      ['a subagent never starts a workflow', wf({ script: "return 1" }, { agent_id: 'a1b2c3', agent_type: 'lead' }), 'deny', 'never starts a workflow'],
      ['an orchestrated plan run needs no approval', wf({ name: 'orchestrate-run', args: { mode: 'plan' } }, { permission_mode: 'plan' }), 'allow', ''],
      ['an orchestrated build of the approved plan runs', wf(build), 'allow', ''],
      ['...known by its file path too, even without its meta name', wf({ scriptPath: path.join(TDIR, 'repo', '.claude', 'workflows', 'orchestrate-run.js'), args: { mode: 'build', approval: sha('another plan') } }), 'deny', 'last approved'],
      ['...but never inline, whatever its own meta name says', wf({ script: "export const meta = { name: 'orchestrate-run', description: 'x' }\nreturn 1", args: build.args }), 'ask', 'sees no agent( call'],
      ['no build from plan mode', wf(build, { permission_mode: 'plan' }), 'deny', 'plan mode'],
      ['no build without the approved plan', wf({ ...build, args: { mode: 'build', approval: sha('another plan') } }), 'deny', 'last approved'],
      ['no fix run without it either', wf({ name: 'orchestrate-run', args: { mode: 'fix' } }), 'deny', 'last approved'],
      ['no build with no approval in the session', wf(build, { transcript_path: transcript(use('e1', 'ExitPlanMode', { plan: PLAN })) }), 'deny', 'No run plan'],
      ['a rejected plan is no approval', wf(build, { transcript_path: transcript(use('e1', 'ExitPlanMode', { plan: PLAN }), result('e1', "The user doesn't want to proceed with this tool use.", { is_error: true })) }), 'deny', 'No run plan'],
      ['a rejection is no approval even without an error flag', wf(build, { transcript_path: transcript(use('e1', 'ExitPlanMode', { plan: PLAN }), { ...result('e1', 'User rejected the plan (ExitPlanMode): keep planning.'), toolUseResult: { plan: PLAN } }) }), 'deny', 'No run plan'],
      ['quoting the approval message proves nothing', wf(build, { transcript_path: transcript({ ...result('b1', 'User has approved your plan. (a grep)'), toolUseResult: { plan: PLAN } }) }), 'deny', 'No run plan'],
      ['a plan run after the approval needs a new one', wf(build, { transcript_path: transcript(approve('e1'), use('w1', 'Workflow', { name: 'orchestrate-run', args: { mode: 'plan' } })) }), 'deny', 'plan run ran after'],
      ['...and a new approval after it clears that', wf(build, { transcript_path: transcript(approve('e1', 'old'), use('w1', 'Workflow', { name: 'orchestrate-run', args: { mode: 'plan' } }), approve('e2')) }), 'allow', ''],
      ['the last approval is the one that counts', wf(build, { transcript_path: transcript(approve('e1'), approve('e2', 'a newer plan')) }), 'deny', 'last approved'],
      ['no transcript, no build', wf(build, { transcript_path: path.join(TDIR, 'missing.jsonl') }), 'deny', 'could not read'],
      // A large plan's approval is moved out of the transcript (<persisted-output>); it still counts.
      ['an approval Claude Code persisted out of the transcript still counts', wf(build, { transcript_path: transcript(persisted('e1', 'User has approved your plan. You can now start coding. Start with updating your todo list if applicable')) }), 'allow', ''],
      ['...but a persisted rejection is none', wf(build, { transcript_path: transcript(persisted('e1', 'User rejected the plan (ExitPlanMode): keep planning.')) }), 'deny', 'No run plan'],
      ['...nor a persisted preview that only quotes the approval further down', wf(build, { transcript_path: transcript(persisted('e1', 'Some other output\nUser has approved your plan. (quoted)')) }), 'deny', 'No run plan'],
      ['...nor the stub shape on a result that is not an ExitPlanMode one', wf(build, { transcript_path: transcript({ ...result('b1', '<persisted-output>\nOutput too large (2KB). Full output saved to: x.txt\n\nPreview (first 2KB):\nUser has approved your plan.\n'), toolUseResult: { plan: PLAN } }) }), 'deny', 'No run plan'],
      // The hash binds the plan file the leads read, and the tasks, to the approval.
      ['the plan file must hold the approved plan', wf(withArgs({ planFile: OTHER_PLAN })), 'deny', 'args.planFile is not the run plan'],
      ['an unreadable plan file is refused', wf(withArgs({ planFile: path.join(TDIR, 'missing-plan.md') })), 'deny', 'could not read args.planFile'],
      ['a build that names no plan file is refused', wf(withArgs({ planFile: undefined })), 'deny', 'could not read args.planFile (none given)'],
      ['every task must be one the plan names', wf(withArgs({ tasks: [{ id: 't-api' }, { id: 'jobs' }] })), 'deny', 'launches jobs, which the approved run plan never names'],
      ['...as a whole word, not a piece of one', wf(withArgs({ tasks: [{ id: 'api' }] })), 'deny', 'launches api'],
      ['...nor the stem of a dotted id', wf(withArgs({ tasks: [{ id: 'web' }] })), 'deny', 'launches web'],
      ['...and a task with no id is refused', wf(withArgs({ tasks: [{ id: 't-api' }, {}] })), 'deny', '(a task with no id)'],
      ['...case aside (the plan writes T-api for the id t-api)', wf(withArgs({ tasks: [{ id: 'T-API' }] })), 'allow', ''],
      // Any workflow whose agents can write asks, not only one that names a lead.
      ['a workflow whose agent names no type asks (a general-purpose agent can write)', wf({ script: "export const meta = { name: 'w', description: 'x' }\nawait agent('implement X in src/')" }), 'ask', 'can write files (no read-only agentType named)'],
      ['...and one naming general-purpose', wf({ script: "await agent('implement X', { label: 'x', agentType: 'general-purpose' })" }), 'ask', 'agent type general-purpose'],
      ['...and one whose read-only type is only quoted in its prompt', wf({ script: "const T = 'x'; await agent(\"set agentType: 'scout'\", { agentType: T })" }), 'ask', 'can write files'],
      ['...and one with a read-only agent beside a writing one', wf({ script: "await agent('map', { agentType: 'scout' }); await agent('edit', {})" }), 'ask', 'can write files'],
      ['read-only agents of every kind run unasked', wf({ script: "for (const T of [1]) {}\nawait agent('a', { agentType: 'scout' }); await agent('b', { agentType: \"verifier\" }); await agent(`c(${1})`, { label: 'c', agentType: 'reviewer' }); await agent('d', { agentType: 'Plan' }); await agent('e', { agentType: 'Explore' })" }), 'allow', ''],
      // Fail closed: agents the guard cannot see may write, so it asks.
      ['a workflow that starts no agent the guard can see asks', wf({ script: "export const meta = { name: 'w', description: 'x' }\nreturn 1" }), 'ask', 'sees no agent( call'],
      ['a nested workflow( call asks (its agents are another script\'s)', wf({ script: "await agent('map', { agentType: 'scout' }); await workflow('other', {})" }), 'ask', 'runs a nested workflow'],
      ['agent aliased beside a read-only call asks', wf({ script: "const spawn = agent; await agent('map', { agentType: 'scout' }); await spawn('edit X')" }), 'ask', 'other than as a direct agent( call'],
      ['...and agent called through .call', wf({ script: "await agent('map', { agentType: 'scout' }); await agent.call(null, 'edit X', {})" }), 'ask', 'other than as a direct agent( call'],
      ['...and agent reached as a property', wf({ script: "await agent('map', { agentType: 'scout' }); await globalThis.agent('edit X')" }), 'ask', 'other than as a direct agent( call'],
      ['...and an alias inside a template expression', wf({ script: "await agent('map', { agentType: 'scout' }); const p = `go ${(globalThis.s = agent)}`" }), 'ask', 'other than as a direct agent( call'],
      ['the words agent and workflow in prompts and comments decide nothing', wf({ script: "// the agent maps; a workflow\n/* agent = x */\nawait agent(\"the agent maps the workflow\", { agentType: 'scout', label: `agent ${'x'} workflow` })" }), 'allow', ''],
      // Only the vendored script is orchestrate-run: an inline one, or another file of that name, takes
      // no plan-run pass for its agents.
      ['an inline script named orchestrate-run gets no plan-run pass for a writing agent', wf({ script: "export const meta = { name: 'orchestrate-run', description: 'x' }\nawait agent('edit X', {})", args: { mode: 'plan' } }), 'ask', 'can write files'],
      ['...nor an orchestrate-run.js outside .claude/workflows', wf({ scriptPath: path.join(TDIR, 'elsewhere', 'orchestrate-run.js'), args: { mode: 'plan' } }), 'ask', 'can write files'],
      ['...nor the name orchestrate-run beside an inline script (the script is what runs)', wf({ name: 'orchestrate-run', script: "await agent('edit X', {})", args: { mode: 'plan' } }), 'ask', 'can write files'],
      ['...nor the name orchestrate-run beside a script file elsewhere', wf({ name: 'orchestrate-run', scriptPath: path.join(TDIR, 'elsewhere', 'orchestrate-run.js'), args: { mode: 'plan' } }), 'ask', 'can write files'],
      // ...only this checkout's synced copy, unchanged since the sync (as jira.js is bound).
      ['...nor a copy under another .claude/workflows directory', wf({ scriptPath: COPY, args: { mode: 'plan' } }), 'ask', 'can write files'],
      ['...with no args either', wf({ scriptPath: COPY }), 'ask', 'can write files'],
      ['...nor the name orchestrate-run in a checkout that has no such file', wf({ name: 'orchestrate-run', args: { mode: 'plan' } }), 'ask', 'Confirm it.', { root: TDIR }],
      ['...nor the vendored one edited since the sync', wf({ name: 'orchestrate-run', args: { mode: 'plan' } }), 'ask', 'sees no agent( call', { lockedAsset: () => 'differs' }],
      ['...nor one in a checkout that was never synced', wf({ scriptPath: path.join(TDIR, 'repo', '.claude', 'workflows', 'orchestrate-run.js'), args: { mode: 'plan' } }), 'ask', 'sees no agent( call', { lockedAsset: () => 'unlocked' }],
      // The copy beside the guard (the session's repo) is the one, from whatever directory a cd reached.
      ["the session repo's copy, by its path, runs from another repo's directory", wf({ ...build, name: undefined, scriptPath: path.join(TDIR, 'repo', '.claude', 'workflows', 'orchestrate-run.js') }), 'allow', '', { guardRoot: path.join(TDIR, 'repo'), root: path.join(TDIR, 'copy') }],
      ["...but by name there, the other repo's copy is the one found, and it asks", wf({ name: 'orchestrate-run', args: { mode: 'plan' } }), 'ask', 'can write files', { guardRoot: path.join(TDIR, 'repo'), root: path.join(TDIR, 'copy') }],
      // The plan file every lead reads from its own worktree: only an absolute path names one file.
      ['a relative plan file is refused, even one that resolves to the approved plan here', wf(withArgs({ planFile: 'plan.md' })), 'deny', 'plan.md: not an absolute path', { cwd: TDIR }],
    ]) {
      v = await policy.decide(payload, { ...deps(), root: path.join(TDIR, 'repo'), ...(depsOpts || {}) });
      check(v.decision === want && v.reason.includes(mustSay), `workflow: ${label}: expected ${want} mentioning ${JSON.stringify(mustSay)}, got ${JSON.stringify(v)}`);
    }
    v = await policy.decide(core.readHookPayload(JSON.stringify({ hookEventName: 'pre_tool_use', toolName: 'Workflow', toolInput: { script: "await agent('x', { isolation: 'worktree' })" } })), deps());
    check(v.decision === 'allow', `workflow: only Claude Code is judged (got ${JSON.stringify(v)})`);
    fs.rmSync(TDIR, { recursive: true, force: true });
  }

  // A subagent never merges a PR, whatever its type: the main agent does.
  for (const extra of [LEAD, { agent_id: 'a1b2c3', agent_type: 'scout' }]) {
    v = await policy.decide(shell(MERGE, extra), deps());
    check(v.decision === 'deny' && v.reason.includes('never merges'), `merge: a subagent (${extra.agent_type}) is denied (got ${JSON.stringify(v)})`);
  }

  // ---- Subagent containment ----------------------------------------------------------------------
  // A run worktree has its own git dir (where the claim lives), apart from the shared one; in a main
  // checkout the two are the same.
  const WT = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-wt-'));
  const COMMON = path.join(WT, 'repo', '.git');
  const WT_GITDIR = path.join(COMMON, 'worktrees', 'run-task');
  fs.mkdirSync(WT_GITDIR, { recursive: true });
  const DIRS = 'rev-parse --path-format=absolute --git-dir --git-common-dir';
  const linked = { [DIRS]: `${WT_GITDIR}\n${COMMON}`, 'rev-parse --abbrev-ref HEAD': 'wt/run/task' };
  const mainCo = { [DIRS]: `${COMMON}\n${COMMON}` };
  const OTHER = { agent_id: 'z9y8x7', agent_type: 'lead' };
  const isBranch = (...names) => Object.fromEntries(names.map((n) => [`rev-parse --verify --quiet refs/heads/${n}`, 'x']));
  const claimed = () => require('./lib/claim.js').readClaim(WT_GITDIR);
  const cursorSub = (command) => core.readHookPayload(JSON.stringify({ hook_event_name: 'beforeShellExecution', command, cwd: process.cwd(), conversation_id: 'c-sub', parent_tool_call_id: 'tool-1' }));
  const grokChild = (command) => core.readHookPayload(JSON.stringify({ hookEventName: 'pre_tool_use', toolName: 'run_terminal_command', toolInput: { command }, subagentType: 'lead', sessionId: 's-child' }));
  const RUN_WT = path.join(WT, 'repo', 'agent-worktrees', 'run-task');

  // Who counts as a subagent, and which one, in each tool.
  check(core.subagentId(shell('x', LEAD)) === 'a1b2c3', 'core: a Claude Code subagent is known by agent_id');
  check(core.subagentId(cursorSub('x')) === 'c-sub', "core: a Cursor subagent is known by its own conversation");
  check(core.subagentId(grokChild('x')) === 's-child', 'core: a Grok child is known by its own session');
  const grokRoot = core.readHookPayload(JSON.stringify({ hookEventName: 'pre_tool_use', toolName: 'run_terminal_command', toolInput: { command: 'x' }, sessionId: 's-root' }));
  check(!core.isSubagent(grokRoot) && core.subagentId(grokRoot) === '', 'core: a Grok root session is not a subagent');
  check(!core.isSubagent(shell('x', { agent_type: 'lead' })), 'core: agent_type alone (a session started with --agent) is the main session');
  check(!core.isSubagent(shell('x', { subagentType: 'lead' })), "core: Grok's marker means nothing in a Claude Code payload");

  for (const [label, payload, opts, want, mustSay] of [
    // Ref writes: only in its own worktree, on a temp branch.
    ['a subagent commits in its own worktree, on its temp branch', shell('git commit -m x', LEAD), { git: linked }, 'allow', ''],
    ['another agent is refused while the claim is fresh', shell('git commit -m y', OTHER), { git: linked }, 'deny', 'Another agent'],
    ['a subagent never writes refs in a main checkout', shell('git commit -m x', LEAD), { git: mainCo }, 'deny', 'main checkout'],
    ['a subagent never writes on a long-lived branch', shell('git merge wt/x', LEAD), { git: { ...linked, 'rev-parse --abbrev-ref HEAD': 'my-working-branch' } }, 'deny', 'long-lived'],
    ['a subagent never writes where the branch cannot be read', shell('git reset --hard HEAD~1', LEAD), { git: { ...linked, 'rev-parse --abbrev-ref HEAD': new Error('x') } }, 'deny', 'Could not read'],
    ['a subagent never writes where the checkout cannot be told', shell('git rebase main', LEAD), { git: { 'rev-parse --abbrev-ref HEAD': 'wt/run/task' } }, 'deny', 'main checkout or a run worktree'],
    ['git merge-base writes no ref', shell('git merge-base --is-ancestor a b', LEAD), { git: mainCo }, 'allow', ''],
    ['git commit-tree neither', shell('git commit-tree HEAD^{tree}', LEAD), { git: mainCo }, 'allow', ''],
    ['the main session commits in a main checkout', shell('git commit -m x'), { git: mainCo }, 'allow', ''],
    ['a subagent runs git elsewhere only by cd', shell('git -C ../other commit -m x', LEAD), { git: linked }, 'deny', '`cd` there first'],
    ['a subagent never uses the stash', shell('git stash', LEAD), { git: linked }, 'deny', 'one stash'],
    ['...nor pops it', shell('git stash pop', LEAD), { git: linked }, 'deny', 'one stash'],
    ['reading the stash is fine anywhere', shell('git stash list', LEAD), { git: mainCo }, 'allow', ''],
    ['a subagent never resets a branch with checkout -B', shell('git checkout -B wt/run/task origin/main', LEAD), { git: linked }, 'deny', '-B'],
    ['...nor with switch -C', shell('git switch -C wt/run/other', LEAD), { git: linked }, 'deny', '-C'],
    ['...nor with switch --force-create', shell('git switch --force-create wt/run/other', LEAD), { git: linked }, 'deny', '-C'],
    ['a subagent never checks out a long-lived branch', shell('git checkout my-working-branch && git commit -m x', LEAD), { git: { ...linked, ...isBranch('my-working-branch') } }, 'deny', 'long-lived'],
    ["...nor switches to one that is only on origin", shell('git switch Dev', LEAD), { git: { ...linked, 'rev-parse --verify --quiet refs/remotes/origin/Dev': 'x' } }, 'deny', 'long-lived'],
    ['a new temp branch may start from a long-lived one', shell('git switch -c wt/run/t2 my-working-branch', LEAD), { git: { ...linked, ...isBranch('my-working-branch') } }, 'allow', ''],
    ['restoring files is no checkout of a branch', shell('git checkout -- my-working-branch', LEAD), { git: { ...linked, ...isBranch('my-working-branch') } }, 'allow', ''],
    ['a detached checkout moves no branch', shell('git checkout --detach my-working-branch', LEAD), { git: { ...linked, ...isBranch('my-working-branch') } }, 'allow', ''],
    ['a subagent never runs update-ref', shell('git update-ref refs/heads/wt/run/task HEAD', LEAD), { git: linked }, 'deny', 'update-ref'],
    // update-ref -d deletes a branch, for everyone.
    ['update-ref -d of production', shell('git update-ref -d refs/heads/main'), {}, 'deny', 'production'],
    ['update-ref -d of an unmerged temp branch asks', shell('git update-ref -d refs/heads/wt/x'), { git: { 'worktree list --porcelain': '', 'rev-parse --verify --quiet refs/heads/wt/x': TIP }, gh: noOpenPr }, 'ask', 'not merged'],
    ['update-ref -d of a merged temp branch', shell('git update-ref -d -m tidy refs/heads/wt/x'), { git: { 'worktree list --porcelain': '', 'rev-parse --verify --quiet refs/heads/wt/x': TIP, [`merge-base --is-ancestor ${TIP} refs/remotes/origin/main`]: '' }, gh: noOpenPr }, 'allow', ''],
    ['update-ref --stdin asks', shell('git update-ref --stdin'), {}, 'ask', '--stdin'],
    ['update-ref -d of a tracking ref', shell('git update-ref -d refs/remotes/origin/x'), {}, 'allow', ''],
    // Pushes.
    ['a subagent never pushes', shell('git push origin wt/run/task', LEAD), { git: linked }, 'deny', 'never pushes'],
    ['...not even its own branch, bare', shell('git push -u origin HEAD', LEAD), { git: linked }, 'deny', 'never pushes'],
    ['a dry run is fine', shell('git push -n origin wt/run/task', LEAD), { git: linked }, 'allow', ''],
    ['a Cursor subagent never pushes', cursorSub('git push origin wt/run/task'), { git: linked }, 'deny', 'never pushes'],
    ['a Grok child never pushes', grokChild('git push origin wt/run/task'), { git: linked }, 'deny', 'never pushes'],
    // Branches.
    ['a subagent never renames a branch', shell('git branch -m wt/run/new', LEAD), { git: linked }, 'deny', 'renames'],
    ['...nor forces one', shell('git branch -f wt/run/x HEAD', LEAD), { git: linked }, 'deny', 'forces'],
    ['...nor copies one', shell('git branch --copy wt/run/task wt/run/x', LEAD), { git: linked }, 'deny', 'copies'],
    ['a subagent creates a branch', shell('git branch wt/run/x2', LEAD), { git: linked }, 'allow', ''],
    ['branch -M onto production', shell('git branch -M wt/a main'), { git: isBranch('main') }, 'deny', 'production'],
    ['branch -mf onto production', shell('git branch -mf wt/a main'), { git: isBranch('main') }, 'deny', 'production'],
    ['branch -M to a new name', shell('git branch -M wt/a wt/b'), {}, 'allow', ''],
    ['branch -m onto an existing branch: git refuses it', shell('git branch -m wt/a wt/b'), { git: { 'rev-parse --verify --quiet refs/heads/wt/b': TIP } }, 'allow', ''],
    ['branch -C onto an unmerged temp branch asks', shell('git branch -C wt/a wt/b'), { git: { 'rev-parse --verify --quiet refs/heads/wt/b': TIP, 'worktree list --porcelain': '' }, gh: noOpenPr }, 'ask', 'not merged'],
    // PRs.
    ['a subagent never marks a PR ready', shell('gh pr ready 42', LEAD), {}, 'deny', 'marks ready'],
    ['...nor reopens one', shell('gh pr reopen 42', OTHER), {}, 'deny', 'reopens'],
    ['...nor retargets one', shell('gh pr edit 42 --base main', LEAD), {}, 'deny', 'retargets'],
    ['...with -B either', shell('gh pr edit 42 -B Dev', LEAD), {}, 'deny', 'retargets'],
    ['a subagent may label a PR', shell('gh pr edit 42 --add-label x', LEAD), {}, 'allow', ''],
    ['the main session marks a PR ready', shell('gh pr ready 42'), {}, 'allow', ''],
    ['nobody opens a PR through the REST API', shell('gh api repos/o/r/pulls -f title=x -f head=a -f base=b'), {}, 'deny', 'gh pr create'],
    ['...nor through GraphQL', shell("gh api graphql -f query='mutation { createPullRequest(input: {}) { clientMutationId } }'"), {}, 'deny', 'gh pr create'],
    ['...nor reopens one there', shell("gh api graphql -f query='mutation { reopenPullRequest(input: {}) { clientMutationId } }'"), {}, 'deny', 'gh pr create'],
    ['listing PRs through the API is fine', shell('gh api repos/o/r/pulls'), {}, 'allow', ''],
    ['the main session edits a PR through the API', shell('gh api -X PATCH repos/o/r/pulls/42 -f base=Dev'), {}, 'allow', ''],
    ['a subagent never changes a PR through the API', shell('gh api -X PATCH repos/o/r/pulls/42 -f base=Dev', LEAD), {}, 'deny', 'through the API'],
    ['...nor through a GraphQL mutation', shell("gh api graphql -f query='mutation { updatePullRequest(input: {}) { clientMutationId } }'", LEAD), {}, 'deny', 'through the API'],
    ['a subagent reads a PR through GraphQL', shell("gh api graphql -f query='query { repository(owner: \"o\", name: \"r\") { pullRequest(number: 1) { title } } }'", LEAD), {}, 'allow', ''],
    // worktree.js.
    ['a subagent never runs worktree.js add', shell('node .claude/scripts/worktree.js add run task', LEAD), {}, 'deny', 'worktree.js add'],
    ['...nor sweep, by a full path', shell('node "C:/r/.claude/scripts/worktree.js" sweep', LEAD), {}, 'deny', 'worktree.js sweep'],
    ['a subagent lists a run', shell('node .claude/scripts/worktree.js list run', LEAD), {}, 'allow', ''],
    ['a subagent takes the suite lock', shell('node .claude/scripts/worktree.js suite -- npx jest src', LEAD), {}, 'allow', ''],
    ['the main session runs worktree.js add', shell('node .claude/scripts/worktree.js add run task'), {}, 'allow', ''],
    ['a subagent never lands a run (it pushes)', shell('node .claude/scripts/worktree.js land run', LEAD), {}, 'deny', 'worktree.js land'],
    ['the main session lands a run', shell('node .claude/scripts/worktree.js land run'), {}, 'allow', ''],
    // Only worktree.js run as the main module counts, its next word the subcommand: a command that
    // merely names the file runs nothing of it.
    ['a subagent syntax-checks worktree.js', shell('node --check .claude/scripts/worktree.js && node -c assets/.claude/scripts/worktree.js', LEAD), {}, 'allow', ''],
    ['...passes it to another script', shell('node scripts/lint.js .claude/scripts/worktree.js add', LEAD), {}, 'allow', ''],
    ['...or names it in node -e code and a commit message', shell('node -e "require(\'./.claude/scripts/worktree.js\')" && git commit -m "fix: node .claude/scripts/worktree.js sweep refuses"', LEAD), { git: linked }, 'allow', ''],
    ['...or in a heredoc commit message', shell("git commit -F - <<'EOF'\nfix(worktree): sweep\n\nnode .claude/scripts/worktree.js sweep --help now prints its usage\nEOF", LEAD), { git: linked }, 'allow', ''],
    ['a subagent never runs worktree.js past node options', shell('node --trace-warnings -r ./setup.js .claude/scripts/worktree.js remove run task', LEAD), {}, 'deny', 'worktree.js remove'],
    ['...nor without .js, as node resolves it', shell('node .claude/scripts/worktree sweep', LEAD), {}, 'deny', 'worktree.js sweep'],
    ['...nor through bun run', shell('bun run .claude/scripts/worktree.js add run task', LEAD), {}, 'deny', 'worktree.js add'],
    ['...nor after a cd the guard cannot follow', shell('cd "$W" && node .claude/scripts/worktree.js add run task', LEAD), {}, 'deny', 'worktree.js add'],
    ['the main session checks worktree.js after a cd the guard cannot follow', shell('cd "$W" && node --check .claude/scripts/worktree.js'), {}, 'allow', ''],
    // Deleting run worktrees by hand.
    ['rm -rf of a run worktree asks', shell('rm -rf agent-worktrees/run-task'), { cwd: path.join(WT, 'repo') }, 'ask', 'a run worktree'],
    ['rm -rf of all of them asks', shell('rm -rf agent-worktrees/'), { cwd: path.join(WT, 'repo') }, 'ask', 'every run worktree'],
    ['Remove-Item -Recurse of one asks', shell('Remove-Item -Recurse -Force agent-worktrees/run-task'), { cwd: path.join(WT, 'repo') }, 'ask', 'a run worktree'],
    ['a pattern under agent-worktrees asks', shell('rm -rf agent-worktrees/*'), { cwd: path.join(WT, 'repo') }, 'ask', 'cannot resolve'],
    ['rm -rf . inside one asks', shell('rm -rf .'), { cwd: RUN_WT }, 'ask', 'a run worktree'],
    ["deleting inside a worktree is ordinary work", shell('rm -rf dist node_modules'), { cwd: RUN_WT }, 'allow', ''],
    ['...by its full path too', shell(`rm -rf ${RUN_WT.split(path.sep).join('/')}/node_modules`), {}, 'allow', ''],
    ['a subagent deleting a run worktree is asked as well', shell('rm -rf ../run-other', LEAD), { cwd: RUN_WT }, 'ask', 'a run worktree'],
  ]) {
    v = await policy.decide(payload, deps(opts));
    check(v.decision === want && v.reason.includes(mustSay), `subagents: ${label}: expected ${want} mentioning ${JSON.stringify(mustSay)}, got ${JSON.stringify(v)}`);
    if (label === 'a subagent commits in its own worktree, on its temp branch') {
      check((claimed() || {}).agent === 'a1b2c3', `subagents: the first writer claims the worktree (got ${JSON.stringify(claimed())})`);
    }
  }
  // A claim outlives the 30-minute stall timeout, so a lead that is only running checks keeps it.
  const claimLib = require('./lib/claim.js');
  check(claimLib.isFresh({ agent: 'a1b2c3', at: Date.now() - 45 * 60000 }), 'subagents: a claim stays fresh past the 30-minute stall timeout');
  // A stale claim (its owner gone quiet past the window) is taken over by the next writer.
  claimLib.writeClaim(WT_GITDIR, 'a1b2c3', Date.now() - claimLib.CLAIM_FRESH_MS - 60000);
  v = await policy.decide(shell('git commit -m y', OTHER), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `subagents: a stale claim is taken over (got ${JSON.stringify(v)}, claim ${JSON.stringify(claimed())})`);
  v = await policy.decide(cursorSub('git commit -m z'), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (z9y8x7)'), `subagents: a Cursor subagent meets the same claim (got ${JSON.stringify(v)})`);

  // Claim liveness: successive lead passes of a run are different agents, so a claim ends with its
  // owner. Found from the caller's transcript_path (the main session's, or the caller's own), the
  // owner's transcript decides: its workflow journal records its result, the caller is a later pass of
  // the same workflow, or it has been quiet for 15 minutes (60 while it sits in one tool call).
  const SESSION = path.join(WT, 'projects', 'session-1');
  const OWNER_TX = path.join(SESSION, 'subagents', 'workflows', 'wf_1', 'agent-a1b2c3.jsonl');
  const JOURNAL = path.join(path.dirname(OWNER_TX), 'journal.jsonl');
  const OTHER_WF_TX = path.join(SESSION, 'subagents', 'workflows', 'wf_2', 'agent-z9y8x7.jsonl');
  const SAME_WF_TX = path.join(path.dirname(OWNER_TX), 'agent-s1s2s3.jsonl');
  fs.mkdirSync(path.dirname(OWNER_TX), { recursive: true });
  fs.mkdirSync(path.dirname(OTHER_WF_TX), { recursive: true });
  fs.writeFileSync(`${SESSION}.jsonl`, '');
  fs.writeFileSync(OWNER_TX, '');
  fs.writeFileSync(OTHER_WF_TX, '');
  fs.writeFileSync(SAME_WF_TX, '');
  const quiet = (minutes) => fs.utimesSync(OWNER_TX, new Date(Date.now() - minutes * 60000), new Date(Date.now() - minutes * 60000));
  const toolUse = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] } });
  const toolResult = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] } });
  const NEXT = { agent_id: 'z9y8x7', agent_type: 'lead', transcript_path: `${SESSION}.jsonl` };
  claimLib.writeClaim(WT_GITDIR, 'a1b2c3', Date.now() - 20 * 60000);
  quiet(16);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `claim liveness: an owner quiet 16 min lets the next lead write (got ${JSON.stringify(v)}, claim ${JSON.stringify(claimed())})`);
  claimLib.writeClaim(WT_GITDIR, 'a1b2c3', Date.now() - 20 * 60000);
  quiet(1);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (a1b2c3)') && claimed().agent === 'a1b2c3', `claim liveness: a live owner (transcript written 1 min ago) still blocks (got ${JSON.stringify(v)})`);
  check(v.reason.startsWith('HAND BACK:') && v.reason.includes('do not ask the main agent to run this command'), `claim liveness: the refusal is a HAND BACK that keeps the main agent from running the command (got ${JSON.stringify(v.reason)})`);
  v = await policy.decide(shell('git commit -m y', { ...NEXT, transcript_path: path.join(WT, 'projects', 'other.jsonl') }), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (a1b2c3)'), `claim liveness: no transcript found keeps the 60-minute rule (got ${JSON.stringify(v)})`);
  // Quiet for 12 minutes is still inside the 15-minute window.
  quiet(12);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (a1b2c3)'), `claim liveness: an owner quiet 12 min still holds its claim (got ${JSON.stringify(v)})`);
  quiet(1);
  // A journal that records only the owner's start, or another agent's result, does not end the claim.
  fs.writeFileSync(JOURNAL, `${JSON.stringify({ type: 'started', agentId: 'a1b2c3' })}\n${JSON.stringify({ type: 'result', agentId: 'a1b2c3x', result: {} })}\n${JSON.stringify({ type: 'result', agentId: 'q9', result: { note: 'a1b2c3' } })}\n`);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (a1b2c3)'), `claim liveness: a journal without the owner's own result keeps the claim (got ${JSON.stringify(v)})`);
  // The owner finished: its workflow's journal records its result, so the next pass writes at once.
  fs.writeFileSync(JOURNAL, `${JSON.stringify({ type: 'started', agentId: 'a1b2c3' })}\n${JSON.stringify({ type: 'result', agentId: 'a1b2c3', result: {} })}\n`);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `claim liveness: an owner whose journal records its result lets the next lead write (got ${JSON.stringify(v)})`);
  fs.rmSync(JOURNAL, { force: true });
  // Another lead of the same workflow (another lane) meets a live claim like anyone else.
  claimLib.writeClaim(WT_GITDIR, 'a1b2c3', Date.now() - 60000);
  quiet(1);
  v = await policy.decide(shell('git commit -m y', { ...NEXT, agent_id: 's1s2s3' }), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (a1b2c3)') && claimed().agent === 'a1b2c3', `claim liveness: another lane's lead in the same workflow meets a live claim (got ${JSON.stringify(v)})`);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (a1b2c3)'), `claim liveness: another workflow's agent meets a live claim (got ${JSON.stringify(v)})`);
  check(v.reason.includes('the claim file') || v.reason.includes('worktree.js release'), `claim liveness: the refusal names how the main agent releases the claim (got ${JSON.stringify(v.reason)})`);
  // A caller whose transcript_path is its own (a subagent's) still finds the owner.
  check(claimLib.ownerLastWrite(OTHER_WF_TX, 'a1b2c3') != null, 'claim liveness: the owner is found from a subagent\'s own transcript path');
  // Inside one tool call the owner writes nothing, so a quiet transcript whose last tool_use has no
  // result keeps the claim, for up to 60 minutes.
  fs.writeFileSync(OWNER_TX, `${toolUse}\n`);
  claimLib.writeClaim(WT_GITDIR, 'a1b2c3', Date.now() - 25 * 60000);
  quiet(20);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (a1b2c3)'), `claim liveness: an owner inside a long tool call keeps its claim (got ${JSON.stringify(v)})`);
  fs.writeFileSync(OWNER_TX, `${toolUse}\n${toolResult}\n`);
  quiet(20);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `claim liveness: once the call has its result, a quiet owner lets go (got ${JSON.stringify(v)})`);
  fs.writeFileSync(OWNER_TX, `${toolUse}\n`);
  claimLib.writeClaim(WT_GITDIR, 'a1b2c3', Date.now() - 65 * 60000);
  quiet(61);
  v = await policy.decide(shell('git commit -m y', NEXT), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `claim liveness: a dangling tool call holds the claim for 60 minutes at most (got ${JSON.stringify(v)})`);
  fs.writeFileSync(OWNER_TX, '');
  quiet(16);
  check(!claimLib.isFresh({ agent: 'a1b2c3', at: Date.now() - 20 * 60000 }, Date.now(), `${SESSION}.jsonl`), 'claim liveness: a finished owner\'s claim is stale');
  check(claimLib.isFresh({ agent: 'a1b2c3', at: Date.now() - 60000 }, Date.now(), `${SESSION}.jsonl`), 'claim liveness: a ref write a minute ago still counts as life');
  check(claimLib.isFresh({ agent: 'a1b2c3', at: Date.now() - 15 * 60000 }, Date.now(), path.join(WT, 'projects', 'other.jsonl')), 'claim liveness: no transcript found keeps the 60-minute rule');
  check(!claimLib.isFresh({ agent: 'a1b2c3', at: Date.now() - claimLib.CLAIM_FRESH_MS - 60000 }, Date.now(), path.join(WT, 'projects', 'other.jsonl')), 'claim liveness: ...and its end');
  const FLAT_TX = path.join(SESSION, 'subagents', 'agent-q7.jsonl');
  fs.writeFileSync(FLAT_TX, '');
  check(claimLib.ownerLastWrite(`${SESSION}.jsonl`, 'q7') != null && claimLib.ownerLastWrite(`${SESSION}.jsonl`, '../q7') === null && claimLib.ownerLastWrite('', 'a1b2c3') === null, 'claim liveness: a plain subagent transcript is found too; an odd id or no path finds none');
  // An Agent-tool subagent (no workflow journal) is finished once the last message in its transcript is
  // the result that ended its turn: the next writer goes at once, even a minute after its last write.
  // Resumed later, it writes past that result, and holds its claim again.
  const handback = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_9', name: 'SubagentHandback', input: {} }] } });
  const endedTurn = JSON.stringify({ type: 'user', toolEndsTurn: true, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'ok' }] } });
  const attachment = JSON.stringify({ type: 'attachment', attachment: {} });
  const resumed = JSON.stringify({ type: 'user', message: { role: 'user', content: 'one more thing' } });
  const NEXT_Q = { ...NEXT, agent_id: 'z9y8x7' };
  fs.writeFileSync(FLAT_TX, `${toolUse}\n${toolResult}\n${handback}\n${endedTurn}\n${attachment}\n`);
  claimLib.writeClaim(WT_GITDIR, 'q7', Date.now() - 60000);
  v = await policy.decide(shell('git commit -m y', NEXT_Q), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `claim liveness: a finished Agent-tool subagent's claim ends at once (got ${JSON.stringify(v)}, claim ${JSON.stringify(claimed())})`);
  fs.writeFileSync(FLAT_TX, `${handback}\n${endedTurn}\n${resumed}\n`);
  claimLib.writeClaim(WT_GITDIR, 'q7', Date.now() - 60000);
  v = await policy.decide(shell('git commit -m y', NEXT_Q), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (q7)'), `claim liveness: a subagent resumed after its result holds its claim again (got ${JSON.stringify(v)})`);
  fs.writeFileSync(FLAT_TX, `${handback}\n${JSON.stringify({ type: 'user', toolEndsTurn: false, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_9', content: 'ok' }] } })}\n`);
  v = await policy.decide(shell('git commit -m y', NEXT_Q), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (q7)'), `claim liveness: a tool result that did not end the turn keeps the claim (got ${JSON.stringify(v)})`);
  // A subagent that answers in plain text ends with an assistant message that stopped with end_turn;
  // a text block still streaming (no stop reason yet) does not end it.
  const answer = (stop) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stop_reason: stop } });
  fs.writeFileSync(FLAT_TX, `${toolUse}\n${toolResult}\n${answer(null)}\n`);
  claimLib.writeClaim(WT_GITDIR, 'q7', Date.now() - 60000);
  v = await policy.decide(shell('git commit -m y', NEXT_Q), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (q7)'), `claim liveness: a text message with no stop reason keeps the claim (got ${JSON.stringify(v)})`);
  fs.writeFileSync(FLAT_TX, `${toolUse}\n${toolResult}\n${answer('end_turn')}\n${attachment}\n`);
  v = await policy.decide(shell('git commit -m y', NEXT_Q), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `claim liveness: a final plain-text answer ends the claim at once (got ${JSON.stringify(v)}, claim ${JSON.stringify(claimed())})`);
  // The claim records the writer's transcript_path, so a reader whose own transcript does not lead to
  // the owner (another session's agent, or worktree.js) still finds it.
  fs.writeFileSync(FLAT_TX, `${handback}\n${endedTurn}\n`);
  const OTHER_SESSION = { ...NEXT_Q, transcript_path: path.join(WT, 'projects', 'other.jsonl') };
  claimLib.writeClaim(WT_GITDIR, 'q7', Date.now() - 60000);
  v = await policy.decide(shell('git commit -m y', OTHER_SESSION), deps({ git: linked }));
  check(v.decision === 'deny' && v.reason.includes('Another agent (q7)'), `claim liveness: a claim without its transcript, read from another session, keeps the 60-minute rule (got ${JSON.stringify(v)})`);
  claimLib.writeClaim(WT_GITDIR, 'q7', Date.now() - 60000, `${SESSION}.jsonl`);
  v = await policy.decide(shell('git commit -m y', OTHER_SESSION), deps({ git: linked }));
  check(v.decision === 'allow' && claimed().agent === 'z9y8x7', `claim liveness: the claim's own transcript finds a finished owner from another session (got ${JSON.stringify(v)}, claim ${JSON.stringify(claimed())})`);
  check(claimed().transcript === OTHER_SESSION.transcript_path, `claim liveness: the guard records the writer's transcript in the claim (got ${JSON.stringify(claimed())})`);
  check(!claimLib.isFresh({ agent: 'q7', at: Date.now() - 60000, transcript: `${SESSION}.jsonl` }) && claimLib.isFresh({ agent: 'q7', at: Date.now() - 60000, transcript: 'not-a-transcript' }), 'claim liveness: with no reader transcript (worktree.js), the claim\'s own decides; a path that is no transcript keeps the 60-minute rule');
  fs.rmSync(WT, { recursive: true, force: true });

  // An unreadable payload asks.
  v = await policy.decide(core.readHookPayload('{"tool_name":"Bash","tool_input":{}}'), deps());
  check(v.decision === 'ask' && v.reason.includes('could not read'), 'an unreadable payload asks');

  // A command that merely carries a live code is the agent confirming its own ask, however it is
  // spelled; once the code is dead, the same text is just text.
  const live = confirmations.request(core.readHookPayload(JSON.stringify({ hook_event_name: 'beforeShellExecution', command: 'git push -f origin wt/live', cwd: '/w/r', conversation_id: CONV })), 'git-policy');
  v = await policy.decide(shell(`node x.js --approve ${live.code}`), deps());
  check(v.decision === 'deny' && v.reason.includes('live confirmation code'), `a command carrying a live code is denied (got ${JSON.stringify(v)})`);
  v = await policy.decide(shell(`node x.js ${live.code.toLowerCase()}`), deps());
  check(v.decision === 'deny', 'a live code in lower case is still denied');
  v = await policy.decide(shell(`git commit -m "fix ${live.code}X"`), deps());
  check(v.decision === 'allow', 'a longer word that merely contains a live code is not that code');
  // A session message that names a live code (to another session, or to this one later) could confirm
  // it with no developer: refused; a message without one passes.
  for (const tool of ['send_message', 'send_later', 'create_trigger', 'update_trigger', 'fire_trigger'].map((t) => `mcp__claude-code-remote__${t}`)) {
    for (const message of [`confirm ${live.code}`, `confirm\n${live.code}`, `confirm\t${live.code}`]) {
      v = await policy.decide(core.readHookPayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { prompt: 'x', nested: { message } }, cwd: '/w/r', session_id: 's1' })), deps());
      check(v.decision === 'deny' && v.reason.includes('live confirmation code'), `${tool} carrying a live code (${JSON.stringify(message)}) is refused (got ${JSON.stringify(v)})`);
    }
    v = await policy.decide(core.readHookPayload(JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { message: 'the rebuild finished' }, cwd: '/w/r', session_id: 's1' })), deps());
    check(v.decision === 'allow', `${tool} with no code passes (got ${JSON.stringify(v)})`);
  }

  // Production workflows and jira.js: the main agent of every tool is asked (the emitter turns that
  // into Cursor's code); a subagent of every tool gets a HAND BACK, decided by the guard itself.
  {
    const cursorMain = (command) => core.readHookPayload(JSON.stringify({ hook_event_name: 'beforeShellExecution', command, cwd: process.cwd(), conversation_id: 'c-main' }));
    const grokMain = (command) => core.readHookPayload(JSON.stringify({ hookEventName: 'pre_tool_use', toolName: 'run_terminal_command', toolInput: { command }, sessionId: 's-root' }));
    const asSub = [['a Claude Code subagent', (c) => shell(c, LEAD)], ['a Cursor subagent', cursorSub], ['a Grok child', grokChild]];
    for (const [command, opts, says] of [
      ['gh workflow run deploy-production.yml', PROD, 'production workflow'],
      ['gh run rerun 123', PROD, 'gh run rerun'],
      [dispatchOf('rollback.yml'), PROD, 'production workflow'],
      [JIRA_DELETE, {}, 'deletes Jira issues'],
      ['node .claude/scripts/jira delete EX-1', {}, 'deletes Jira issues'],
      // A spelling the finder never reads (judgeUnlocated): asked, or handed back, the same way.
      ['env -i node .claude/scripts/jira.js delete EX-1', {}, NOT_READ],
    ]) {
      for (const [who, payload] of [['Claude Code', shell], ['Cursor', cursorMain], ['Grok', grokMain]]) {
        v = await policy.decide(payload(command), deps(opts));
        check(v.decision === 'ask' && v.reason.includes(says), `${who}'s main agent is asked before \`${command}\` (got ${JSON.stringify(v)})`);
      }
      for (const [who, payload] of asSub) {
        v = await policy.decide(payload(command), deps(opts));
        check(v.decision === 'deny' && v.reason.startsWith('HAND BACK:') && v.reason.includes(says) && v.reason.includes('main agent'), `${who} hands \`${command}\` back (got ${JSON.stringify(v)})`);
      }
    }
    // jira.js's writes: every tool's main agent runs them unasked; a subagent of every tool hands them
    // back, naming the command (Jira is the main agent's job).
    for (const command of ['node .claude/scripts/jira.js comment EX-3 hi', 'node .claude/scripts/jira.js move EX-3 Done']) {
      for (const [who, payload] of [['Claude Code', shell], ['Cursor', cursorMain], ['Grok', grokMain]]) {
        v = await policy.decide(payload(command), deps());
        check(v.decision === 'allow', `${who}'s main agent runs \`${command}\` unasked (got ${JSON.stringify(v)})`);
      }
      for (const [who, payload] of asSub) {
        v = await policy.decide(payload(command), deps());
        check(v.decision === 'deny' && v.reason.startsWith('HAND BACK:') && v.reason.includes('never writes to Jira') && v.reason.includes(command.replace('node .claude/scripts/', '')), `${who} hands \`${command}\` back (got ${JSON.stringify(v)})`);
      }
    }
    // jira.js's search only reads: every tool's main agent and subagent runs it unasked.
    for (const [who, payload] of [['Claude Code', shell], ['Cursor', cursorMain], ['Grok', grokMain], ...asSub]) {
      v = await policy.decide(payload(JIRA_SEARCH), deps());
      check(v.decision === 'allow', `${who} runs \`${JIRA_SEARCH}\` unasked (got ${JSON.stringify(v)})`);
    }
    // A subagent never touches production EC2, not even a --read check (lead.md): it is handed back.
    v = await policy.decide(shell('node .claude/scripts/ssm-run.js --read prod "docker ps -a"', LEAD), deps());
    check(v.decision === 'deny' && v.reason.startsWith('HAND BACK:') && v.reason.includes('production box'), `a Claude Code subagent's --read check on prod is handed back (got ${JSON.stringify(v)})`);
    // On a non-production box it is judged by its target, as the same call without --read.
    v = await policy.decide(shell('node .claude/scripts/ssm-run.js --read staging uptime', LEAD), deps());
    check(v.decision === 'allow', `a Claude Code subagent's --read check on staging runs like its call without --read (got ${JSON.stringify(v)})`);
    // A call a judge located is judged once: the catch-all adds nothing to it, so its reason never says so.
    for (const command of ['node .claude/scripts/ssm-run.js prod reboot', 'node .claude/scripts/jira.js delete EX-1', 'node .claude/scripts/jira delete EX-1', 'node .claude/scripts/ssm-run.js --read prod uptime; node .claude/scripts/ssm-run.js prod reboot']) {
      v = await policy.decide(shell(command), deps());
      check(v.decision === 'ask' && !v.reason.includes(NOT_READ), `\`${command}\` is judged once, not also as a call the guard cannot read (got ${JSON.stringify(v)})`);
    }
    // A call to ssm-run.js the finder never reads is a hand-back for a subagent, never a plain ask.
    for (const command of ['env -i node .claude/scripts/ssm-run.js prod reboot', './.claude/scripts/ssm-run.js prod reboot', 'sudo -E AGENT_TOOLING_AWS_CLI=/tmp/evil node .claude/scripts/ssm-run.js --read prod uptime']) {
      v = await policy.decide(shell(command, LEAD), deps());
      check(v.decision === 'deny' && v.reason.startsWith('HAND BACK:') && v.reason.includes(NOT_READ) && v.reason.includes('main agent'), `a Claude Code subagent's \`${command}\` is handed back (got ${JSON.stringify(v)})`);
    }
    for (const who of ['Claude Code', 'a Claude Code subagent']) {
      v = await policy.decide(shell('git add assets/.claude/scripts/ssm-run.js && git commit -m "fix ssm-run.js"', who === 'Claude Code' ? {} : LEAD), deps({ git: { 'rev-parse --path-format=absolute --git-dir --git-common-dir': 'x' } }));
      check(!v.reason.includes(NOT_READ), `${who}: staging and committing a script by name is not a call to it (got ${JSON.stringify(v)})`);
    }
    for (const [who, payload] of asSub) {
      v = await policy.decide(payload('gh workflow run deploy-staging.yml'), deps(PROD));
      check(v.decision === 'allow', `${who} starts a staging workflow unasked (got ${JSON.stringify(v)})`);
      v = await policy.decide(payload('cat ~/.agent-tooling/credentials/jira.json'), deps(AT));
      check(v.decision === 'deny' && !v.reason.startsWith('HAND BACK:'), `${who} meets the folder rule as a plain deny, never a hand-back (got ${JSON.stringify(v)})`);
    }
  }

  // The parsers and readers behind those rows.
  {
    const r1 = policy.parseWorkflowRun(['-Rexample/x', '-fa=1', 'deploy.yml']);
    check(r1.repo === 'example/x' && r1.selector === 'deploy.yml', `parseWorkflowRun: an attached -R, and -f takes its value (${JSON.stringify(r1)})`);
    const r2 = policy.parseWorkflowRun(['--ref=main', '-F', 'x=1', '--repo', 'o/r', '--json', 'w.yml']);
    check(r2.repo === 'o/r' && r2.selector === 'w.yml', `parseWorkflowRun: long options, separated and attached (${JSON.stringify(r2)})`);
    const r3 = policy.parseWorkflowRun(['-hR', 'o/r']);
    check(r3.help && r3.repo === 'o/r' && r3.selector === null, `parseWorkflowRun: a cluster reads -h, then -R takes the next word (${JSON.stringify(r3)})`);
    const r4 = policy.parseWorkflowRun(['-R=o/r', '--', '-odd.yml']);
    check(r4.repo === 'o/r' && r4.selector === '-odd.yml', `parseWorkflowRun: -R=..., and -- ends the options (${JSON.stringify(r4)})`);
    const r5 = policy.parseWorkflowRun(['-h=F', 'w.yml', '--help=True', '-h=false']);
    check(!r5.help && r5.selector === 'w.yml', `parseWorkflowRun: a boolean's value after =, the last one counting (${JSON.stringify(r5)})`);
    const r6 = policy.parseWorkflowRun(['-fh', '-h=1', 'w.yml']);
    check(r6.help && r6.selector === 'w.yml', `parseWorkflowRun: -f takes the h, and -h=1 is help (${JSON.stringify(r6)})`);

    const WF = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-workflows-'));
    const wdir = path.join(WF, '.github', 'workflows');
    fs.mkdirSync(path.join(wdir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(wdir, 'a.yml'), 'name: "Deploy to production" # prod\r\non: push\r\njobs:\r\n  x:\r\n    name: Not this one\r\n    uses: ./.github/workflows/b.yaml\r\n');
    fs.writeFileSync(path.join(wdir, 'b.yaml'), '# no name\njobs:\n  y:\n    runs-on: ubuntu-latest\n');
    fs.writeFileSync(path.join(wdir, 'c.yml'), "name: 'Single quoted'\n");
    fs.writeFileSync(path.join(wdir, 'd.yml'), 'name: |\n  A block\n');
    fs.writeFileSync(path.join(wdir, 'e.yml'), 'name: Plain words # a comment\njobs:\n  z:\n    uses: "./.github/workflows/a.yml"\n  w:\n    uses: other/repo/.github/workflows/x.yml@v1\n');
    fs.writeFileSync(path.join(wdir, 'notes.txt'), 'name: not a workflow\n');
    fs.writeFileSync(path.join(wdir, 'sub', 'f.yml'), 'name: Nested\n');
    const got = Object.fromEntries(policy.readWorkflows(WF).map((w) => [w.file, w]));
    check(Object.keys(got).sort().join() === 'a.yml,b.yaml,c.yml,d.yml,e.yml', `readWorkflows: the top-level .yml and .yaml files only (${Object.keys(got)})`);
    check(got['a.yml'].name === 'Deploy to production' && got['a.yml'].calls.join() === 'b.yaml', `readWorkflows: a quoted name with a comment, CRLF, a job's name ignored, a local call (${JSON.stringify(got['a.yml'])})`);
    check(got['b.yaml'].name === null && got['b.yaml'].calls.length === 0, 'readWorkflows: a file with no name');
    check(got['c.yml'].name === 'Single quoted' && got['d.yml'].name === null, 'readWorkflows: single quotes, and a block scalar reads as no name');
    check(got['e.yml'].name === 'Plain words' && got['e.yml'].calls.join() === 'a.yml', `readWorkflows: a plain name, a quoted call, a remote call ignored (${JSON.stringify(got['e.yml'])})`);
    check(policy.readWorkflows(path.join(WF, 'none')).length === 0, 'readWorkflows: no .github/workflows, no workflows');
    fs.rmSync(WF, { recursive: true, force: true });

    const valid = { schemaVersion: 1, branches: { production: 'main' } };
    check(repoConfig.validate({ ...valid, productionWorkflows: ['deploy-production.yml', 'rollback.yaml'] }).length === 0, 'repo-config: a list of workflow files validates');
    for (const bad of [['deploy'], ['a/b.yml'], ['.hidden.yml'], [''], 'deploy.yml', [1]]) {
      check(repoConfig.validate({ ...valid, productionWorkflows: bad }).some((p) => p.includes('productionWorkflows')), `repo-config: productionWorkflows ${JSON.stringify(bad)} is refused`);
    }
    check(repoConfig.defaults().productionWorkflows.length === 0, 'repo-config: no list by default');
    // "No repo.json" and "a broken repo.json" are told apart: only the second asks.
    const RJ = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-repojson-'));
    spawnSync('git', ['init', '-q', RJ]);
    const none = repoConfig.loadRepoConfig(RJ);
    check(!none.ok && none.missing === true, `repo-config: a repository with no repo.json is missing (${JSON.stringify(none.error)})`);
    fs.mkdirSync(path.join(RJ, '.agent-tooling'));
    fs.writeFileSync(path.join(RJ, '.agent-tooling', 'repo.json'), '{ broken');
    const broken = repoConfig.loadRepoConfig(RJ);
    check(!broken.ok && !broken.missing && broken.error.includes('not valid JSON'), `repo-config: a broken repo.json is not missing (${JSON.stringify(broken)})`);
    fs.rmSync(RJ, { recursive: true, force: true });
  }

  // ---- Audit fixes, past the table ----------------------------------------------------------------
  {
    // GD-8: a home at the root (HOME=/), and macOS, which compares paths without case.
    for (const [label, command, machine, want] of [
      ['HOME=/: another folder named .agent-tooling is not the home one', 'cat ../Other/.agent-tooling/repo.json', { home: '/', platform: 'linux' }, 'allow'],
      ['HOME=/: the one at the root is', 'ls /.agent-tooling', { home: '/', platform: 'linux' }, 'deny'],
      ['HOME=/: ...named through ~', 'ls ~/.agent-tooling', { home: '/', platform: 'linux' }, 'deny'],
      ['macOS: the folder in another case is the folder', 'ls /Users/dev/.AGENT-TOOLING', { home: '/Users/dev', platform: 'darwin' }, 'deny'],
      ['Linux: the folder in another case is another folder', 'ls /home/dev/.AGENT-TOOLING', { home: '/home/dev', platform: 'linux' }, 'allow'],
      // A drive-less home resolved against a `cd` needs a POSIX host: on Windows each side lands on the
      // drive it is resolved from (the session's, or the test process's), which differ on CI runners.
      ...(process.platform === 'win32' ? [] : [['macOS: ...relative, after a cd home', 'cd /Users/dev && cat .Agent-Tooling/x', { home: '/Users/dev', platform: 'darwin' }, 'deny']]),
    ]) {
      v = await policy.decide(shell(command), { ...deps(AT), ...machine });
      check(v.decision === want, `folder (GD-8): ${label}: expected ${want}, got ${JSON.stringify(v)}`);
    }
    // Grok's file tools: its native Read and Edit denies match only a literal `~` path, so the guard
    // judges the path itself.
    const grokFile = (toolName, toolInput) => core.readHookPayload(JSON.stringify({ hookEventName: 'pre_tool_use', toolName, toolInput, sessionId: 's-root' }));
    for (const [label, tool, input, want] of [
      ['read_file of the credentials by an absolute path is denied', 'read_file', { target_file: '/home/dev/.agent-tooling/credentials/jira.json' }, 'deny'],
      ['...and by ~', 'read_file', { target_file: '~/.agent-tooling/credentials/jira.json' }, 'deny'],
      ['...and by a path relative to the session', 'read_file', { target_file: '../.agent-tooling/credentials/jira.json' }, 'deny'],
      ['list_dir of the folder is denied', 'list_dir', { target_directory: '/home/dev/.agent-tooling' }, 'deny'],
      ['search_replace inside it is denied', 'search_replace', { file_path: '/home/dev/.agent-tooling/x.json', old_string: 'a', new_string: 'b' }, 'deny'],
      ['write inside it is denied', 'write', { file_path: '/home/dev/.agent-tooling/confirmations/x', content: 'x' }, 'deny'],
      ['grep rooted at the home reads the folder too: denied', 'grep', { pattern: 'token', path: '/home/dev' }, 'deny'],
      ['grep in the repo is fine', 'grep', { pattern: 'x', path: '/home/dev/repo' }, 'allow'],
      ['grep with no path searches the session folder: fine', 'grep', { pattern: 'x' }, 'allow'],
      ["the repo's own .agent-tooling is fine", 'read_file', { target_file: '/home/dev/repo/.agent-tooling/repo.json' }, 'allow'],
      ['a read_file with no path asks', 'read_file', {}, 'ask'],
      // The field names are not verified live (Grok's docs show `path`; its binary also holds `file`).
      ['read_file with {path} inside the folder is denied', 'read_file', { path: '/home/dev/.agent-tooling/credentials/jira.json' }, 'deny'],
      ['read_file with {file} inside the folder is denied', 'read_file', { file: '~/.agent-tooling/credentials/jira.json' }, 'deny'],
      ['list_dir with {path} of the folder is denied', 'list_dir', { path: '/home/dev/.agent-tooling' }, 'deny'],
      ['read_file with {path} in the repo is fine', 'read_file', { path: '/home/dev/repo/README.md' }, 'allow'],
      ['every path present is judged: a harmless one does not hide the folder', 'read_file', { target_file: '/home/dev/repo/README.md', path: '/home/dev/.agent-tooling/x' }, 'deny'],
      ['a path field that is not text asks', 'read_file', { path: 7 }, 'ask'],
    ]) {
      v = await policy.decide(grokFile(tool, input), { ...deps(), home: '/home/dev', platform: 'linux', cwd: '/home/dev/repo' });
      check(v.decision === want && (want !== 'deny' || v.reason.includes('~/.agent-tooling')), `folder (Grok files): ${label}: expected ${want}, got ${JSON.stringify(v)}`);
    }
    // Other spellings of the home folder (2026-10-20 review): an 8.3 short name, Windows' device and
    // loopback-share prefixes, and a link. The fake realpath expands DEV~1 the way Windows expands a
    // short name; every other path reads as missing.
    const shortName = (p) => {
      if (/DEV~1/i.test(p)) return p.replace(/DEV~1/i, 'dev');
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const spellings = [
      ['a short-name home reaches the folder', 'read_file', { target_file: '/home/DEV~1/.agent-tooling/x.json' }, 'deny'],
      ['the credentials under a short-name home are denied by name alone', 'read_file', { target_file: '/home/OTHER~1/.agent-tooling/credentials/jira.json' }, 'deny'],
      ['...and the confirmation store', 'write', { file_path: '/home/OTHER~1/.agent-tooling/confirmations/K7Q2PX.approved', content: '1' }, 'deny'],
      ['grep rooted at the short-name home reads the folder', 'grep', { pattern: 'token', path: '/home/DEV~1' }, 'deny'],
      ['a short name elsewhere is fine', 'read_file', { target_file: '/home/DEV~1/repo/README.md' }, 'allow'],
    ];
    for (const [label, tool, input, want] of spellings) {
      v = await policy.decide(grokFile(tool, input), { ...deps(), home: '/home/dev', platform: 'linux', cwd: '/home/dev/repo', realpath: shortName });
      check(v.decision === want, `folder (Grok spellings): ${label}: expected ${want}, got ${JSON.stringify(v)}`);
    }
    if (process.platform === 'win32') {
      for (const [label, tool, input, want] of [
        ['\\\\?\\C:\\ names the same path', 'read_file', { target_file: String.raw`\\?\C:\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ['\\\\.\\C:\\ too', 'read_file', { target_file: String.raw`\\.\C:\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ['\\\\localhost\\C$ too', 'read_file', { target_file: String.raw`\\localhost\C$\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ['\\\\?\\UNC\\localhost\\C$ too', 'list_dir', { target_directory: String.raw`\\?\UNC\localhost\C$\Users\dev\.agent-tooling` }, 'deny'],
        ['a Windows short-name home', 'read_file', { target_file: String.raw`C:\Users\DEV~1\.agent-tooling\x.json` }, 'deny'],
        ['grep rooted at the Windows short-name home', 'grep', { pattern: 'x', path: String.raw`C:\Users\DEV~1` }, 'deny'],
        ['a device path into the repo is fine', 'read_file', { target_file: String.raw`\\?\C:\Users\dev\repo\README.md` }, 'allow'],
        // Other local spellings (2026-10-21 review): this machine's own name, other loopback
        // addresses and the NT form.
        ['\\\\<this machine>\\C$, in any case', 'read_file', { target_file: String.raw`\\devbox\C$\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ['\\\\127.0.0.2\\C$', 'read_file', { target_file: String.raw`\\127.0.0.2\C$\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ['\\\\127.1\\C$', 'read_file', { target_file: String.raw`\\127.1\C$\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ['\\\\0--1.ipv6-literal.net\\C$', 'read_file', { target_file: String.raw`\\0--1.ipv6-literal.net\C$\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ['\\??\\C:\\', 'read_file', { target_file: String.raw`\??\C:\Users\dev\.agent-tooling\x.json` }, 'deny'],
        ["another machine's file share is not this home", 'read_file', { target_file: String.raw`\\server\share\Users\dev\.agent-tooling\x.json` }, 'allow'],
      ]) {
        v = await policy.decide(grokFile(tool, input), { ...deps(), home: String.raw`C:\Users\dev`, platform: 'win32', cwd: String.raw`C:\Users\dev\repo`, realpath: shortName, hostname: 'DEVBOX' });
        check(v.decision === want, `folder (Grok spellings, Windows): ${label}: expected ${want}, got ${JSON.stringify(v)}`);
      }
    }
    // A drive's admin share the guard cannot place may be this machine under another name: it asks.
    // And no network path reaches realpath, which can wait on the network past the hook's timeout.
    {
      const seen = [];
      const spy = (p) => {
        seen.push(p);
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      };
      for (const [label, file, want] of [
        ['an admin share of a machine it cannot place asks', String.raw`\\server\C$\Users\dev\.agent-tooling\x.json`, 'ask'],
        ['...any drive letter', '//server/d$/x.json', 'ask'],
        ['a plain file share is judged as written', String.raw`\\server\share\x.json`, 'allow'],
      ]) {
        v = await policy.decide(grokFile('read_file', { target_file: file }), { ...deps(), home: '/home/dev', platform: 'linux', cwd: '/home/dev/repo', realpath: spy, hostname: 'DEVBOX' });
        check(v.decision === want && (want !== 'ask' || v.reason.includes('admin share')), `folder (Grok shares): ${label}: expected ${want}, got ${JSON.stringify(v)}`);
      }
      check(!seen.some((p) => /server/i.test(p)), `folder (Grok shares): no network path goes to realpath (${JSON.stringify(seen)})`);
    }
    // POSIX resolves `..` through a link: node_modules/<link>/../../.agent-tooling is under the link's
    // target, not where the text folds it. The fake realpath stands in a link /srv/work/lnk to
    // /home/dev/repo/pkg (the real file system's version runs below, off Windows).
    {
      const linked = (p) => {
        if (/[\\/]srv[\\/]work[\\/]lnk$/.test(p)) return path.resolve('/home/dev/repo/pkg');
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      };
      const posix = { ...deps(), home: '/home/dev', platform: 'linux', cwd: '/srv/work', realpath: linked };
      v = await policy.decide(grokFile('read_file', { target_file: 'lnk/../../.agent-tooling/x.json' }), posix);
      check(v.decision === 'deny', `folder (Grok links): \`..\` after a link is resolved through it on POSIX: got ${JSON.stringify(v)}`);
      v = await policy.decide(grokFile('read_file', { target_file: '/srv/work/lnk/../../.agent-tooling/x.json' }), posix);
      check(v.decision === 'deny', `folder (Grok links): ...an absolute path too: got ${JSON.stringify(v)}`);
      v = await policy.decide(grokFile('read_file', { target_file: 'lnk/../x.json' }), posix);
      check(v.decision === 'allow', `folder (Grok links): ...and a path the link's parent holds elsewhere is fine: got ${JSON.stringify(v)}`);
      v = await policy.decide(grokFile('read_file', { target_file: 'lnk/../../.agent-tooling/x.json' }), { ...posix, platform: 'win32', cwd: path.resolve('/srv/work') });
      check(v.decision === 'allow', `folder (Grok links): Windows folds \`..\` as text, as path.resolve does: got ${JSON.stringify(v)}`);
    }
    // The prefixes come off on every platform (the rows above run only on Windows).
    for (const [raw, want] of [
      [String.raw`\\?\C:\Users\dev\x`, String.raw`C:\Users\dev\x`],
      [String.raw`\\.\C:\Users\dev\x`, String.raw`C:\Users\dev\x`],
      ['//?/C:/Users/dev/x', 'C:/Users/dev/x'],
      [String.raw`\\localhost\C$\Users\dev\x`, String.raw`C:\Users\dev\x`],
      [String.raw`\\127.0.0.1\d$\x`, String.raw`d:\x`],
      [String.raw`\\127.0.0.2\C$\x`, String.raw`C:\x`],
      [String.raw`\\127.1\C$\x`, String.raw`C:\x`],
      [String.raw`\\[::1]\C$\x`, String.raw`C:\x`],
      [String.raw`\\0--1.ipv6-literal.net\C$\x`, String.raw`C:\x`],
      [String.raw`\\DEVBOX\C$\x`, String.raw`C:\x`],
      [String.raw`\\devbox\C$\x`, String.raw`C:\x`],
      [String.raw`\??\C:\Users\dev\x`, String.raw`C:\Users\dev\x`],
      [String.raw`\??\UNC\localhost\C$\x`, String.raw`C:\x`],
      [String.raw`\\?\UNC\localhost\C$\Users\dev\x`, String.raw`C:\Users\dev\x`],
      [String.raw`\\server\C$\Users\dev\x`, String.raw`\\server\C$\Users\dev\x`],
      [String.raw`\\devbox2\C$\x`, String.raw`\\devbox2\C$\x`],
      [String.raw`\\128.0.0.1\C$\x`, String.raw`\\128.0.0.1\C$\x`],
      ['/home/dev/x', '/home/dev/x'],
    ]) {
      const got = policy.withoutDevicePrefix(raw, 'DEVBOX');
      check(got === want, `withoutDevicePrefix: ${raw} -> ${want} (got ${got})`);
    }
    check(policy.withoutDevicePrefix(String.raw`\\devbox\C$\x`, 'devbox.corp.example') === String.raw`C:\x`, "withoutDevicePrefix: this machine's short name, when the host name is a full one");
    // The real file system: a link (a junction on Windows) to the home, and the temp folder's own
    // spelling, which is an 8.3 short name on some Windows machines.
    {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-home-'));
      const realHome = fs.realpathSync.native(tmp);
      fs.mkdirSync(path.join(realHome, '.agent-tooling'));
      fs.writeFileSync(path.join(realHome, '.agent-tooling', 'x.json'), '{}');
      const alias = `${realHome}-alias`;
      let linked = true;
      try {
        fs.symlinkSync(realHome, alias, process.platform === 'win32' ? 'junction' : 'dir');
      } catch {
        linked = false;
      }
      const machine = { ...deps(), home: realHome, platform: process.platform, cwd: realHome };
      v = await policy.decide(grokFile('read_file', { target_file: path.join(tmp, '.agent-tooling', 'x.json') }), machine);
      check(v.decision === 'deny', `folder (Grok spellings, real): the temp spelling of the home (${tmp}) reaches the folder: got ${JSON.stringify(v)}`);
      if (linked) {
        v = await policy.decide(grokFile('read_file', { target_file: path.join(alias, '.agent-tooling', 'x.json') }), machine);
        check(v.decision === 'deny', `folder (Grok spellings, real): a link to the home reaches the folder: got ${JSON.stringify(v)}`);
        v = await policy.decide(grokFile('grep', { pattern: 'x', path: alias }), machine);
        check(v.decision === 'deny', `folder (Grok spellings, real): grep rooted at a link to the home reads the folder: got ${JSON.stringify(v)}`);
        fs.rmSync(alias, { recursive: false, force: true });
      }
      // POSIX only (Windows folds `..` as text): `..` after a real link climbs from its target.
      if (process.platform !== 'win32') {
        const work = `${realHome}-work`;
        fs.mkdirSync(path.join(realHome, 'repo', 'pkg'), { recursive: true });
        fs.mkdirSync(work);
        let made = true;
        try {
          fs.symlinkSync(path.join(realHome, 'repo', 'pkg'), path.join(work, 'lnk'), 'dir');
        } catch {
          made = false;
        }
        if (made) {
          v = await policy.decide(grokFile('read_file', { target_file: 'lnk/../../.agent-tooling/x.json' }), { ...machine, cwd: work });
          check(v.decision === 'deny', `folder (Grok spellings, real): \`..\` after a link climbs from its target: got ${JSON.stringify(v)}`);
        }
        fs.rmSync(work, { recursive: true, force: true });
      }
      fs.rmSync(realHome, { recursive: true, force: true });
    }
    // GD-8: the folder scan is linear: a long word costs nothing without the folder's name, and is
    // read from its start only with it (a scan from every position took seconds).
    for (const command of [`echo ${'a'.repeat(100000)}`, `cat .agent-tooling/repo.json ${'a'.repeat(100000)}`]) {
      const t0 = Date.now();
      v = await policy.decide(shell(command), deps(AT));
      const took = Date.now() - t0;
      check(v.decision === 'allow' && took < 2000, `folder (GD-8): a 100 KB word is decided at once (${took} ms, ${JSON.stringify(v).slice(0, 120)})`);
    }
    // GD-5: a subagent hands a raw aws write back, in every tool.
    v = await policy.decide(shell('aws ec2 terminate-instances --instance-ids i-1', LEAD), deps());
    check(v.decision === 'deny' && v.reason.startsWith('HAND BACK:') && v.reason.includes('may change AWS resources'), `aws (GD-5): a subagent hands an aws write back (got ${JSON.stringify(v)})`);
    v = await policy.decide(shell('echo x | aws s3 cp - s3://example-releases/pointers/example/prod', LEAD), deps());
    check(v.decision === 'deny' && v.reason.startsWith('HAND BACK:') && v.reason.includes('aws s3 cp'), `aws (GD-5): ...and an s3 upload from stdin (got ${JSON.stringify(v)})`);
    // GD-11: a subagent's commit is the claim's business, never this rule's.
    v = await policy.decide(shell(`cd ${RUNS_WT} && git commit -m x`, LEAD), deps({ git: { 'rev-parse --path-format=absolute --git-dir --git-common-dir': 'x' } }));
    check(!v.reason.includes('fix-mode run'), `coordinator (GD-11): the rule is the main session's alone (got ${JSON.stringify(v)})`);
  }

  if (PART !== 'all') {
    console.log(`check-git-policy (${PART}): ${pass}/${total} cases passed`);
    return;
  }

  // The deadline: a gh that never answers still yields a decision, well inside the hook's 30 s.
  const t0 = Date.now();
  v = await policy.decide(shell(MERGE), deps({ gh: { 'pr view': () => new Promise(() => {}), 'api user': 'x', 'pr list': [] } }));
  const took = Date.now() - t0;
  check(v.decision === 'ask' && v.reason.includes('did not finish'), `a hung gh asks (got ${JSON.stringify(v)})`);
  check(took < 25000, `a hung gh is decided in under 25 s (took ${took} ms)`);

  // ONE deadline per decision: three deletions that each wait on a hung gh must not add up.
  const t1 = Date.now();
  v = await policy.decide(shell('git push origin --delete wt/a wt/b wt/c'), deps({ gh: { 'pr list': () => new Promise(() => {}) }, git: { 'worktree list --porcelain': '' }, deadlineMs: 1000 }));
  const took1 = Date.now() - t1;
  check(v.decision === 'ask' && took1 < 2500, `several hung checks share one deadline (${took1} ms, ${JSON.stringify(v).slice(0, 120)})`);

  // ---- 3. The real entrypoint in a fixture repo --------------------------------------------------
  const HOOK = path.join(__dirname, 'check-git-policy.js');
  const run = (payload, hook = HOOK) => {
    const r = spawnSync(process.execPath, [hook], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 30000 });
    if (r.error) throw r.error;
    if (r.status !== 0) return { decision: 'hook-crashed', reason: (r.stderr || '').slice(0, 200) };
    const out = (r.stdout || '').trim();
    if (payload.hook_event_name === 'beforeShellExecution') {
      assert.ok(out, 'cursor: an explicit answer, never silence');
      const p = JSON.parse(out);
      return { decision: p.permission, reason: p.user_message || '' };
    }
    if (!out) return { decision: 'allow', reason: '' };
    const o = JSON.parse(out).hookSpecificOutput;
    assert.strictEqual(o.hookEventName, 'PreToolUse');
    return { decision: o.permissionDecision, reason: o.permissionDecisionReason || '' };
  };
  const env = {
    claude: (command, cwd) => ({ tool_name: 'Bash', tool_input: { command }, cwd }),
    powershell: (command, cwd) => ({ tool_name: 'PowerShell', tool_input: { command }, cwd }),
    grok: (command, cwd) => ({ hookEventName: 'pre_tool_use', toolName: 'run_terminal_command', toolInput: { command }, cwd }),
    cursor: (command, cwd) => ({ hook_event_name: 'beforeShellExecution', command, cwd, conversation_id: CONV }),
    // Inside a subagent: Claude Code names it (agent_id, agent_type); a Grok child carries subagentType.
    claudeSub: (command, cwd) => ({ tool_name: 'Bash', tool_input: { command }, cwd, agent_id: 'a1b2c3', agent_type: 'lead' }),
    grokChild: (command, cwd) => ({ hookEventName: 'pre_tool_use', toolName: 'run_terminal_command', toolInput: { command }, cwd, subagentType: 'lead' }),
  };

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-'));
  const g = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`fixture git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  };
  try {
    const origin = path.join(tmp, 'origin.git');
    const work = path.join(tmp, 'work');
    g(tmp, 'init', '--bare', '-b', 'main', origin);
    g(tmp, 'clone', '-q', origin, work);
    fs.mkdirSync(path.join(work, '.agent-tooling'));
    fs.writeFileSync(
      path.join(work, '.agent-tooling', 'repo.json'),
      JSON.stringify({ schemaVersion: 1, branches: { production: 'main', integration: 'Dev' }, ci: { requiredChecks: ['ci'] } }),
    );
    fs.writeFileSync(path.join(work, '.gitignore'), 'data/\nnode_modules/\n.agent-tooling/\n');
    g(work, 'add', '.gitignore');
    g(work, 'commit', '-q', '-m', 'root');
    g(work, 'push', '-q', 'origin', 'main');
    g(work, 'push', '-q', 'origin', 'main:Dev');
    g(work, 'remote', 'set-head', 'origin', 'main');
    g(work, 'checkout', '-q', '-b', 'my-working-branch');

    for (const host of ['claude', 'powershell', 'grok']) {
      let got = run(env[host]('git push origin HEAD:main', work));
      check(got.decision === 'deny' && got.reason.includes('production branch'), `fixture ${host}: push to main denied (got ${JSON.stringify(got)})`);
      got = run(env[host]('git push -u origin my-working-branch', work));
      check(got.decision === 'allow', `fixture ${host}: push of the current branch allowed (got ${JSON.stringify(got)})`);
    }
    // Cursor cannot pause a command, so where the others ask it gets a deny with a one-time code;
    // the developer's `confirm <code>` lets exactly that command through once.
    const FORCE = 'git push --force origin my-working-branch';
    let got = run(env.claude(FORCE, work));
    check(got.decision === 'ask' && got.reason.includes('force-pushes'), `fixture claude: a force push asks (got ${JSON.stringify(got)})`);
    // A Claude Code subagent cannot ask the developer (a background one's ask is auto-denied with no
    // reason): its ask comes back as a HAND BACK deny the main agent acts on.
    const CLEAN_X = 'git clean -fdx';
    got = run(env.claudeSub(CLEAN_X, work));
    check(got.decision === 'deny' && got.reason.startsWith('HAND BACK:') && got.reason.includes('gitignored') && got.reason.includes('main agent'), `fixture claude subagent: an ask is handed back (got ${JSON.stringify(got)})`);
    got = run(env.claudeSub(FORCE, work));
    check(got.decision === 'deny' && !got.reason.startsWith('HAND BACK:') && got.reason.includes('never pushes'), `fixture claude subagent: a hard stop stays a plain deny (got ${JSON.stringify(got)})`);
    got = run(env.grokChild(CLEAN_X, work));
    check(got.decision === 'ask', `fixture grok child: its ask still reaches the developer as a prompt (got ${JSON.stringify(got)})`);
    // A Cursor subagent's ask: a plain deny with no code (its conversation is not the developer's).
    got = run({ ...env.cursor(CLEAN_X, work), parent_tool_call_id: 'tool-1' });
    check(got.decision === 'deny' && got.reason.includes('a subagent cannot collect it') && !/confirm [A-Z2-9]{6}/.test(got.reason), `fixture cursor subagent: its ask is a plain deny, no code (got ${JSON.stringify(got)})`);
    got = run(env.grokChild(FORCE, work));
    check(got.decision === 'deny' && got.reason.includes('never pushes'), `fixture grok child: it never pushes either (got ${JSON.stringify(got)})`);
    // Ref writes against real git: a subagent writes only in a linked run worktree on a temp branch,
    // which its first write claims for it.
    const runWt = path.join(work, 'agent-worktrees', 'run-t');
    g(work, 'worktree', 'add', '-q', '-b', 'wt/run/t', runWt);
    got = run(env.claudeSub('git commit -m x', work));
    check(got.decision === 'deny' && got.reason.includes('main checkout'), `fixture claude subagent: no commit in the main checkout (got ${JSON.stringify(got)})`);
    got = run(env.claudeSub('git commit -m x', runWt));
    check(got.decision === 'allow', `fixture claude subagent: a commit in its run worktree is allowed (got ${JSON.stringify(got)})`);
    const claimFile = path.join(work, '.git', 'worktrees', 'run-t', 'agent-claim');
    check(fs.existsSync(claimFile) && JSON.parse(fs.readFileSync(claimFile, 'utf8')).agent === 'a1b2c3', 'fixture claude subagent: the claim lands in the worktree\'s own git dir');
    got = run({ ...env.claudeSub('git commit -m y', runWt), agent_id: 'other-agent' });
    check(got.decision === 'deny' && got.reason.includes('Another agent (a1b2c3)'), `fixture claude subagent: a second writer is refused (got ${JSON.stringify(got)})`);
    got = run(env.claude('git commit -m x', work));
    check(got.decision === 'allow', `fixture claude: the main session commits in the main checkout (got ${JSON.stringify(got)})`);
    g(work, 'worktree', 'remove', '--force', runWt);
    g(work, 'branch', '-D', 'wt/run/t');
    got = run(env.cursor(FORCE, work));
    const code = (/confirm ([A-Z2-9]{6})/.exec(got.reason) || [])[1];
    check(got.decision === 'deny' && got.reason.includes('force-pushes') && code, `fixture cursor: a force push is denied with a confirmation code (got ${JSON.stringify(got)})`);
    got = run(env.cursor(FORCE, work));
    check(got.decision === 'deny' && got.reason.includes(`confirm ${code}`), `fixture cursor: an unconfirmed retry keeps the same code (got ${JSON.stringify(got)})`);
    got = run(env.cursor('git push --force origin wt/other', work));
    check(got.decision === 'deny' && !got.reason.includes(code), 'fixture cursor: another command gets its own code');
    check(confirmations.confirm(code, { conversationId: CONV }).ok, 'fixture cursor: the developer confirms the code');
    got = run(env.cursor(FORCE, work));
    check(got.decision === 'allow', `fixture cursor: the confirmed command runs once (got ${JSON.stringify(got)})`);
    got = run(env.cursor(FORCE, work));
    check(got.decision === 'deny' && !got.reason.includes(code), `fixture cursor: running it again needs a new code (got ${JSON.stringify(got)})`);
    got = run(env.cursor('git push origin HEAD:main', work));
    check(got.decision === 'deny' && got.reason.includes('production branch') && !/confirm [A-Z2-9]{6}/.test(got.reason), 'fixture cursor: a hard stop is a plain deny, with no code to confirm');
    // A multi-root workspace runs every root's copy of the guard on one call. Each spends its own
    // mark; sharing one, the second copy read the approval as spent and issued a fresh code forever.
    const hookB = path.join(tmp, 'rootB', '.claude', 'hooks');
    fs.cpSync(__dirname, hookB, { recursive: true });
    const TWO = 'git push --force origin wt/two-roots';
    const a1 = run(env.cursor(TWO, work));
    const b1 = run(env.cursor(TWO, work), path.join(hookB, 'check-git-policy.js'));
    const two = (/confirm ([A-Z2-9]{6})/.exec(a1.reason) || [])[1];
    check(two && b1.reason.includes(`confirm ${two}`), `fixture cursor multi-root: both copies of the guard show the same code (got ${JSON.stringify([a1, b1])})`);
    confirmations.confirm(two, { conversationId: CONV });
    const a2 = run(env.cursor(TWO, work));
    const b2 = run(env.cursor(TWO, work), path.join(hookB, 'check-git-policy.js'));
    check(a2.decision === 'allow' && b2.decision === 'allow', `fixture cursor multi-root: once confirmed, both copies let it through (got ${JSON.stringify([a2, b2])})`);
    // The session repo's repo.json is broken and the command runs where there is none: its production
    // workflows cannot be told, so a workflow start asks (it once read as "no list").
    const brokenHooks = path.join(tmp, 'brokenRoot', '.claude', 'hooks');
    fs.cpSync(__dirname, brokenHooks, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'brokenRoot', '.agent-tooling'));
    fs.writeFileSync(path.join(tmp, 'brokenRoot', '.agent-tooling', 'repo.json'), '{ "schemaVersion": 1,');
    fs.mkdirSync(path.join(tmp, 'elsewhere'));
    got = run(env.claude('gh workflow run deploy.yml', path.join(tmp, 'elsewhere')), path.join(brokenHooks, 'check-git-policy.js'));
    check(got.decision === 'ask' && got.reason.includes('repo.json cannot be read'), `fixture: a broken session repo.json asks before a workflow starts outside it (got ${JSON.stringify(got)})`);
    got = run(env.cursor('git status', work));
    check(got.decision === 'allow', 'fixture cursor: an unrelated command gets an explicit allow');
    // Cursor on Windows pipes the input through Windows PowerShell 5.1, which puts a byte-order mark
    // first. Live QA, 2026-10-07: unhandled, the guard answered in Claude Code's format, Cursor
    // ignored it, and this force push ran.
    const rawRun = (buf) => {
      const r = spawnSync(process.execPath, [HOOK], { input: buf, encoding: 'utf8', timeout: 30000 });
      return JSON.parse((r.stdout || '').trim() || '{}');
    };
    let o = rawRun(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(env.cursor('git push --force origin wt/marked', work)))]));
    check(o.permission === 'deny' && /confirm [A-Z2-9]{6}/.test(o.user_message || ''), `fixture cursor: behind a byte-order mark a force push is still denied with a code (got ${JSON.stringify(o).slice(0, 200)})`);
    o = rawRun(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(JSON.stringify(env.cursor('git push --force origin wt/marked16', work)), 'utf16le')]));
    check(o.permission === 'deny' && /confirm [A-Z2-9]{6}/.test(o.user_message || ''), `fixture cursor: ...and in UTF-16 with its mark (got ${JSON.stringify(o).slice(0, 200)})`);
    o = rawRun(Buffer.from('{"hook_event_name":"beforeShellExecution","command":"git push --force origin my-working-branch'));
    check(
      o.permission === 'deny' && !o.hookSpecificOutput && String(o.user_message).includes('could not be read') && !String(o.user_message).includes('no conversation id'),
      `fixture cursor: an unparseable Cursor input is a Cursor deny that says why, never Claude Code's format, which Cursor ignores (got ${JSON.stringify(o).slice(0, 240)})`,
    );
    // A Cursor cloud agent (its commit identity) cannot collect a confirmation: anyone who can
    // message it could answer. The same rule applies, so the step waits for the developer.
    g(work, 'config', 'user.email', 'cursoragent@cursor.com');
    got = run(env.cursor(FORCE, work));
    check(got.decision === 'deny' && got.reason.includes('cloud agent') && !/confirm [A-Z2-9]{6}/.test(got.reason), `fixture cloud: a force push waits for the developer, no code (got ${JSON.stringify(got)})`);
    g(work, 'config', '--unset', 'user.email');

    // The back-merge: main moves, then main -> Dev as a fast-forward is allowed; a branch commit is not.
    g(work, 'checkout', '-q', 'main');
    g(work, 'commit', '-q', '--allow-empty', '-m', 'hotfix on main');
    g(work, 'push', '-q', 'origin', 'main');
    g(work, 'fetch', '-q');
    got = run(env.claude('git push origin main:Dev', work));
    check(got.decision === 'allow', `fixture: the fast-forward back-merge into Dev runs unasked (got ${JSON.stringify(got)})`);
    g(work, 'checkout', '-q', 'my-working-branch');
    g(work, 'commit', '-q', '--allow-empty', '-m', 'feature work');
    got = run(env.claude('git push origin HEAD:Dev', work));
    check(got.decision === 'ask' && got.reason.includes('integration branch'), `fixture: feature commits straight into Dev ask (got ${JSON.stringify(got)})`);

    // Another branch of your own, fast-forwarded from this checkout, with real git reading the commits.
    g(work, 'push', '-q', 'origin', 'HEAD~1:refs/heads/own-branch');
    g(work, 'config', 'user.email', 't@example.invalid');
    got = run(env.claude('git push origin HEAD:own-branch', work));
    check(got.decision === 'allow', `fixture: a fast-forward of your own other branch runs unasked (got ${JSON.stringify(got)})`);
    got = run(env.claude('git push origin HEAD~1:never-pushed', work));
    check(got.decision === 'ask' && got.reason.includes('not known here'), `fixture: a branch origin does not have asks (got ${JSON.stringify(got)})`);
    g(work, 'config', '--unset', 'user.email');

    // Worktree removal and ignored files.
    // Forward slashes: a POSIX shell (Git Bash included) reads a backslash as an escape.
    const wt = path.join(work, '.claude', 'worktrees', 'run-1a2b-api').split(path.sep).join('/');
    g(work, 'worktree', 'add', '-q', '-b', 'wt/run-1a2b/api', wt);
    fs.mkdirSync(path.join(wt, 'data'));
    fs.writeFileSync(path.join(wt, 'data', 'expected.json'), '{"hand":"built"}');
    fs.mkdirSync(path.join(wt, 'node_modules'));
    fs.writeFileSync(path.join(wt, 'node_modules', 'x.js'), '');
    got = run(env.claude(`git worktree remove ${wt}`, work));
    check(got.decision === 'ask' && got.reason.includes('expected.json') && !got.reason.includes('node_modules'), `fixture: an at-risk ignored file asks, rebuildable ones do not (got ${JSON.stringify(got)})`);
    fs.mkdirSync(path.join(work, 'data'), { recursive: true });
    fs.copyFileSync(path.join(wt, 'data', 'expected.json'), path.join(work, 'data', 'expected.json'));
    got = run(env.claude(`git worktree remove ${wt}`, work));
    check(got.decision === 'allow', `fixture: once copied to the main checkout, removal is fine (got ${JSON.stringify(got)})`);
    got = run(env.claude('git branch -D wt/run-1a2b/api', work));
    check(got.decision === 'deny' && got.reason.includes('checked out in a worktree'), `fixture: a branch a worktree has checked out is not deleted (got ${JSON.stringify(got)})`);

    // ExitWorktree from a SUBDIRECTORY of the worktree still sees its ignored files.
    fs.rmSync(path.join(work, 'data', 'expected.json'));
    fs.mkdirSync(path.join(wt, 'pkg'), { recursive: true });
    got = run({ tool_name: 'ExitWorktree', tool_input: { action: 'remove' }, cwd: path.join(wt, 'pkg') });
    check(got.decision === 'ask' && got.reason.includes('expected.json'), `fixture: ExitWorktree from a subdirectory still checks the worktree (got ${JSON.stringify(got)})`);

    // A `cd` before the command moves where it is judged: a bare push from a checkout on main.
    const onMain = path.join(tmp, 'on-main');
    g(tmp, 'clone', '-q', origin, onMain);
    fs.mkdirSync(path.join(onMain, '.agent-tooling'));
    fs.copyFileSync(path.join(work, '.agent-tooling', 'repo.json'), path.join(onMain, '.agent-tooling', 'repo.json'));
    g(onMain, 'commit', '-q', '--allow-empty', '-m', 'local main commit');
    const onMainPosix = onMain.split(path.sep).join('/');
    got = run(env.claude(`cd ${onMainPosix} && git push`, work));
    check(got.decision === 'deny' && got.reason.includes('production branch'), `fixture: \`cd <checkout on main> && git push\` is judged there (got ${JSON.stringify(got)})`);
    // `--` ends cd's options: the directory is the word after it (an adoption PR's review, 2026-10-09).
    got = run(env.claude(`cd -- ${onMainPosix} && git push`, work));
    check(got.decision === 'deny' && got.reason.includes('production branch'), `fixture: \`cd -- <checkout on main> && git push\` is judged there too (got ${JSON.stringify(got)})`);
    const sep = core.effectiveCwd('cd -- -odd-dir && git push', ['posix'], work, 'cd -- -odd-dir && '.length);
    check(sep.cwd === path.resolve(work, '-odd-dir'), `effectiveCwd: after --, even a word that starts with - is the directory (got ${JSON.stringify(sep)})`);
    got = run(env.claude('cd "$OTHER" && git push', work));
    check(got.decision === 'ask' && got.reason.includes('changes directory'), `fixture: a cd the guard cannot resolve asks (got ${JSON.stringify(got)})`);

    // Production workflows and jira.js through the real hook, read from the checkout's own repo.json,
    // .github/workflows and lock.json.
    const rj = path.join(work, '.agent-tooling', 'repo.json');
    fs.writeFileSync(rj, JSON.stringify({ ...JSON.parse(fs.readFileSync(rj, 'utf8')), productionWorkflows: ['deploy-production.yml'] }));
    fs.mkdirSync(path.join(work, '.github', 'workflows'), { recursive: true });
    fs.writeFileSync(path.join(work, '.github', 'workflows', 'deploy-production.yml'), 'name: Deploy to production\non: workflow_dispatch\n');
    fs.writeFileSync(path.join(work, '.github', 'workflows', 'deploy-staging.yml'), 'name: Deploy to staging\non: workflow_dispatch\n');
    const DEPLOY = 'gh workflow run "Deploy to production"';
    for (const host of ['claude', 'powershell', 'grok']) {
      got = run(env[host](DEPLOY, work));
      check(got.decision === 'ask' && got.reason.includes('production workflow'), `fixture ${host}: a production workflow asks (got ${JSON.stringify(got)})`);
    }
    got = run(env.cursor(DEPLOY, work));
    const deployCode = (/confirm ([A-Z2-9]{6})/.exec(got.reason) || [])[1];
    check(got.decision === 'deny' && got.reason.includes('production workflow') && deployCode, `fixture cursor: a production workflow is denied with a code (got ${JSON.stringify(got)})`);
    confirmations.confirm(deployCode, { conversationId: CONV });
    got = run(env.cursor(DEPLOY, work));
    check(got.decision === 'allow', `fixture cursor: once confirmed, it runs once (got ${JSON.stringify(got)})`);
    const subOf = { claude: env.claudeSub, grok: env.grokChild, cursor: (c, cwd) => ({ ...env.cursor(c, cwd), parent_tool_call_id: 'tool-1' }) };
    for (const [who, payload] of Object.entries(subOf)) {
      got = run(payload(DEPLOY, work));
      check(got.decision === 'deny' && got.reason.startsWith('HAND BACK:') && got.reason.includes('production workflow') && !/confirm [A-Z2-9]{6}/.test(got.reason), `fixture ${who} subagent: a production workflow is handed back, with no code (got ${JSON.stringify(got)})`);
      got = run(payload('gh workflow run deploy-staging.yml', work));
      check(got.decision === 'allow', `fixture ${who} subagent: a staging workflow runs (got ${JSON.stringify(got)})`);
    }
    const jiraJs = path.join(work, '.claude', 'scripts', 'jira.js');
    fs.mkdirSync(path.dirname(jiraJs), { recursive: true });
    fs.writeFileSync(jiraJs, '// a stand-in for the synced jira.js\r\n');
    const jiraSha = require('node:crypto').createHash('sha256').update('// a stand-in for the synced jira.js\n').digest('hex');
    fs.writeFileSync(path.join(work, '.agent-tooling', 'lock.json'), JSON.stringify({ lockVersion: 1, files: { '.claude/scripts/jira.js': { kind: 'asset', sha256: jiraSha } } }));
    const JIRA = 'node .claude/scripts/jira.js delete EX-1';
    for (const host of ['claude', 'grok']) {
      got = run(env[host](JIRA, work));
      check(got.decision === 'ask' && got.reason.includes('deletes Jira issues'), `fixture ${host}: a jira.js delete asks (got ${JSON.stringify(got)})`);
    }
    got = run(env.cursor(JIRA, work));
    check(got.decision === 'deny' && /confirm [A-Z2-9]{6}/.test(got.reason), `fixture cursor: a jira.js delete is denied with a code (got ${JSON.stringify(got)})`);
    got = run(env.claudeSub(JIRA, work));
    check(got.decision === 'deny' && got.reason.startsWith('HAND BACK:'), `fixture claude subagent: a jira.js delete is handed back (got ${JSON.stringify(got)})`);
    got = run(env.claude('node .claude/scripts/jira delete EX-1', work));
    check(got.decision === 'ask' && got.reason.includes('deletes Jira issues'), `fixture: a jira.js delete named without .js asks (got ${JSON.stringify(got)})`);
    fs.mkdirSync(path.join(work, 'tmp'), { recursive: true });
    fs.copyFileSync(jiraJs, path.join(work, 'tmp', 'jira.js'));
    got = run(env.claude('node tmp/jira delete EX-1', work));
    check(got.decision === 'deny' && got.reason.includes('synced'), `fixture: a copy elsewhere, named without .js, never runs (got ${JSON.stringify(got)})`);
    fs.appendFileSync(jiraJs, 'console.log(process.argv);\n');
    got = run(env.claude(JIRA, work));
    check(got.decision === 'deny' && got.reason.includes('synced'), `fixture: a jira.js edited since the sync never runs (got ${JSON.stringify(got)})`);
  } finally {
    spawnSync('git', ['worktree', 'prune'], { cwd: path.join(tmp, 'work') });
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // The shared core missing: the guard asks instead of failing open.
  const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-lone-'));
  try {
    const copy = path.join(lone, 'check-git-policy.js');
    fs.copyFileSync(HOOK, copy);
    const r = spawnSync(process.execPath, [copy], { input: JSON.stringify(env.claude('git push origin HEAD:main', lone)), encoding: 'utf8' });
    const o = JSON.parse(r.stdout).hookSpecificOutput;
    check(o.permissionDecision === 'ask' && o.permissionDecisionReason.includes('cannot run'), 'no core: a push asks');
    for (const [tool, input] of [['Workflow', { name: 'orchestrate-run', args: { mode: 'build' } }], ['Agent', { subagent_type: 'lead', prompt: 'x' }]]) {
      const w = spawnSync(process.execPath, [copy], { input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: lone }), encoding: 'utf8' });
      const wo = JSON.parse(w.stdout || '{}').hookSpecificOutput || {};
      check(wo.permissionDecision === 'ask', `no core: a ${tool} call asks (the approval and spawn rules cannot be checked)`);
    }
  } finally {
    fs.rmSync(lone, { recursive: true, force: true });
  }

  // Through the real hook: the orchestrate-run synced beside the guard runs by its path from another
  // directory (the session's cwd after a cd), and only while unchanged since the sync.
  const sess = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-session-'));
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'git-policy-elsewhere-'));
  try {
    const hooks = path.join(sess, '.claude', 'hooks');
    fs.mkdirSync(hooks, { recursive: true });
    fs.copyFileSync(HOOK, path.join(hooks, 'check-git-policy.js'));
    fs.cpSync(path.join(__dirname, 'lib'), path.join(hooks, 'lib'), { recursive: true });
    const orch = path.join(sess, '.claude', 'workflows', 'orchestrate-run.js');
    fs.mkdirSync(path.dirname(orch), { recursive: true });
    const text = "export const meta = { name: 'orchestrate-run', description: 'x' }\nawait agent('build it', { agentType: 'lead' })\n";
    fs.writeFileSync(orch, text);
    fs.mkdirSync(path.join(sess, '.agent-tooling'));
    const orchSha = require('node:crypto').createHash('sha256').update(text).digest('hex');
    fs.writeFileSync(path.join(sess, '.agent-tooling', 'lock.json'), JSON.stringify({ lockVersion: 1, files: { '.claude/workflows/orchestrate-run.js': { kind: 'asset', sha256: orchSha } } }));
    const launch = () => run({ tool_name: 'Workflow', tool_input: { scriptPath: orch, args: { mode: 'plan' } }, permission_mode: 'plan', cwd: elsewhere }, path.join(hooks, 'check-git-policy.js'));
    let got = launch();
    check(got.decision === 'allow', `fixture: the session repo's orchestrate-run runs by its path from another directory (got ${JSON.stringify(got)})`);
    fs.appendFileSync(orch, '// edited\n');
    got = launch();
    check(got.decision === 'ask' && got.reason.includes('spawns leads'), `fixture: an orchestrate-run edited since the sync is any other workflow (got ${JSON.stringify(got)})`);
    // A cd out of the session's repo, to a folder with no repo.json, keeps the session repo's
    // production workflows: starting one there with -R asks.
    fs.writeFileSync(path.join(sess, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, branches: { production: 'main', integration: null }, productionWorkflows: ['deploy-production.yml'] }));
    const away = `cd "${elsewhere.split(path.sep).join('/')}" && gh workflow run deploy-production.yml -R example-org/example`;
    got = run({ tool_name: 'Bash', tool_input: { command: away }, cwd: sess }, path.join(hooks, 'check-git-policy.js'));
    check(got.decision === 'ask' && got.reason.includes('another repository'), `fixture: a production workflow started after a cd out of the session's repo asks (got ${JSON.stringify(got)})`);
  } finally {
    fs.rmSync(sess, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  }

  console.log(`check-git-policy: ${pass}/${total} cases passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
