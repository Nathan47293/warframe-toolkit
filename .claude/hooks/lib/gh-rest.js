'use strict';
// GitHub without GraphQL, for a Claude Code cloud session. Vendored by Marshal's sync.js; change it
// upstream, never in a consumer repo.
//
// A cloud session reaches GitHub through a proxy that refuses the GraphQL API ("GitHub GraphQL is not
// available from Claude Code sessions"), so every `gh pr ...` subcommand fails there while `gh api` (REST)
// works. The guards, the review helper and worktree.js read PRs with `gh pr view/list/checks` (and close
// one with `gh pr close`); in a cloud session their gh runner is wrapped here, and those calls are
// answered from the REST API in the same JSON shape `gh --json` prints, field by field. Every other call
// goes to gh unchanged. On a laptop nothing is wrapped.
//
// What REST cannot say, and how it is read (each on the safe side):
//   - reviewDecision: there is no REST field. It is CHANGES_REQUESTED when a reviewer's latest verdict
//     asks for changes, APPROVED when one approves and none asks, else empty. A required approval still
//     missing therefore shows only as GitHub's merge state BLOCKED (the merge guard denies it, and the
//     ready gate reports a branch rule), not as "awaiting approval".
//   - mergeStateStatus: REST's mergeable_state, upper-cased (clean, dirty, unstable, blocked, behind,
//     has_hooks, unknown, draft are the same states).
//   - commits: their author as REST gives it (login, email, name) and the whole message, which the merge
//     guard scans for Co-authored-by trailers.
//   - review threads: GraphQL only (resolved or not). Not translated: the review helper reads them as
//     unknown in a cloud session (coderabbit-prompt.js).
// A call it cannot translate exactly (a --jq or --template, a field REST has no source for) is passed
// to gh unchanged, where it fails: never an answer that is quietly wrong.
//
// parseApi (gh api's options) lives here, shared by the git-policy guard and the PR guard, so the two
// read a REST call the same way.

const { execFileSync } = require('node:child_process');

const { isCloud } = require('./guard-core.js');

// gh api's options, read as gh's flag library reads them: `--name value` or `--name=value`, and a
// short flag alone, with its value attached (`-XPUT`, `-X=PUT`), or after `-i`, its one boolean
// shorthand, in a cluster (`-iXPUT`). Reading only the separated spellings let `--field=base=main`,
// which makes the call a POST, pass as a GET.
const API_LONG_VALUE = new Set(['--method', '--field', '--raw-field', '--header', '--preview', '--jq', '--template', '--input', '--hostname', '--cache']);
const API_SHORT_VALUE = { X: '--method', F: '--field', f: '--raw-field', H: '--header', p: '--preview', q: '--jq', t: '--template' };
function parseApi(args) {
  const r = { method: null, fields: [], input: null, hostname: null, positional: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => (i + 1 < args.length ? args[++i] : '');
    let name;
    let value;
    if (a === '--') {
      r.positional.push(...args.slice(i + 1));
      break;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      name = eq === -1 ? a : a.slice(0, eq);
      if (eq !== -1) value = a.slice(eq + 1);
      else if (API_LONG_VALUE.has(name)) value = next();
      else continue; // a boolean option
    } else if (/^-[A-Za-z]/.test(a)) {
      const m = /^-i*([A-Za-z])([\s\S]*)$/.exec(a);
      name = API_SHORT_VALUE[m[1]];
      if (!name) continue; // -i itself, or a flag gh refuses
      value = m[2] ? m[2].replace(/^=/, '') : next();
    } else {
      r.positional.push(a);
      continue;
    }
    if (name === '--method') r.method = value.toUpperCase();
    else if (name === '--field' || name === '--raw-field') r.fields.push(value);
    else if (name === '--input') r.input = value;
    else if (name === '--hostname') r.hostname = value;
  }
  return r;
}

