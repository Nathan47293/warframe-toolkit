#!/usr/bin/env node
// Tests for lib/gh-rest.js: a cloud session's `gh pr view/list/checks/close` and `gh repo view` answered
// from GitHub's REST API, in the shape `gh --json` prints (the merge guard and the review helper read
// those fields), through both runners; every call it cannot answer exactly goes to gh unchanged; and
// on a laptop nothing is wrapped. A fake gh stands in for GitHub: no network is used.
// Vendored by Marshal's sync.js; run directly or through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const rest = require('./lib/gh-rest.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const HEAD = 'a'.repeat(40);
const pr42 = {
  number: 42,
  title: 'Export',
  state: 'open',
  merged_at: null,
  draft: false,
  base: { ref: 'Dev', repo: { full_name: 'acme/app' } },
  head: { ref: 'wt/r/pr', sha: HEAD, repo: { full_name: 'acme/app' } },
  html_url: 'https://github.com/acme/app/pull/42',
  user: { login: 'dev1' },
  mergeable: true,
  mergeable_state: 'clean',
};
const fork = { ...pr42, number: 7, head: { ref: 'patch', sha: 'b'.repeat(40), repo: { full_name: 'someone/app' } }, user: { login: 'someone' }, mergeable: false, mergeable_state: 'dirty' };
const merged = { ...pr42, number: 5, state: 'closed', merged_at: '2026-11-01T10:00:00Z', head: { ...pr42.head, ref: 'wt/old/pr' }, mergeable: null, mergeable_state: 'unknown' };
const ROUTES = {
  'repos/{owner}/{repo}/pulls/42': pr42,
  'repos/acme/other/pulls/9': { ...pr42, number: 9, html_url: 'https://github.com/acme/other/pull/9' },
  'repos/{owner}/{repo}/pulls?state=all&per_page=30&head={owner}:{branch}': [pr42],
  'repos/{owner}/{repo}/pulls?state=all&per_page=30&head={owner}:wt%2Fr%2Fpr': [merged, pr42],
  'repos/{owner}/{repo}/pulls/42/reviews?per_page=100': [
    [
      { user: { login: 'coderabbitai[bot]' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-11-01T09:00:00Z' },
      { user: { login: 'coderabbitai[bot]' }, state: 'COMMENTED', submitted_at: '2026-11-01T10:00:00Z' },
      { user: { login: 'coderabbitai[bot]' }, state: 'APPROVED', submitted_at: '2026-11-01T11:00:00Z' },
      { user: { login: 'lead' }, state: 'APPROVED', submitted_at: '2026-11-01T11:30:00Z' },
    ],
  ],
  'repos/{owner}/{repo}/pulls/42/commits?per_page=100': [
    [
      { sha: 'c1', author: { login: 'dev1' }, commit: { author: { email: 'dev1@example.com', name: 'Dev One' }, message: 'feat: x\n\nCo-authored-by: Someone <someone@example.com>' } },
      { sha: 'c2', author: null, commit: { author: { email: 'dev1@example.com', name: 'Dev One' }, message: 'fix: y' } },
    ],
  ],
  [`repos/{owner}/{repo}/commits/${HEAD}/check-runs?per_page=100`]: [
    { total_count: 2, check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }, { name: 'lint', status: 'in_progress', conclusion: null }] },
    { total_count: 1, check_runs: [{ name: 'e2e', status: 'completed', conclusion: 'failure' }] },
  ],
  [`repos/{owner}/{repo}/commits/${HEAD}/status`]: { statuses: [{ context: 'CodeRabbit', state: 'success' }] },
  'repos/{owner}/{repo}/branches/Dev': { protection: { required_status_checks: { contexts: ['ci'], checks: [{ context: 'ci' }] } } },
  'repos/{owner}/{repo}/rules/branches/Dev': [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'deploy-preview' }] } }],
  'repos/{owner}/{repo}/pulls?state=open&per_page=100': [pr42, fork],
  'repos/{owner}/{repo}/pulls?state=open&per_page=100&base=Dev': [pr42],
  'repos/{owner}/{repo}/pulls?state=closed&per_page=100&head={owner}:wt%2Fold%2Fpr': [merged, { ...merged, number: 4, merged_at: null }],
  user: { login: 'dev1' },
  'repos/{owner}/{repo}': { full_name: 'acme/app' },
};