// The fields of a parsed call as { key: value } (the first `=` splits; a key given twice keeps the last),
// and the method gh sends: the one named, else POST once a field or an input is given, else GET.
function fieldsOf(api) {
  const out = {};
  for (const f of api.fields) {
    const i = f.indexOf('=');
    if (i > 0) out[f.slice(0, i)] = f.slice(i + 1);
  }
  return out;
}
const methodOf = (api) => api.method || (api.fields.length || api.input !== null ? 'POST' : 'GET');

// A REST endpoint on one repository's PRs: { owner, repo, rest, host } ({owner}/{repo} placeholders kept
// as written; `host` is a full URL's, else null), or null. `rest` is what follows `pulls` ('' for the
// collection, '/12/merge', ...).
function pullsEndpoint(endpoint) {
  const m = /^(?:https?:\/\/([^/\s]+))?\/?(?:api\/v3\/)?repos\/([^/\s?#]+)\/([^/\s?#]+)\/pulls(\/[^?#\s]*)?\/?(?:[?#].*)?$/i.exec(String(endpoint || ''));
  return m ? { owner: m[2], repo: m[3], rest: (m[4] || '').replace(/\/+$/, ''), host: m[1] || null } : null;
}

// The host a REST call goes to when it is not GitHub's own (gh's --hostname, or a full URL's host),
// else null. The guards judge github.com only.
function otherHost(api, pulls) {
  if (api.hostname && !/^github\.com$/i.test(api.hostname)) return api.hostname;
  if (pulls && pulls.host && !/^api\.github\.com$/i.test(pulls.host)) return pulls.host;
  return null;
}

// ---- Translating gh pr ... ------------------------------------------------------------------------------
// Each translation is a generator: it yields the REST calls it needs ({ path, paginate, method, fields })
// and returns gh's output text. One generator serves both runners: async (the guards, the review helper)
// and sync (worktree.js).

const upper = (s) => String(s || '').toUpperCase();
const VERDICTS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

// The options of a gh subcommand: positional words, and each --name value (short forms mapped).
function options(words, short = {}) {
  const out = { positional: [], opts: {} };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq === -1 ? w.slice(2) : w.slice(2, eq);
      if (eq !== -1) out.opts[name] = w.slice(eq + 1);
      else if (['required', 'web', 'draft', 'merge', 'squash', 'rebase'].includes(name)) out.opts[name] = true;
      else out.opts[name] = words[++i] === undefined ? '' : words[i];
    } else if (/^-[A-Za-z]$/.test(w) && short[w[1]]) out.opts[short[w[1]]] = words[++i] === undefined ? '' : words[i];
    else out.positional.push(w);
  }
  return out;
}

// The repository a gh call names (--repo / -R, or the PR URL), as a REST prefix: `repos/<o>/<r>`, or the
// placeholders gh fills from the current checkout (or GH_REPO).
function repoPrefix(opts, selector) {
  const url = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i.exec(selector || '');
  if (url) return { prefix: `repos/${url[1]}/${url[2]}`, owner: url[1], number: url[3] };
  const named = String(opts.repo || '').replace(/^https?:\/\/(?:www\.)?github\.com\//i, '').replace(/\.git$/, '');
  const m = /^([^/\s]+)\/([^/\s]+)$/.exec(named);
  return m ? { prefix: `repos/${m[1]}/${m[2]}`, owner: m[1], number: null } : { prefix: 'repos/{owner}/{repo}', owner: '{owner}', number: null };
}

// The PR a selector names: { pr (the REST object), prefix }.
function* findPr(selector, opts) {
  const where = repoPrefix(opts, selector);
  const number = where.number || (/^#?(\d+)$/.exec(selector || '') || [])[1];
  if (number) return { pr: yield { path: `${where.prefix}/pulls/${number}` }, prefix: where.prefix };
  // A branch (or none: the current one, gh's {branch} placeholder): its newest PR.
  const branch = selector || '{branch}';
  const list = yield { path: `${where.prefix}/pulls?state=all&per_page=30&head=${where.owner}:${encodeURIComponent(branch).replace(/%7B/gi, '{').replace(/%7D/gi, '}')}` };
  const open = (list || []).find((p) => p.state === 'open') || (list || [])[0];
  if (!open) throw new Error(`no pull requests found for branch "${branch}"`);
  return { pr: open, prefix: where.prefix };
}

// The fields `gh pr view/list --json` prints, from a REST PR and what else was read for it.
const SIMPLE = {
  number: (pr) => pr.number,
  title: (pr) => pr.title,
  state: (pr) => (pr.merged_at ? 'MERGED' : upper(pr.state)),
  isDraft: (pr) => Boolean(pr.draft),
  baseRefName: (pr) => pr.base && pr.base.ref,
  headRefName: (pr) => pr.head && pr.head.ref,
  headRefOid: (pr) => pr.head && pr.head.sha,
  isCrossRepository: (pr) => !(pr.head && pr.head.repo && pr.base && pr.base.repo && pr.head.repo.full_name === pr.base.repo.full_name),
  url: (pr) => pr.html_url,
  mergedAt: (pr) => pr.merged_at || null,
  author: (pr) => ({ login: (pr.user && pr.user.login) || '' }),
};
const DETAIL = new Set(['mergeable', 'mergeStateStatus', 'reviewDecision', 'commits', 'statusCheckRollup']);

function decisionOf(reviews) {
  const latest = new Map();
  for (const r of [...(reviews || [])].sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at))) {
    if (r && r.user && VERDICTS.has(r.state)) latest.set(r.user.login, r.state);
  }
  const states = [...latest.values()];
  return states.includes('CHANGES_REQUESTED') ? 'CHANGES_REQUESTED' : states.includes('APPROVED') ? 'APPROVED' : '';
}