// A fake gh: `gh api [--paginate --slurp] [-X M] <path> [-f k=v]...` answered from ROUTES; any other
// call is recorded as passed through.
function fakeGh(log) {
  return (args) => {
    log.push(args.join(' '));
    if (args[0] !== 'api') return `passthrough:${args.join(' ')}`;
    const api = rest.parseApi(args.slice(1).filter((a) => a !== '--paginate' && a !== '--slurp'));
    const path = api.positional[0];
    if (api.method === 'POST' || api.method === 'PATCH') return '{}';
    if (!(path in ROUTES)) throw new Error(`HTTP 404: ${path}`);
    return JSON.stringify(ROUTES[path]);
  };
}
const CLOUD = { CLAUDE_CODE_REMOTE: 'true' };

(async () => {
  // ---- On a laptop, nothing is wrapped -----------------------------------------------------------------
  const plain = (args) => `gh:${args.join(' ')}`;
  check(rest.wrapAsync(plain, {}) === plain && rest.wrapSync(plain, { CLAUDE_CODE_REMOTE: '1' }) === plain, 'a laptop (no marker, or one that is not exactly true) keeps gh itself');

  // ---- gh pr view, as the merge guard asks it ----------------------------------------------------------
  const log = [];
  const gh = rest.wrapAsync(async (args) => fakeGh(log)(args), CLOUD);
  const GUARD = 'number,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,mergeable,mergeStateStatus,reviewDecision,url,commits,statusCheckRollup';
  const v = JSON.parse(await gh(['pr', 'view', '42', '--json', GUARD]));
  check(v.number === 42 && v.state === 'OPEN' && v.isDraft === false && v.baseRefName === 'Dev' && v.headRefName === 'wt/r/pr' && v.headRefOid === HEAD && v.isCrossRepository === false, `pr view: the PR's own fields (${JSON.stringify(v)})`);
  check(v.mergeable === 'MERGEABLE' && v.mergeStateStatus === 'CLEAN' && v.url === pr42.html_url, 'pr view: mergeability and merge state as GraphQL spells them');
  check(v.reviewDecision === 'APPROVED', `pr view: each reviewer's latest verdict decides (CodeRabbit's request was followed by its approval) (${v.reviewDecision})`);
  check(v.commits.length === 2 && v.commits[0].authors[0].login === 'dev1' && v.commits[0].authors[0].email === 'dev1@example.com' && /Co-authored-by: Someone/.test(v.commits[0].messageBody) && v.commits[1].authors[0].login === '', 'pr view: every commit, its author and its whole message (the guard scans the trailers)');
  check(v.statusCheckRollup.map((c) => `${c.name || c.context}:${c.conclusion !== undefined ? c.conclusion : c.state}`).join() === 'ci:SUCCESS,lint:,e2e:FAILURE,CodeRabbit:SUCCESS', `pr view: every check run (every page) and status, upper-cased (${JSON.stringify(v.statusCheckRollup)})`);
  check(!log.some((l) => /graphql|^pr /.test(l)), 'pr view: no GraphQL and no gh pr call reached gh');
  const asks = (decision) => rest.decisionOf(decision);
  check(asks([{ user: { login: 'a' }, state: 'APPROVED', submitted_at: '1' }, { user: { login: 'b' }, state: 'CHANGES_REQUESTED', submitted_at: '2' }]) === 'CHANGES_REQUESTED' && asks([]) === '' && asks([{ user: { login: 'a' }, state: 'COMMENTED', submitted_at: '1' }]) === '', 'reviewDecision: changes requested wins; no verdict is none (REST cannot say a required approval is missing)');

  // Other selectors: the current branch, a branch, a URL in another repository.
  check(JSON.parse(await gh(['pr', 'view', '--json', 'number,headRefOid'])).number === 42, 'pr view: no selector reads the current branch');
  check(JSON.parse(await gh(['pr', 'view', 'wt/r/pr', '--json', 'number,state'])).state === 'OPEN', "pr view: a branch's open PR before its merged one");
  check(JSON.parse(await gh(['pr', 'view', 'https://github.com/acme/other/pull/9', '--json', 'url'])).url.includes('acme/other'), 'pr view: a URL reads that repository');
  const forkView = JSON.parse(await (rest.wrapAsync(async (args) => (args.includes('repos/{owner}/{repo}/pulls/7') ? JSON.stringify(fork) : fakeGh([])(args)), CLOUD))(['pr', 'view', '7', '--json', 'isCrossRepository,mergeable,mergeStateStatus']));
  check(forkView.isCrossRepository === true && forkView.mergeable === 'CONFLICTING' && forkView.mergeStateStatus === 'DIRTY', 'pr view: a fork, a conflict');

  // ---- gh pr list --------------------------------------------------------------------------------------
  const open = JSON.parse(await gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,baseRefName,headRefName']));
  check(open.length === 2 && open[0].headRefName === 'wt/r/pr' && open[1].baseRefName === 'Dev', `pr list: the open PRs, in the asked fields (${JSON.stringify(open)})`);
  check(log.some((l) => l.startsWith('api --paginate --slurp repos/{owner}/{repo}/pulls?state=open')), 'pr list: a limit past one page paginates');
  check(JSON.parse(await gh(['pr', 'list', '--state', 'open', '--base', 'Dev', '--json', 'number', '--limit', '5'])).map((p) => p.number).join() === '42', 'pr list: by base');
  check(JSON.stringify(JSON.parse(await gh(['pr', 'list', '--head', 'wt/old/pr', '--state', 'merged', '--json', 'headRefOid,baseRefName', '--limit', '20']))) === JSON.stringify([{ headRefOid: HEAD, baseRefName: 'Dev' }]), 'pr list: merged means closed with a merge time');
  check(JSON.parse(await gh(['pr', 'list', '--author', '@me', '--state', 'open', '--json', 'number,isCrossRepository', '--limit', '100'])).map((p) => p.number).join() === '42', 'pr list: --author @me is the gh login');

  // ---- gh pr checks, as the ready gate asks it ------------------------------------------------------------
  const checks = JSON.parse(await gh(['pr', 'checks', '42', '--json', 'name,state,bucket']));
  check(checks.map((c) => `${c.name}:${c.bucket}`).join() === 'ci:pass,lint:pending,e2e:fail,CodeRabbit:pass', `pr checks: every check, in gh's buckets (${JSON.stringify(checks)})`);
  const required = JSON.parse(await gh(['pr', 'checks', '42', '--required', '--json', 'name']));
  check(required.map((c) => c.name).join() === 'ci,deploy-preview', `pr checks --required: the base's branch protection and rulesets (${JSON.stringify(required)})`);
  check(rest.runBucket({ status: 'completed', conclusion: 'skipped' }) === 'skipping' && rest.runBucket({ status: 'completed', conclusion: 'cancelled' }) === 'cancel' && rest.runBucket({ status: 'queued' }) === 'pending', 'buckets: skipped, cancelled, queued');

  // ---- gh pr close, gh repo view ------------------------------------------------------------------------
  log.length = 0;
  check((await gh(['pr', 'close', '42', '--comment', 'superseded'])) === '' && log.some((l) => l === 'api -X POST repos/{owner}/{repo}/issues/42/comments -f body=superseded') && log.some((l) => l === 'api -X PATCH repos/{owner}/{repo}/pulls/42 -f state=closed'), `pr close: the comment, then the close (${JSON.stringify(log)})`);
  check((await gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])) === 'acme/app' && JSON.parse(await gh(['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner === 'acme/app', 'repo view: the repository\'s name');

  // ---- What it cannot answer exactly goes to gh, unchanged ------------------------------------------------
  for (const args of [['pr', 'view', '42', '--json', 'number', '--jq', '.number'], ['pr', 'view', '42', '--json', 'number,labels'].slice(0, 0).concat(['pr', 'merge', '42', '--merge']), ['api', 'user'], ['pr', 'close', '42', '--delete-branch'], ['pr', 'list', '--json', 'labels']]) {
    const out = await gh(args);
    check(out === `passthrough:${args.join(' ')}` || (args[0] === 'api' && JSON.parse(out).login === 'dev1'), `passed through unchanged: gh ${args.join(' ')} (${out})`);
  }
  let failed = '';
  try {
    await gh(['pr', 'view', '42', '--json', 'number,labels']);
  } catch (e) {
    failed = e.message;
  }
  check(/no source for the field labels/.test(failed), 'a field REST has no source for fails, never answers wrong');
  failed = '';
  try {
    await gh(['pr', 'view', 'no-such-branch', '--json', 'number']);
  } catch (e) {
    failed = e.message;
  }
  check(failed !== '', 'a branch with no PR fails as gh does');

  // ---- The sync runner gives the same answers (worktree.js) ----------------------------------------------
  const sync = rest.wrapSync(fakeGh([]), CLOUD);
  check(sync(['pr', 'view', '42', '--json', GUARD]) === (await gh(['pr', 'view', '42', '--json', GUARD])), 'the sync runner answers as the async one');
  check(JSON.parse(sync(['pr', 'list', '--head', 'wt/old/pr', '--state', 'merged', '--json', 'headRefOid,baseRefName', '--limit', '20'])).length === 1, 'the sync runner: pr list');

  // ---- parseApi and the REST forms -------------------------------------------------------------------------
  const api = rest.parseApi(['-iXPUT', 'repos/o/r/pulls/1/merge', '--field=sha=abc', '-f', 'merge_method=merge']);
  check(api.method === 'PUT' && rest.fieldsOf(api).sha === 'abc' && rest.fieldsOf(api).merge_method === 'merge', 'parseApi: a clustered method and both field spellings');
  check(rest.methodOf(rest.parseApi(['repos/o/r/pulls', '-f', 'head=x'])) === 'POST' && rest.methodOf(rest.parseApi(['repos/o/r/pulls'])) === 'GET', 'methodOf: fields imply POST');
  check(JSON.stringify(rest.pullsEndpoint('repos/{owner}/{repo}/pulls')) === JSON.stringify({ owner: '{owner}', repo: '{repo}', rest: '', host: null }) && rest.pullsEndpoint('/repos/o/r/pulls/12/merge').rest === '/12/merge' && rest.pullsEndpoint('https://api.github.com/repos/o/r/pulls/').rest === '' && rest.pullsEndpoint('repos/o/r/issues/1') === null, 'pullsEndpoint: the collection, a merge, a full URL, and not an issue');
  // The host a call goes to: gh's --hostname, or a full URL's. github.com is no other host.
  const hostOf = (args) => {
    const a = rest.parseApi(args);
    return rest.otherHost(a, rest.pullsEndpoint(a.positional[0]));
  };
  check(hostOf(['--hostname', 'ghe.example', 'repos/o/r/pulls/1/merge']) === 'ghe.example' && hostOf(['--hostname=ghe.example', 'repos/o/r/pulls']) === 'ghe.example', 'otherHost: --hostname, in both spellings');
  check(hostOf(['https://ghe.example/api/v3/repos/o/r/pulls/1/merge']) === 'ghe.example', "otherHost: a full URL's host");
  check(hostOf(['repos/o/r/pulls/1/merge']) === null && hostOf(['--hostname', 'github.com', 'repos/o/r/pulls']) === null && hostOf(['https://api.github.com/repos/o/r/pulls']) === null, 'otherHost: github.com, named or not, is none');

  console.log(`gh-rest: ${pass}/${total} cases passed`);
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