// A check run or a commit status as `gh pr checks --json name,state,bucket` reads it, and as GraphQL's
// statusCheckRollup does.
function runBucket(run) {
  if (run.status && run.status !== 'completed') return 'pending';
  const c = String(run.conclusion || '').toLowerCase();
  if (c === 'success') return 'pass';
  if (c === 'skipped' || c === 'neutral') return 'skipping';
  if (c === 'cancelled') return 'cancel';
  if (['failure', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(c)) return 'fail';
  return 'pending';
}
function statusBucket(s) {
  const st = String(s.state || '').toLowerCase();
  return st === 'success' ? 'pass' : st === 'failure' || st === 'error' ? 'fail' : 'pending';
}

function* checksOf(prefix, sha) {
  const runs = yield { path: `${prefix}/commits/${sha}/check-runs?per_page=100`, paginate: true, key: 'check_runs' };
  let combined = { statuses: [] };
  try {
    combined = (yield { path: `${prefix}/commits/${sha}/status` }) || combined;
  } catch {
    // no statuses
  }
  return { runs: runs || [], statuses: combined.statuses || [] };
}

function* viewFields(pr, prefix, fields) {
  const out = {};
  const need = new Set(fields);
  let detail = pr;
  if ([...need].some((f) => f === 'mergeable' || f === 'mergeStateStatus') && pr.mergeable === undefined) detail = yield { path: `${prefix}/pulls/${pr.number}` };
  for (const f of fields) {
    if (SIMPLE[f]) out[f] = SIMPLE[f](detail);
    else if (f === 'mergeable') out[f] = detail.mergeable === true ? 'MERGEABLE' : detail.mergeable === false ? 'CONFLICTING' : 'UNKNOWN';
    else if (f === 'mergeStateStatus') out[f] = upper(detail.mergeable_state || 'unknown');
    else if (!DETAIL.has(f)) throw new Error(`the REST translation has no source for the field ${f}`);
  }
  if (need.has('reviewDecision')) out.reviewDecision = decisionOf(yield { path: `${prefix}/pulls/${pr.number}/reviews?per_page=100`, paginate: true });
  if (need.has('commits')) {
    const commits = yield { path: `${prefix}/pulls/${pr.number}/commits?per_page=100`, paginate: true };
    out.commits = (commits || []).map((c) => ({
      oid: c.sha,
      authors: [{ login: (c.author && c.author.login) || '', email: (c.commit && c.commit.author && c.commit.author.email) || '', name: (c.commit && c.commit.author && c.commit.author.name) || '' }],
      messageBody: (c.commit && c.commit.message) || '',
    }));
  }
  if (need.has('statusCheckRollup')) {
    const { runs, statuses } = yield* checksOf(prefix, pr.head.sha);
    out.statusCheckRollup = [
      ...runs.map((r) => ({ __typename: 'CheckRun', name: r.name, status: upper(r.status), conclusion: upper(r.conclusion) })),
      ...statuses.map((s) => ({ __typename: 'StatusContext', context: s.context, state: upper(s.state) })),
    ];
  }
  return out;
}

function* prView(words) {
  const { positional, opts } = options(words, { R: 'repo' });
  if (opts.jq !== undefined || opts.template !== undefined || opts.json === undefined || positional.length > 1) return null;
  const { pr, prefix } = yield* findPr(positional[0], opts);
  return JSON.stringify(yield* viewFields(pr, prefix, String(opts.json).split(',').filter(Boolean)));
}

function* prList(words) {
  const { positional, opts } = options(words, { R: 'repo', H: 'head', B: 'base', A: 'author', s: 'state', L: 'limit' });
  if (positional.length || opts.jq !== undefined || opts.template !== undefined || opts.json === undefined || opts.search !== undefined || opts.label !== undefined) return null;
  const fields = String(opts.json).split(',').filter(Boolean);
  if (fields.some((f) => !SIMPLE[f])) return null;
  const where = repoPrefix(opts, '');
  const state = String(opts.state || 'open').toLowerCase();
  const limit = Math.max(1, Number(opts.limit) || 30);
  const q = [`state=${state === 'merged' ? 'closed' : state}`, 'per_page=100'];
  if (opts.base) q.push(`base=${encodeURIComponent(opts.base)}`);
  if (opts.head) q.push(`head=${where.owner}:${encodeURIComponent(opts.head)}`);
  let list = (yield { path: `${where.prefix}/pulls?${q.join('&')}`, paginate: limit > 100 }) || [];
  if (state === 'merged') list = list.filter((p) => p.merged_at);
  if (opts.author) {
    const who = opts.author === '@me' ? (yield { path: 'user' }).login : opts.author;
    list = list.filter((p) => p.user && String(p.user.login).toLowerCase() === String(who).toLowerCase());
  }
  return JSON.stringify(list.slice(0, limit).map((p) => Object.fromEntries(fields.map((f) => [f, SIMPLE[f](p)]))));
}

function* prChecks(words) {
  const { positional, opts } = options(words, { R: 'repo' });
  if (opts.jq !== undefined || opts.template !== undefined || opts.json === undefined || positional.length > 1) return null;
  const fields = String(opts.json).split(',').filter(Boolean);
  if (fields.some((f) => !['name', 'state', 'bucket'].includes(f))) return null;
  const { pr, prefix } = yield* findPr(positional[0], opts);
  const { runs, statuses } = yield* checksOf(prefix, pr.head.sha);
  let rows = [
    ...runs.map((r) => ({ name: r.name, state: r.status === 'completed' ? upper(r.conclusion) : upper(r.status), bucket: runBucket(r) })),
    ...statuses.map((s) => ({ name: s.context, state: upper(s.state), bucket: statusBucket(s) })),
  ];
  if (opts.required) {
    // The base's required checks: classic branch protection (readable with read access) and rulesets.
    const required = new Set();
    try {
      const b = yield { path: `${prefix}/branches/${encodeURIComponent(pr.base.ref)}` };
      const rsc = (b && b.protection && b.protection.required_status_checks) || {};
      for (const c of rsc.contexts || []) required.add(c);
      for (const c of rsc.checks || []) if (c && c.context) required.add(c.context);
    } catch {
      // no protection to read
    }
    try {
      const rules = yield { path: `${prefix}/rules/branches/${encodeURIComponent(pr.base.ref)}` };
      for (const r of rules || []) if (r && r.type === 'required_status_checks') for (const c of (r.parameters && r.parameters.required_status_checks) || []) if (c && c.context) required.add(c.context);
    } catch {
      // no rulesets
    }
    rows = [...required].map((name) => rows.find((r) => r.name === name) || { name, state: 'EXPECTED', bucket: 'pending' });
  }
  return JSON.stringify(rows.map((r) => Object.fromEntries(fields.map((f) => [f, r[f]]))));
}

function* prClose(words) {
  const { positional, opts } = options(words, { R: 'repo', c: 'comment' });
  if (positional.length !== 1 || opts['delete-branch'] !== undefined) return null;
  const { pr, prefix } = yield* findPr(positional[0], opts);
  if (opts.comment) yield { path: `${prefix}/issues/${pr.number}/comments`, method: 'POST', fields: [`body=${opts.comment}`] };
  yield { path: `${prefix}/pulls/${pr.number}`, method: 'PATCH', fields: ['state=closed'] };
  return '';
}

function* repoView(words) {
  const { positional, opts } = options(words);
  if (positional.length || opts.json !== 'nameWithOwner') return null;
  const repo = yield { path: 'repos/{owner}/{repo}' };
  if (opts.jq === '.nameWithOwner') return repo.full_name;
  if (opts.jq !== undefined || opts.template !== undefined) return null;
  return JSON.stringify({ nameWithOwner: repo.full_name });
}

// The translation for a gh call (its words after `gh`), or null when it goes to gh unchanged.
function translation(args) {
  const [a, b, ...rest] = args;
  if (a === 'pr' && b === 'view') return prView(rest);
  if (a === 'pr' && b === 'list') return prList(rest);
  if (a === 'pr' && b === 'checks') return prChecks(rest);
  if (a === 'pr' && b === 'close') return prClose(rest);
  if (a === 'repo' && b === 'view') return repoView(rest);
  return null;
}

// One REST request as gh arguments, and its answer as data (a paginated list flattened).
function requestArgs(req) {
  return ['api', ...(req.paginate ? ['--paginate', '--slurp'] : []), ...(req.method ? ['-X', req.method] : []), req.path, ...(req.fields || []).flatMap((f) => ['-f', f])];
}
function parseAnswer(req, text) {
  if (!String(text).trim()) return null;
  const data = JSON.parse(text);
  if (!req.paginate) return data;
  return (Array.isArray(data) ? data : [data]).flatMap((page) => (req.key ? (page && page[req.key]) || [] : page || []));
}

// The two runners. A generator that returns null declines: the call goes to gh as it is.
async function runAsync(args, gh) {
  const gen = translation(args);
  if (!gen) return gh(args);
  let step = gen.next();
  while (!step.done) {
    let answer;
    let failure = null;
    try {
      answer = parseAnswer(step.value, await gh(requestArgs(step.value)));
    } catch (e) {
      failure = e;
    }
    step = failure ? gen.throw(failure) : gen.next(answer);
  }
  return step.value === null ? gh(args) : step.value;
}
function runSync(args, gh) {
  const gen = translation(args);
  if (!gen) return gh(args);
  let step = gen.next();
  while (!step.done) {
    let answer;
    let failure = null;
    try {
      answer = parseAnswer(step.value, gh(requestArgs(step.value)));
    } catch (e) {
      failure = e;
    }
    step = failure ? gen.throw(failure) : gen.next(answer);
  }
  return step.value === null ? gh(args) : step.value;
}

// A gh runner (its arguments after `gh`), wrapped in a cloud session; on a laptop, itself.
const wrapAsync = (gh, env = process.env) => (isCloud(env) ? (args) => runAsync(args, gh) : gh);
const wrapSync = (gh, env = process.env) => (isCloud(env) ? (args) => runSync(args, gh) : gh);

// A plain gh runner, for the callers that have none of their own.
const ghSync = (cwd) => (args) => execFileSync('gh', args, { cwd, encoding: 'utf8', timeout: 30000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

module.exports = { isCloud, parseApi, fieldsOf, methodOf, pullsEndpoint, otherHost, translation, runAsync, runSync, wrapAsync, wrapSync, ghSync, decisionOf, runBucket, API_LONG_VALUE, API_SHORT_VALUE };
