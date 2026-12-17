#!/usr/bin/env node
// CodeRabbit review-loop helper. Vendored by Marshal's sync.js; change it upstream.
//
// Fetches the CURRENT round of CodeRabbit's machine-readable audit prompts for a PR and reports
// whether it is new/unchanged/clean vs. the last round processed, so the loop ingests ONLY the
// fresh copybox each round. Handles both shapes CodeRabbit emits: one consolidated "Prompt for all
// review comments with AI Agents" box, or per-finding "Prompt for AI Agents" blocks.
//
// Usage (from the repo root; needs an authenticated `gh`):
//   node .claude/scripts/coderabbit-prompt.js <pr>                         # report (no state write)
//   node .claude/scripts/coderabbit-prompt.js <pr> --state                 # ONLY the state word (poll loop)
//   node .claude/scripts/coderabbit-prompt.js <pr> --wait [--max <s>]      # poll until actionable, then
//        print ONE state word: new | blocked | clean | timeout | error (it waits through a short
//        rate-limit cooldown). Any tool, any shell; default max 900 s. Then run the plain report.
//   node .claude/scripts/coderabbit-prompt.js <pr> --commit <reviewId> <hash>   # mark the round processed
//        (both REQUIRED: the reviewId and the 16-hex audit hash from the report, not a commit SHA;
//         the commit is refused if either is missing or a newer review has arrived)
//   node .claude/scripts/coderabbit-prompt.js <pr> --merge-ready <sha>     # is the loop DONE on <sha>?
//   node .claude/scripts/coderabbit-prompt.js <pr> --ready [--wait [--max <s>]]   # may the PR be CALLED ready?
//        (also spelled `ready <pr>`) The gate before any "ready" or "for you to merge": every
//        check green on the head (required or not), the loop done (as --merge-ready), mergeable.
//        READY prints the exact merge line
//        the agent runs, always with --repo <owner/name>; AWAITING APPROVAL (everything else ready, a
//        required review missing) prints only the PR's link, for the developer, and no merge line;
//        otherwise each missing item, as wait or fix. Exit 0 only when READY. --wait polls until READY,
//        until something is left to fix, or the limit (default 900 s).
//   node .claude/scripts/coderabbit-prompt.js <pr> --threads               # the open review threads
//   node .claude/scripts/coderabbit-prompt.js <pr> --skip <comment id> "<reason>"
//        skip a finding: reply to its thread with the reason, then resolve the thread. Every finding
//        left unfixed gets this in the same round: an open CodeRabbit thread keeps the PR at
//        CHANGES_REQUESTED, which blocks a human's merge too.
//   node .claude/scripts/coderabbit-prompt.js <pr> --resolve <comment id>
//        a fixed finding: resolve its thread once the fix is pushed, with no reply (the fix answers it).
//        Refused while the PR head is still the commit the finding was made on and its thread is not
//        outdated: nothing can have fixed it yet (a finding that needs no change goes through --skip).
//   node .claude/scripts/coderabbit-prompt.js <pr> --reset                 # clear stored state
// Every mode takes `--repo <owner/name>` to work on another repository's PR from this folder.
//
// In a Claude Code cloud session (CLAUDE_CODE_REMOTE=true) GitHub's GraphQL is closed: the PR reads go
// over REST (hooks/lib/gh-rest.js), and the review threads come from REST's review comments: none means
// no thread; any means their resolution is unknown (kind `unverified`: not ready, and the merge guard
// asks the developer to check the PR page). There --skip replies but cannot resolve (it names the thread
// to resolve on the PR page), and --resolve is refused.
//
// `state` is one of:
//   pending       no CodeRabbit review yet, and CodeRabbit has not finished with the head; keep
//                 waiting (a clean first round posts no review: once the head is ready, it is clean)
//   new           an unprocessed actionable round -> audit it (wins even when the check is green)
//   unchanged     the latest round is processed but CodeRabbit is still (re)reviewing; keep waiting
//   rate-limited  CodeRabbit has not reviewed the head because of its review allowance, and the
//                 cooldown is 10 minutes or less (or has no ETA) and was reported under 10 minutes ago.
//                 The check can read green regardless, and it does not auto-resume. Wait it out, then
//                 retrigger ONLY with a real push that carries a fix, after `retriggerAfter`. NEVER post
//                 `@coderabbitai review`: it is billed per reviewed file. A longer cooldown, or a head
//                 still unreviewed 10 minutes after the limit was reported, waives the review: the head
//                 then reads clean (or blocked by what is left) with `reviewWaived`.
//   blocked       CodeRabbit is done but the loop is not: `reasons` says what is open (unresolved
//                 threads, outside-diff findings on the head, a human's requested changes)
//   clean         `--merge-ready` holds on the head. Confirm with one settle re-poll.
//
// `--merge-ready <sha>` is stateless and is what the merge guard asks. Ready means ALL of:
//   1. <sha> is the PR head;
//   2. CodeRabbit's commit STATUS on <sha> reads "Review completed" (the status description is the
//      only place a rate limit always shows, and the check rollup drops it);
//   3. the summary comment's coverage marker (`final_review_risk_coverage.coveredCommitId`, or the
//      "between <a> and <b>" line when the marker is absent) reaches <sha>;
//   4. no CodeRabbit review ON <sha> carries an "Outside diff range" block (those findings live only
//      in a review body, which per-comment scraping misses: the e3b0c442 empty-hash false clean). A
//      clean round posts no new review, so reviews on older commits are ignored, never counted;
//   5. no unresolved review thread;
//   6. no reviewer's latest verdict is CHANGES_REQUESTED: their latest APPROVED, CHANGES_REQUESTED or
//      DISMISSED review on any commit, CodeRabbit included, as GitHub reads it (COMMENTED is no verdict).
// A head rate limited past the fair-use line (see cooldownOnHead) waives CodeRabbit's review: items 2
// and 3 and CodeRabbit's own verdict in 6, reported as `reviewWaived`. Nothing else is ever waived.

'use strict';

const { execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BOT = 'coderabbitai[bot]';
// The review states that are a verdict; a COMMENTED review is none.
const VERDICTS = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);
const EMPTY_HASH = crypto.createHash('sha256').update('').digest('hex').slice(0, 16);
const RATE_LIMIT_STALE_SLOP_MS = 10 * 60 * 1000;

// The gh runner a cloud session needs: its `gh pr view/checks` and `gh repo view` answered over REST
// (hooks/lib/gh-rest.js); anywhere else, gh itself.
function cloudGh(gh, env = process.env) {
  try {
    return require('../hooks/lib/gh-rest.js').wrapAsync(gh, env);
  } catch {
    return gh;
  }
}
const inCloud = (env = process.env) => env.CLAUDE_CODE_REMOTE === 'true';

function ghRaw(args) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(String(stderr || err.message || err).trim().slice(0, 300)), { stdout }));
      else resolve(stdout);
    });
  });
}

// --slurp returns ONE JSON array whose elements are each page's array. Bare --paginate concatenates
// page arrays with no separator, and splitting that by regex once dropped whole rounds whenever a
// review body contained ']'.
async function ghList(gh, apiPath) {
  const out = await gh(['api', '--paginate', '--slurp', apiPath, '-H', 'Accept: application/vnd.github+json']);
  const pages = JSON.parse(out);
  return Array.isArray(pages) ? pages.flat() : [];
}

// Every agent-prompt block in a markdown body (consolidated and per-finding).
// CodeRabbit puts outside-diff comments (the ones GitHub will not take inline) in a BLOCKQUOTE in the
// review body, `> ` on every line, prompt blocks included. Un-quote first, or none of them is ever
// found: that is how rounds with outside-diff findings read as empty (hash e3b0c442) and were missed.
function unquote(body) {
  return String(body || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.replace(/^(?:>[ \t]?)+/, ''))
    .join('\n');
}

// Every agent-prompt block, under each title CodeRabbit uses: the per-finding "Prompt for AI Agents",
// the consolidated "Prompt for all review comments with AI Agents", and the review body's own
// "Prompt to fix review comments", which also lists the outside-diff comments.
const PROMPT_BOX = /<summary>[^<]*?(Prompt (?:for (?:all review comments with )?AI Agents|to fix review comments))<\/summary>\s*```[a-z]*\n([\s\S]*?)\n```/gi;
function extractBlocks(body, { withTitles = false } = {}) {
  const out = [];
  const text = unquote(body);
  let m;
  PROMPT_BOX.lastIndex = 0;
  while ((m = PROMPT_BOX.exec(text)) !== null) out.push(withTitles ? { title: m[1], text: m[2].trim() } : m[2].trim());
  return out;
}

// "Outside diff range comments (N)" in a review body: how many findings live only there.
function outsideDiffCount(body) {
  const m = /Outside diff range comments \((\d+)\)/i.exec(String(body || ''));
  return m ? Number(m[1]) : 0;
}

// The most recent rate-limit notice in CodeRabbit's comments: { updatedAt, waitSeconds } or null.
// Two phrasings carry the ETA: "Next review available in: N minutes" and, on the billed plan, "Or
// wait N minutes for your next included review".
function rateLimitInfo(issueComments) {
  const c = issueComments
    .filter((x) => /rate limited by coderabbit\.ai|Review limit reached|review(?:s)? rate limited/i.test(x.body || ''))
    .sort((a, b) => new Date(a.updated_at || a.created_at) - new Date(b.updated_at || b.created_at))
    .pop();
  if (!c) return null;
  const m = (c.body || '').match(/(?:Next review available in:|Or wait)[^\d]*(\d+)\s*(second|minute|hour)/i);
  let waitSeconds = null;
  if (m) {
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    waitSeconds = u.startsWith('hour') ? n * 3600 : u.startsWith('minute') ? n * 60 : n;
  }
  return { updatedAt: c.updated_at || c.created_at, waitSeconds };
}

// CodeRabbit sometimes reports only a check run on the head (no commit status; seen on a live PR:
// "CodeRabbit success Finished"). Read as the status it stands for: a finished review (success) is
// "Review completed", a neutral run titled "Review rate limited" is the rate-limit status, a run still
// running is in progress, and any other conclusion keeps its title (a skipped review reads as skipped).
function checkRunAsStatus(run) {
  const title = String((run.output && run.output.title) || '');
  const updated = run.completed_at || run.started_at;
  const base = { context: run.name, updated_at: updated };
  if (run.status && run.status !== 'completed') return { ...base, state: 'pending', description: 'Review in progress' };
  if (/rate limit/i.test(title)) return { ...base, state: 'success', description: 'Review rate limited' };
  if (run.conclusion === 'success') return { ...base, state: 'success', description: /skipped/i.test(title) ? title : 'Review completed' };
  return { ...base, state: String(run.conclusion || 'failure'), description: title || String(run.conclusion || 'failure') };
}

const CODERABBIT_APP_ID = 347564; // the GitHub.com CodeRabbit app (api.github.com/apps/coderabbitai)

// A check run CodeRabbit itself produced: its name matches AND the GitHub App behind it is CodeRabbit's
// (a CI job someone named "CodeRabbit lint" is another app's run and never marks a PR ready).
function isCodeRabbitRun(r) {
  const app = (r && r.app) || {};
  return /coderabbit/i.test((r && r.name) || '') && (app.id === CODERABBIT_APP_ID || app.slug === 'coderabbitai');
}

// CodeRabbit's newest commit status on `sha` (statuses come newest first, but sort anyway).
function latestStatus(statuses) {
  return statuses
    .filter((s) => /coderabbit/i.test(s.context || ''))
    .sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at))[0] || null;
}

// The fair-use rule for a head CodeRabbit has not reviewed because of a rate limit (its status there
// says so). A cooldown over 10 minutes counts the review as approved at once. A shorter one, or one
// with no ETA, is waited out; once 10 minutes have passed since the limit was reported (the status's
// time), the head is still unreviewed, CodeRabbit does not resume on its own, and the review counts
// as approved too. The ETA is the notice's, while the summary carries one for this limit. Only the
// review is waived: threads, outside-diff findings on the head, a person's requested changes, CI and
// mergeability all still apply.
const WAIVE_AFTER_MS = 10 * 60 * 1000;
function cooldownOnHead(st, issueComments, now) {
  if (!st || !/rate limit/i.test(st.description || '')) return null;
  const reportedAt = new Date(st.updated_at || st.created_at).getTime();
  const rl = rateLimitInfo(issueComments);
  const eta = rl && rl.waitSeconds != null && new Date(rl.updatedAt).getTime() >= reportedAt - RATE_LIMIT_STALE_SLOP_MS ? rl.waitSeconds : null;
  const waived = (eta != null && eta * 1000 > WAIVE_AFTER_MS) || now - reportedAt >= WAIVE_AFTER_MS;
  return { reportedAt, cooldownMinutes: eta == null ? null : Math.ceil(eta / 60), waived };
}

// Which commit the summary says it covered: the machine-readable marker first, the prose second.
function coveredCommit(issueComments) {
  const summaries = issueComments
    .filter((c) => /final_review_risk_coverage|Reviewing files that changed|walkthrough_start/i.test(c.body || ''))
    .sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at));
  for (const c of summaries) {
    const updatedAt = c.updated_at || c.created_at;
    const m = /final_review_risk_coverage:(\{[^}]*\})/.exec(c.body || '');
    if (m) {
      try {
        const j = JSON.parse(m[1]);
        if (j.coveredCommitId) return { sha: String(j.coveredCommitId), via: 'marker', updatedAt };
      } catch {
        // fall through to the prose
      }
    }
    const p = /between\s+([0-9a-f]{7,40})\s+and\s+([0-9a-f]{7,40})/i.exec(c.body || '');
    if (p) return { sha: p[2], via: 'prose', updatedAt };
  }
  return null;
}

const sameSha = (a, b) => Boolean(a && b) && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase())) && Math.min(a.length, b.length) >= 7;

// CodeRabbit's reviews on `sha` whose outside-diff findings nobody has acknowledged yet. Those findings
// have no thread to resolve, so a reviewed set is acknowledged with a PR comment by a person:
// "outside-diff reviewed: <review id>" (after replying to each finding there).
function unackedOutsideDiff(sha, facts) {
  const acked = (r) =>
    (facts.humanComments || []).some(
      (c) => [...String(c.body || '').matchAll(/outside-diff reviewed:\s*(\d+)\b/gi)].some((m) => m[1] === String(r.id)) && new Date(c.created_at) >= new Date(r.submitted_at),
    );
  const onHead = facts.reviews.filter((r) => r.user && r.user.login === BOT && sameSha(r.commit_id || '', sha));
  return onHead.filter((r) => /Outside diff range/i.test(r.body || '') && !acked(r));
}

// The stateless readiness check. `facts` is everything read from GitHub for the PR.
function judgeReady(sha, facts, now = Date.now()) {
  const reasons = [];
  const kinds = [];
  const add = (kind, reason) => {
    kinds.push(kind);
    reasons.push(reason);
  };
  if (!sameSha(facts.head, sha)) add('stale', `${sha.slice(0, 12)} is not the PR head (${String(facts.head).slice(0, 12)})`);

  const st = latestStatus(facts.statuses);
  const cool = cooldownOnHead(st, facts.issueComments, now);
  const waived = Boolean(cool && cool.waived);
  const completed = Boolean(st) && /review completed|approved/i.test(st.description || '') && String(st.state).toLowerCase() === 'success';
  if (!st) add('in-progress', 'no CodeRabbit status on the head yet');
  else if (cool) {
    if (!waived) add('rate-limited', `CodeRabbit's status on the head reads "${st.description}"; still unreviewed at ${new Date(cool.reportedAt + WAIVE_AFTER_MS).toISOString()}, the review counts as approved (push a fix to retrigger; never @coderabbitai review)`);
  } else if (/skipped/i.test(st.description || '')) add('skipped', `CodeRabbit skipped the head ("${st.description}"): if its comment says the head needs a manual start, post "@coderabbitai review" once for this head; otherwise push a fix`);
  else if (!completed) add('in-progress', `CodeRabbit's status on the head reads "${st.description || st.state}"`);

  // The summary's coverage marker should reach the head. It can lag behind a completed review (seen:
  // the head's status read "Review completed" minutes after the summary's last edit, marker still on
  // the previous commit), so a completed status on the head that is NEWER than the summary also counts.
  // A waived review covers nothing, and needs not to; nor does a skipped one, which is an action to
  // take, not a review to wait for (counted as in-progress it read pending, and the loop waited out).
  const skipped = kinds.includes('skipped');
  const cov = coveredCommit(facts.issueComments);
  const statusNewer = completed && (!cov || new Date(st.updated_at || st.created_at) > new Date(cov.updatedAt));
  if (!waived && !skipped) {
    if (!cov && !statusNewer) add('in-progress', 'the CodeRabbit summary does not say which commit it covered');
    else if (cov && !sameSha(cov.sha, sha) && !statusNewer) add('in-progress', `the CodeRabbit summary covers ${cov.sha.slice(0, 12)}, not the head`);
  }

  const outside = unackedOutsideDiff(sha, facts);
  if (outside.length) add('findings', `${outside.length} CodeRabbit review(s) on the head carry outside-diff findings (review ${outside.map((r) => r.id).join(', ')}); fix them, answer in a PR comment each one you do not fix, then post "outside-diff reviewed: <review id>"`);

  // Every unresolved thread blocks, outdated or not. CodeRabbit does not reliably re-flag a finding
  // that still applies after the code moved: it keeps the old thread open and its verdict stays
  // CHANGES_REQUESTED, so an outdated thread still needs fixing, or a reply and resolving.
  if (facts.threads.unverified) add('unverified', `${facts.threads.total} review thread(s) whose resolution cannot be read here (GitHub's GraphQL is closed to a cloud session): check on the PR page that none is open`);
  else if (facts.threads.total > facts.threads.nodes.length) add('findings', `${facts.threads.total} review threads, more than this check reads`);
  const open = facts.threads.nodes.filter((t) => !t.isResolved);
  if (open.length) add('findings', `${open.length} unresolved review thread(s) (a fixed finding: --resolve <comment id> once the fix is pushed, no reply; one you do not fix: --skip <comment id> "<reason>")`);

  // Each reviewer's verdict is their latest APPROVED, CHANGES_REQUESTED or DISMISSED review, on any
  // commit, as GitHub reads it: a COMMENTED review never replaces a request for changes, so the PR
  // stays at CHANGES_REQUESTED until that reviewer approves or someone dismisses the review. CodeRabbit
  // included: its request-changes workflow approves once its findings are fixed and their threads
  // resolved. Counting its verdict only on the head once read a PR as ready while its round-1 request
  // stood behind later COMMENTED reviews.
  const latestBy = new Map();
  for (const r of facts.reviews.slice().sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at))) {
    if (!r.user || !VERDICTS.has(r.state)) continue;
    if (waived && r.user.login === BOT) continue; // waived with its review; a person's verdict never is
    latestBy.set(r.user.login, r);
  }
  const blockers = [...latestBy.values()].filter((r) => r.state === 'CHANGES_REQUESTED');
  if (blockers.length) {
    add(
      'findings',
      `changes requested by ${blockers.map((r) => `${r.user.login} (review ${r.id})`).join(', ')}: it stands until that reviewer approves (CodeRabbit does once its findings are fixed and their threads resolved) or a person dismisses the review`,
    );
  }

  const out = { ready: reasons.length === 0, reasons, kinds };
  if (waived) {
    const m = cool.cooldownMinutes;
    out.reviewWaived = {
      reason: 'rate-limited',
      cooldownMinutes: m,
      why:
        (m != null && m > 10 ? `CodeRabbit is rate limited on the head with a ${m}-minute cooldown, over 10 minutes` : `CodeRabbit's rate limit on the head (${m == null ? 'no ETA' : `a ${m}-minute cooldown`}) was reported over 10 minutes ago and the head is still unreviewed`) +
        ', so its review counts as approved; CI green, resolved threads, no outside-diff findings on the head, no person\'s requested changes and a mergeable PR are still required',
    };
  }
  return out;
}

// A cloud session's review threads, from what REST shows: each review comment that replies to none
// opens a thread. With none there is no thread at all; with some, whether each is resolved is GraphQL
// only, so they are unverified (judgeReady reads that as not ready, and the merge guard asks).
// ponytail: unknown until the cloud's own review-thread route is wired in (a live check).
function restThreads(reviewComments) {
  const opened = reviewComments.filter((c) => !c.in_reply_to_id);
  return opened.length ? { total: opened.length, nodes: [], unverified: true } : { total: 0, nodes: [] };
}

async function readFacts(gh, pr, { cloud = inCloud() } = {}) {
  const [view, reviews, reviewComments, issueComments, threadsRaw] = await Promise.all([
    gh(['pr', 'view', pr, '--json', 'headRefOid,state']).then((s) => JSON.parse(s)),
    ghList(gh, `repos/{owner}/{repo}/pulls/${pr}/reviews`),
    ghList(gh, `repos/{owner}/{repo}/pulls/${pr}/comments`),
    ghList(gh, `repos/{owner}/{repo}/issues/${pr}/comments`),
    cloud ? Promise.resolve(null) : gh([
      'api',
      'graphql',
      '-F',
      'owner={owner}',
      '-F',
      'name={repo}',
      '-F',
      `n=${pr}`,
      '-f',
      'query=query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100){totalCount nodes{isResolved isOutdated comments(first:1){nodes{author{login}}}}}}}}',
    ]).then((s) => JSON.parse(s)),
  ]);
  let statuses = await ghList(gh, `repos/{owner}/{repo}/commits/${view.headRefOid}/statuses`);
  // No CodeRabbit commit status: read its check run on the head instead (name matching /coderabbit/i).
  if (!latestStatus(statuses)) {
    const pages = JSON.parse(await gh(['api', '--paginate', '--slurp', `repos/{owner}/{repo}/commits/${view.headRefOid}/check-runs`, '-H', 'Accept: application/vnd.github+json']));
    const runs = (Array.isArray(pages) ? pages : []).flatMap((pg) => (pg && pg.check_runs) || []).filter(isCodeRabbitRun);
    statuses = [...statuses, ...runs.map(checkRunAsStatus)];
  }
  const t = threadsRaw ? threadsRaw.data.repository.pullRequest.reviewThreads : null;
  return {
    head: view.headRefOid,
    prState: view.state,
    statuses,
    reviews,
    reviewComments: reviewComments.filter((c) => c.user && c.user.login === BOT),
    issueComments: issueComments.filter((c) => c.user && c.user.login === BOT),
    humanComments: issueComments.filter((c) => c.user && c.user.type !== 'Bot' && !/\[bot\]$/.test(c.user.login || '')),
    threads: t ? { total: t.totalCount, nodes: t.nodes || [] } : restThreads(reviewComments),
  };
}

// When a rate-limited head may be retriggered by a push: from when the limit was reported (the
// comment's time, else the status's), plus CodeRabbit's ETA and two minutes. "Now" would move the
// target every poll, so a status-only limit could never come due.
function retriggerInfo(rl, st, now) {
  const stAt = st ? new Date(st.updated_at || st.created_at).getTime() : null;
  // A notice older than the limit the status reports belongs to an earlier limit (the same slop as
  // cooldownOnHead): its time and ETA no longer apply, so the status's time stands alone.
  const notice = rl && (stAt === null || new Date(rl.updatedAt).getTime() >= stAt - RATE_LIMIT_STALE_SLOP_MS) ? rl : null;
  const base = notice ? new Date(notice.updatedAt).getTime() : stAt !== null ? stAt : now;
  const etaMs = notice && notice.waitSeconds != null ? notice.waitSeconds * 1000 : 0;
  const at = base + etaMs + 120000;
  // retriggerDue: a push after this time gets an automatic review.
  return { waitSeconds: notice ? notice.waitSeconds : null, retrigger: 'push-only', retriggerAfter: new Date(at).toISOString(), retriggerDue: now >= at };
}

// The round report: the classic state machine, with `clean` now meaning merge-ready.
function report(pr, facts, prev, now = Date.now()) {
  const reviews = facts.reviews.filter((r) => r.user && r.user.login === BOT).sort((a, b) => new Date(a.submitted_at) - new Date(b.submitted_at));
  // The round is CodeRabbit's newest review that is a verdict or carries something. Each reply it
  // posts in a thread is filed as a COMMENTED review of its own, with an empty body; taken for the
  // round, one hid a real round's findings (0 findings, the empty hash). An approval or a request for
  // changes is a round even when empty: it closes the one before it. The newest review stands in
  // when none qualifies.
  const isRound = (r) => VERDICTS.has(r.state) || String(r.body || '').trim() !== '' || facts.reviewComments.some((c) => String(c.pull_request_review_id) === String(r.id) && !c.in_reply_to_id);
  const latest = reviews.filter(isRound).pop() || reviews[reviews.length - 1];
  if (!latest) {
    // A clean first round posts no review at all, so the head is judged as for any round: clean once
    // it is ready, pending while CodeRabbit has not finished, blocked by what is left otherwise.
    const ready = judgeReady(facts.head, facts, now);
    const st = latestStatus(facts.statuses);
    const waiting = ready.kinds.some((k) => k === 'in-progress' || k === 'rate-limited');
    // Rate-limited before any review: report it as such, with when a push will be reviewed, as the
    // main path does. As 'pending' the loop never learned when to retrigger.
    const rateLimited = !ready.ready && ready.kinds.includes('rate-limited');
    const out = { pr: Number(pr), state: ready.ready ? 'clean' : rateLimited ? 'rate-limited' : waiting ? 'pending' : 'blocked', head: facts.head, crStatus: st ? `${st.state}: ${st.description}` : 'none' };
    if (!ready.ready) out.reasons = ready.reasons;
    if (ready.reviewWaived) out.reviewWaived = ready.reviewWaived;
    if (rateLimited) Object.assign(out, retriggerInfo(rateLimitInfo(facts.issueComments), st, now));
    return out;
  }
  const roundId = String(latest.id);

  // This round's findings, from the most complete source available, in order of preference:
  //   1. the review body's "Prompt to fix review comments" box: the round's full set, inline AND
  //      outside-diff comments;
  //   2. a consolidated "Prompt for all review comments" box FROM THIS ROUND (posted or updated no
  //      earlier than this review), plus the review body's own outside-diff prompts, which that older
  //      box may not carry;
  //   3. the per-finding prompts: the review body (outside-diff ones included, once un-quoted) and
  //      this round's inline comments.
  const roundStart = new Date(latest.submitted_at).getTime();
  const bodyBoxes = extractBlocks(latest.body, { withTitles: true });
  const fixBox = bodyBoxes.filter((b) => /to fix review comments/i.test(b.title)).map((b) => b.text);
  const consolidated = facts.issueComments
    .filter((c) => /Prompt for all review comments with AI Agents/i.test(c.body || '') && new Date(c.updated_at || c.created_at).getTime() >= roundStart)
    .sort((a, b) => new Date(a.updated_at || a.created_at) - new Date(b.updated_at || b.created_at))
    .pop();
  const perFinding = bodyBoxes.filter((b) => !/to fix review comments/i.test(b.title)).map((b) => b.text);
  let sources;
  if (fixBox.length) sources = fixBox;
  else if (consolidated) sources = extractBlocks(consolidated.body).concat(outsideDiffCount(latest.body) ? perFinding : []);
  else sources = perFinding.concat(...facts.reviewComments.filter((c) => String(c.pull_request_review_id) === roundId).map((c) => extractBlocks(c.body)));
  const seen = new Set();
  const blocks = [];
  for (const blk of sources) if (!seen.has(blk)) seen.add(blk) && blocks.push(blk);
  const outsideDiff = outsideDiffCount(latest.body);

  const promptText = blocks.join('\n\n----\n\n');
  const hash = crypto.createHash('sha256').update(promptText).digest('hex').slice(0, 16);
  const unprocessed = blocks.length > 0 && (String(prev.lastReviewId) !== roundId || prev.processedHash !== hash);
  const st = latestStatus(facts.statuses);

  // A notice is current while the (continuously edited) summary still carries it; the slop covers
  // the trailing rate-limited STUB review CodeRabbit posts seconds after editing the summary.
  const rl = rateLimitInfo(facts.issueComments);
  const rateLimited =
    (st && /rate limit/i.test(st.description || '')) ||
    (rl != null && new Date(rl.updatedAt).getTime() >= new Date(latest.submitted_at).getTime() - RATE_LIMIT_STALE_SLOP_MS);

  const ready = judgeReady(facts.head, facts, now);
  let state;
  if (unprocessed) state = 'new';
  // A waived review leaves nothing to wait for: what is left, if anything, is the loop's own work.
  else if (ready.reviewWaived) state = ready.ready ? 'clean' : 'blocked';
  else if (rateLimited) state = 'rate-limited';
  else if (ready.ready) state = 'clean';
  // While CodeRabbit is still reviewing, nothing else is final: it resolves the threads a push fixed
  // as it goes, so open threads then are no reason to stop waiting.
  else if (ready.kinds.includes('in-progress')) state = 'unchanged';
  else state = 'blocked';

  const out = {
    pr: Number(pr),
    state,
    head: facts.head,
    latestReviewId: roundId,
    submittedAt: latest.submitted_at,
    findingsCount: blocks.length,
    // Findings GitHub would not take inline. They are inside promptText too; the count is here so a
    // round that carries them can never look empty.
    outsideDiff,
    crStatus: st ? `${st.state}: ${st.description}` : 'none',
    hash,
  };
  // The tell of a round that captured NOTHING: the empty-input hash on a review with a real body.
  if (hash === EMPTY_HASH && (latest.body || '').length > 500) out.capturedNothing = 'the prompt blocks were empty but the review body is not; read it (outside-diff findings live there)';
  if (state === 'new') out.promptText = promptText;
  if (state === 'blocked' || state === 'unchanged') out.reasons = ready.reasons;
  if (ready.reviewWaived) out.reviewWaived = ready.reviewWaived;
  if (state === 'rate-limited') {
    Object.assign(out, retriggerInfo(rl, st, now));
    out.reasons = ready.reasons;
  }
  return out;
}

// ---- Closing a finding: a fixed one is resolved, a skipped one gets a reply with the reason ----------
// CodeRabbit requests changes, and GitHub keeps the PR's review decision at CHANGES_REQUESTED until
// every one of its threads is resolved, two human approvals notwithstanding (a PR sat blocked that way
// on 2026-10-06). So a finding left unfixed is never just ignored: it gets a reply saying why, and its
// thread is resolved, in the same round.

const THREADS_QUERY =
  'query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){reviewThreads(first:100){totalCount nodes{id isResolved isOutdated path line comments(first:1){nodes{databaseId url body author{login} originalCommit{oid}}}}}}}}';

// A cloud session's threads, from REST: one per review comment that replies to none, its resolution
// unknown (GraphQL only), outdated when GitHub no longer places it in the diff.
async function readRestThreads(gh, pr) {
  const comments = await ghList(gh, `repos/{owner}/{repo}/pulls/${pr}/comments`);
  return comments
    .filter((c) => !c.in_reply_to_id)
    .map((c) => ({ threadId: null, commentId: c.id, path: c.path, line: c.line || c.original_line || null, resolved: null, outdated: c.position === null || c.position === undefined, originalCommit: c.original_commit_id || null, author: c.user && c.user.login, url: c.html_url, title: titleOf(c.body) }));
}

// The first line of a finding that reads as a sentence: CodeRabbit opens with a badge row ("a | b | c").
function titleOf(body) {
  const title = String(body || '')
    .split('\n')
    .map((l) => l.replace(/[*_`#>]|<[^>]+>/g, '').trim())
    .find((l) => /[A-Za-z]{3}/.test(l) && !l.includes(' | '));
  return (title || '').slice(0, 140);
}

const NO_RESOLVE = "GitHub's GraphQL, the only API that resolves a review thread, is closed to a cloud session";

async function readThreads(gh, pr, { cloud = inCloud() } = {}) {
  if (cloud) return readRestThreads(gh, pr);
  const raw = JSON.parse(await gh(['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `n=${pr}`, '-f', `query=${THREADS_QUERY}`]));
  const t = raw.data.repository.pullRequest.reviewThreads;
  return (t.nodes || []).map((n) => {
    const first = (n.comments && n.comments.nodes && n.comments.nodes[0]) || {};
    // The first line that reads as a sentence: CodeRabbit opens with a badge row ("a | b | c").
    const title = String(first.body || '')
      .split('\n')
      .map((l) => l.replace(/[*_`#>]|<[^>]+>/g, '').trim())
      .find((l) => /[A-Za-z]{3}/.test(l) && !l.includes(' | '));
    return { threadId: n.id, commentId: first.databaseId, path: n.path, line: n.line, resolved: n.isResolved, outdated: n.isOutdated, originalCommit: (first.originalCommit && first.originalCommit.oid) || null, author: first.author && first.author.login, url: first.url, title: (title || '').slice(0, 140) };
  });
}

// Which thread `--skip <id>` or `--resolve <id>` means: the id of the thread's first comment (what a
// review comment's URL ends with) or the thread's GraphQL id. Refused when it is not open.
function planResolve(threads, idArg) {
  const id = String(idArg || '').replace(/^.*#discussion_r/, '');
  if (!id) return { error: 'name the finding: its comment id (from --threads, or the end of the comment URL)' };
  const t = threads.find((x) => String(x.commentId) === id || x.threadId === id);
  if (!t) return { error: `no review thread starts with comment ${id}` };
  if (t.resolved) return { error: `the thread for comment ${id} is already resolved` };
  return { thread: t };
}

// A skip is also refused when no reason is given.
function planSkip(threads, idArg, reason) {
  if (String(reason || '').trim().length < 10) return { error: 'give the reason the finding is skipped (at least a short sentence); it is posted as the reply' };
  return planResolve(threads, idArg);
}

// The --skip outcomes that posted the reply, so the command exits 0: a retry on a failure would post
// it again (a cloud session's thread stays open, unresolved, for the PR page).
const SKIP_DONE = new Set(['skipped', 'skipped-unresolved']);

const resolveThread = (gh, threadId) => gh(['api', 'graphql', '-F', `threadId=${threadId}`, '-f', 'query=mutation($threadId:ID!){resolveReviewThread(input:{threadId:$threadId}){thread{isResolved}}}']);

async function skipFinding(gh, pr, idArg, reason, { cloud = inCloud() } = {}) {
  const plan = planSkip(await readThreads(gh, pr, { cloud }), idArg, reason);
  if (plan.error) return { pr: Number(pr), state: 'skip-refused', reason: plan.error };
  const t = plan.thread;
  const reply = JSON.parse(await gh(['api', '-X', 'POST', `repos/{owner}/{repo}/pulls/${pr}/comments/${t.commentId}/replies`, '-f', `body=${String(reason).trim()}`]));
  // A cloud session replies (REST), but cannot resolve: the thread is resolved on the PR page.
  if (t.threadId === null) return { pr: Number(pr), state: 'skipped-unresolved', commentId: t.commentId, path: t.path, line: t.line, reply: reply.html_url || null, resolved: false, resolveOn: t.url || null, why: `${NO_RESOLVE}: the reply is posted; resolve the thread on the PR page (the developer, from the phone or the laptop), or run --resolve from a laptop session` };
  await resolveThread(gh, t.threadId);
  return { pr: Number(pr), state: 'skipped', commentId: t.commentId, path: t.path, line: t.line, reply: reply.html_url || null, resolved: true };
}

// A fixed finding is resolved only once a fix can have reached it: the PR head has moved past the
// commit the finding was made on, or GitHub marks the thread outdated (its lines changed). A finding
// left as it is goes through --skip, with the reason.
function planFixed(threads, idArg, head) {
  const plan = planResolve(threads, idArg);
  if (plan.error) return plan;
  const t = plan.thread;
  if (!t.outdated && t.originalCommit && head && sameSha(t.originalCommit, head)) {
    return { error: `the PR head is still ${String(head).slice(0, 12)}, the commit this finding was made on, and its thread is not outdated: push the fix first, or close it with --skip ${t.commentId} "<reason>" when it needs no change` };
  }
  return plan;
}

// A fixed finding gets no reply: the pushed fix is the answer, and its thread is resolved.
async function resolveFinding(gh, pr, idArg, { cloud = inCloud() } = {}) {
  const [threads, view] = await Promise.all([readThreads(gh, pr, { cloud }), gh(['pr', 'view', String(pr), '--json', 'headRefOid']).then((v) => JSON.parse(v))]);
  const plan = planFixed(threads, idArg, view.headRefOid);
  if (plan.error) return { pr: Number(pr), state: 'resolve-refused', reason: plan.error };
  const t = plan.thread;
  if (t.threadId === null) return { pr: Number(pr), state: 'resolve-refused', commentId: t.commentId, resolveOn: t.url || null, reason: `${NO_RESOLVE}: resolve the thread on the PR page (the developer, from the phone or the laptop), or run --resolve from a laptop session` };
  await resolveThread(gh, t.threadId);
  return { pr: Number(pr), state: 'resolved', commentId: t.commentId, path: t.path, line: t.line };
}

// ---- --wait: poll in-process until there is something to act on ------------------------------------
// The same command in every tool and shell (a bash poll loop does not parse in Windows PowerShell).
// Keeps polling while the state is `pending`, `unchanged` or `rate-limited` (a cooldown short of the
// 10-minute line; past it the review is waived, and the head reads `clean` or `blocked`); returns the
// first actionable state, or `timeout` after `maxMs`. A helper failure ends the wait as `error`.
const WAIT_STATES = new Set(['pending', 'unchanged', 'rate-limited']);

async function waitForState(getState, { maxMs = 15 * 60 * 1000, everyMs = 55 * 1000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, onPoll = () => {} } = {}) {
  const start = now();
  for (let i = 1; ; i++) {
    let st;
    try {
      st = await getState();
    } catch {
      return 'error';
    }
    onPoll(i, st);
    if (!WAIT_STATES.has(st)) return st;
    if (now() - start + everyMs > maxMs) return 'timeout';
    await sleep(everyMs);
  }
}

// ---- --ready: the gate before a PR is called ready ---------------------------------------------------
// No PR is called ready, or handed to the developer to merge, unless this says READY: the required CI
// green on the head, CodeRabbit's loop done on it (judgeReady: its review completed or waived, no open
// thread, no outside-diff findings, nobody's request for changes standing), and GitHub able to merge
// it. Twice a PR went to the developer with CI or the review still open; a memory rule did not stop
// the repeat. Each missing item is `wait` (still running: CI pending, CodeRabbit reviewing or in a
// short cooldown, GitHub computing mergeability) or `fix` (a failed or skipped check, an open finding,
// a conflict, a branch rule) or `approval` (only a required review is missing: the developer gets the
// PR's link, and there is no merge line). READY carries the exact merge line the agent runs, with the
// literal head sha the merge guard needs and the PR's repository, so it works from any folder.
// The required checks are GitHub's for the base, plus the repo's own list (.agent-tooling/repo.json
// ci.requiredChecks, read when the PR is this checkout's own).
async function readReadyFacts(gh, pr, configured = []) {
  // `gh pr checks` exits non-zero while a check is pending or failed; its JSON still comes out. With
  // no checks at all it exits non-zero with no JSON, which is an empty list. Any other failure (the
  // network, auth, a rate limit) is an error, never "no checks": an empty required list would let a
  // failing GitHub-required check through, and an empty check list would wait out the whole limit.
  const json = (args) =>
    gh(args).then(
      (s) => JSON.parse(s),
      (e) => {
        try {
          return JSON.parse((e && e.stdout) || '');
        } catch {
          if (/no (?:required )?checks reported/i.test(String((e && e.message) || ''))) return [];
          throw e;
        }
      },
    );
  const [view, checks, required, facts] = await Promise.all([
    gh(['pr', 'view', pr, '--json', 'number,state,isDraft,headRefOid,baseRefName,mergeable,mergeStateStatus,reviewDecision,url']).then((s) => JSON.parse(s)),
    json(['pr', 'checks', pr, '--json', 'name,state,bucket']),
    json(['pr', 'checks', pr, '--required', '--json', 'name']),
    readFacts(gh, pr),
  ]);
  const names = (Array.isArray(required) ? required : []).map((c) => c && c.name).filter(Boolean);
  return { pr: view, checks: Array.isArray(checks) ? checks : [], required: [...new Set([...names, ...configured])], facts };
}

function judgePrReady(f, { repo = '' } = {}, now = Date.now()) {
  const pr = f.pr;
  const head = pr.headRefOid;
  const missing = [];
  const add = (kind, what) => missing.push({ kind, what });
  if (pr.state !== 'OPEN') add('fix', `PR #${pr.number} is ${String(pr.state).toLowerCase()}, not open`);
  if (pr.isDraft) add('fix', `PR #${pr.number} is a draft`);
  if (!f.required.length) add('fix', 'no required CI check is known (GitHub reports none for the base, and .agent-tooling/repo.json ci.requiredChecks lists none), so "CI green" cannot be shown');
  for (const name of f.required) {
    const buckets = f.checks.filter((c) => c && c.name === name).map((c) => String(c.bucket || c.state || '').toLowerCase());
    if (!buckets.length) add('wait', `required check ${name} has not reported on the head yet`);
    else if (buckets.some((b) => b === 'fail' || b === 'cancel')) add('fix', `required check ${name} failed on the head`);
    else if (buckets.some((b) => b === 'pending')) add('wait', `required check ${name} is still running`);
    else if (!buckets.every((b) => b === 'pass')) add('fix', `required check ${name} reads ${buckets.join('/')} on the head, not pass`);
  }
  // Every other check counts too: a PR is ready only with every check on its head green.
  const others = [...new Set(f.checks.map((c) => c && c.name).filter((n) => n && !f.required.includes(n)))];
  for (const name of others) {
    const buckets = f.checks.filter((c) => c && c.name === name).map((c) => String(c.bucket || c.state || '').toLowerCase());
    if (buckets.some((b) => b === 'fail' || b === 'cancel')) add('fix', `check ${name} failed on the head; a PR is ready only with every check green`);
    else if (buckets.some((b) => b === 'pending')) add('wait', `check ${name} is still running`);
  }
  const cr = judgeReady(head, f.facts, now);
  cr.reasons.forEach((reason, i) => add(cr.kinds[i] === 'in-progress' || cr.kinds[i] === 'rate-limited' ? 'wait' : 'fix', reason));
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') add('fix', `PR #${pr.number} has merge conflicts with ${pr.baseRefName}`);
  else if (pr.mergeable !== 'MERGEABLE') add('wait', `GitHub is still working out whether PR #${pr.number} can merge`);
  else if (pr.mergeStateStatus === 'BEHIND') add('fix', `PR #${pr.number}'s head is behind ${pr.baseRefName}, which must be up to date: run the pre-PR sync`);
  // UNSTABLE is a check that is not passing: one the list above has not seen yet, or GitHub's state
  // lagging the checks, so it is waited out, never merged.
  else if (pr.mergeStateStatus === 'UNSTABLE' && !missing.length) add('wait', `GitHub reports PR #${pr.number} as unstable (a check on its head is not passing)`);
  // GitHub reads BLOCKED while a required check runs (already a wait above) and when a rule it
  // enforces is unmet: a required review, a code owner, a ruleset. Only the second is left once
  // nothing else is missing, and a merge would be refused.
  // A missing required review is the one thing an agent cannot do itself: the developer gets the link.
  else if (pr.mergeStateStatus === 'BLOCKED' && !missing.length) {
    if (pr.reviewDecision === 'REVIEW_REQUIRED') add('approval', `PR #${pr.number} awaits a required approval`);
    else if (pr.reviewDecision === 'CHANGES_REQUESTED') add('fix', `PR #${pr.number} has changes requested by a reviewer`);
    else add('fix', `GitHub reports PR #${pr.number} as blocked by a branch rule (a code owner or a ruleset, say), so it cannot merge yet`);
  }
  const out = { pr: pr.number, head, ready: missing.length === 0 };
  // The merge line always names its repository, so it runs from any folder: the one asked about, else
  // the PR's own (from its URL).
  const slug = repo || (/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+/i.exec(pr.url || '') || [])[1] || '';
  const repoArg = slug ? ` --repo ${slug}` : '';
  if (out.ready) {
    out.line = `READY: PR #${pr.number} at ${head}: every check green (required: ${f.required.join(', ')}), CodeRabbit's loop done, no open thread, mergeable.`;
    out.merge = `gh pr merge ${pr.number} --merge --match-head-commit ${head}${repoArg}`;
  } else if (missing.length === 1 && missing[0].kind === 'approval') {
    out.line = `AWAITING APPROVAL: PR #${pr.number} at ${head}: everything else is ready, and it needs a required review. Give the developer only its link: ${pr.url || `PR #${pr.number}`}`;
    out.awaitingApproval = pr.url || '';
    out.missing = missing;
  } else {
    out.line = `NOT READY: PR #${pr.number} at ${head}: ${missing.map((m) => m.what).join('; ')}.`;
    out.missing = missing;
  }
  // Outside-diff findings have no thread: once each is answered, this comment acknowledges them.
  const outside = unackedOutsideDiff(head, f.facts);
  if (outside.length) out.acknowledge = outside.map((r) => `gh pr comment ${pr.number}${repoArg} --body "outside-diff reviewed: ${r.id}"`);
  if (cr.reviewWaived) out.reviewWaived = cr.reviewWaived;
  return out;
}

// --ready --wait: poll until READY, or until something is left to fix (waiting would not change it),
// or the limit. The last report is returned, with `timedOut` when the limit ended it.
async function waitReady(read, opts = {}) {
  let last = null;
  let failure = null;
  const st = await waitForState(async () => {
    try {
      last = await read();
    } catch (e) {
      failure = e; // gh's own message is what tells the agent what to fix
      throw e;
    }
    return last.ready ? 'ready' : last.missing.every((m) => m.kind === 'wait') ? 'pending' : 'blocked';
  }, opts);
  if (st === 'error') throw failure || new Error('the PR could not be read');
  return st === 'timeout' ? { ...last, timedOut: true } : last;
}

// The loop state sits beside the script, and an agent can run one checkout's copy against another
// repository's PR (from that repository's folder), so it is keyed by repository as well as PR number.
// Percent-encoded, so no two repositories share a key. An unknown repository falls back to the PR
// number alone.
async function loopStateFile(gh, cacheDir, pr) {
  let repo = '';
  try {
    repo = String(await gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).trim();
  } catch {
    // unknown repository
  }
  const key = repo ? `${encodeURIComponent(repo)}-${pr}` : `${pr}`;
  return path.join(cacheDir, `coderabbit-loop-${key}.json`);
}

module.exports = { isCodeRabbitRun, readFacts, checkRunAsStatus, loopStateFile, extractBlocks, unquote, outsideDiffCount, rateLimitInfo, latestStatus, coveredCommit, judgeReady, report, readThreads, planSkip, planFixed, skipFinding, SKIP_DONE, resolveFinding, waitForState, readReadyFacts, judgePrReady, waitReady, parseArgs, configuredChecks, EMPTY_HASH };

if (require.main === module) {
  main().catch((e) => {
    console.log(JSON.stringify({ state: 'error', error: String((e && e.message) || e).slice(0, 300) }));
    process.exit(1);
  });
}

// The command line, normalized: `--repo <owner/name>` anywhere (gh then reads that repository through
// GH_REPO, whatever the current folder), and `ready <pr>` as another spelling of `<pr> --ready`.
function parseArgs(argv) {
  const a = argv.slice();
  let repo = '';
  const at = a.indexOf('--repo');
  if (at !== -1) {
    repo = a[at + 1] || '';
    a.splice(at, 2);
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: '--repo takes owner/name' };
  }
  if (a[0] === 'ready') a.splice(0, 2, a[1], '--ready');
  return { repo, pr: a[0], mode: a[1] || '', rest: a.slice(2) };
}

// The repo's own required checks (.agent-tooling/repo.json ci.requiredChecks), read when the PR is this
// checkout's: no --repo, or --repo naming this checkout's own origin.
function configuredChecks(repo, cwd, { originUrl = gitOrigin, load = (dir) => require('../hooks/lib/repo-config.js').loadRepoConfig(dir) } = {}) {
  if (repo) {
    // A GitHub origin, or a cloud session's, through its git proxy (http://local_proxy@127.0.0.1:<port>/git/owner/name).
    const origin = String(originUrl(cwd) || '').trim();
    const m = /github\.com[:/]+([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(origin) || /^https?:\/\/(?:[^/@\s]+@)?127\.0\.0\.1:\d+\/git\/([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(origin);
    if (!m || m[1].toLowerCase() !== repo.toLowerCase()) return [];
  }
  const loaded = load(cwd);
  return loaded.ok ? loaded.config.ci.requiredChecks || [] : [];
}
function gitOrigin(cwd) {
  try {
    return require('node:child_process').execFileSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

// `--max <seconds>` for the waiting modes, or null when it is out of range.
function maxSeconds(rest) {
  const at = rest.indexOf('--max');
  const s = at !== -1 ? Number(rest[at + 1]) : 900;
  return Number.isFinite(s) && s >= 60 && s <= 3600 ? s : null;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { pr, mode, rest } = args;
  if (args.error || !pr || !/^\d+$/.test(pr)) {
    console.error(`${args.error ? `${args.error}. ` : ''}Usage: node coderabbit-prompt.js <pr> [--state | --wait [--max <s>] | --ready [--wait [--max <s>]] | --commit <reviewId> <hash> | --merge-ready <sha> | --threads | --skip <comment id> "<reason>" | --reset] [--repo <owner/name>]`);
    process.exit(2);
  }
  if (args.repo) process.env.GH_REPO = args.repo;
  // In a Claude Code cloud session GitHub's GraphQL is closed: the PR reads go over REST there.
  const GH = cloudGh(ghRaw);

  if (mode === '--ready') {
    const configured = configuredChecks(args.repo, process.cwd());
    const read = async () => judgePrReady(await readReadyFacts(GH, pr, configured), { repo: args.repo });
    let out;
    try {
      if (rest.includes('--wait')) {
        const maxS = maxSeconds(rest);
        if (maxS === null) {
          console.error('Usage: node coderabbit-prompt.js <pr> --ready --wait [--max <seconds, 60 to 3600>]');
          process.exit(2);
        }
        out = await waitReady(read, { maxMs: maxS * 1000, onPoll: (i, s) => process.stderr.write(`[wait ${i}] ${s}\n`) });
      } else out = await read();
    } catch (e) {
      console.log(JSON.stringify({ pr: Number(pr), ready: false, error: String((e && e.message) || e).slice(0, 300) }));
      process.exit(1);
    }
    console.log(JSON.stringify(out, null, 2));
    if (!out.ready) process.exitCode = 1;
    return;
  }

  if (mode === '--threads') {
    const threads = await readThreads(GH, pr);
    console.log(JSON.stringify({ pr: Number(pr), open: threads.filter((t) => !t.resolved) }, null, 2));
    return;
  }

  if (mode === '--skip') {
    const out = await skipFinding(GH, pr, rest[0], rest.slice(1).join(' '));
    console.log(JSON.stringify(out));
    if (!SKIP_DONE.has(out.state)) process.exit(1);
    return;
  }

  if (mode === '--resolve') {
    const out = await resolveFinding(GH, pr, rest[0]);
    console.log(JSON.stringify(out));
    if (out.state !== 'resolved') process.exit(1);
    return;
  }
  const cacheDir = path.join(__dirname, '..', '.cache');
  const stateFile = await loopStateFile(GH, cacheDir, pr);
  const readState = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      return {};
    }
  };

  if (mode === '--reset') {
    try {
      fs.unlinkSync(stateFile);
    } catch {
      // nothing stored
    }
    console.log(JSON.stringify({ pr: Number(pr), state: 'reset' }));
    return;
  }

  if (mode === '--wait') {
    // --wait [--max <seconds>]: progress on stderr, ONE state word on stdout at the end.
    const maxS = maxSeconds(rest);
    if (maxS === null) {
      console.error('Usage: node coderabbit-prompt.js <pr> --wait [--max <seconds, 60 to 3600>]');
      process.exit(2);
    }
    const st = await waitForState(async () => report(pr, await readFacts(GH, pr), readState()).state, {
      maxMs: maxS * 1000,
      onPoll: (i, s) => process.stderr.write(`[wait ${i}] ${s}\n`),
    });
    fs.writeSync(1, st + '\n');
    if (st === 'error') process.exit(1);
    return;
  }

  if (mode === '--merge-ready') {
    const sha = rest[0] || '';
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
      console.error('Usage: node coderabbit-prompt.js <pr> --merge-ready <head sha>');
      process.exit(2);
    }
    let facts;
    try {
      facts = await readFacts(GH, pr);
    } catch (e) {
      console.log(JSON.stringify({ pr: Number(pr), sha, error: String((e && e.message) || e).slice(0, 300) }));
      process.exit(1);
    }
    const r = judgeReady(sha, facts);
    console.log(JSON.stringify({ pr: Number(pr), sha, ready: r.ready, reasons: r.reasons, kinds: r.kinds, ...(r.reviewWaived ? { reviewWaived: r.reviewWaived } : {}) }));
    return;
  }

  let facts;
  try {
    facts = await readFacts(GH, pr);
  } catch (e) {
    if (mode === '--state') {
      fs.writeSync(1, 'error\n'); // a bare word, so the poll loop detects a helper failure and stops
      process.exit(1);
    }
    console.log(JSON.stringify({ pr: Number(pr), state: 'error', error: String((e && e.message) || e).slice(0, 300) }));
    process.exit(1);
  }
  const rep = report(pr, facts, readState());

  if (mode === '--state') {
    // Synchronous fd-1 write: process.exit() can truncate a still-buffered stdout write to a pipe.
    fs.writeSync(1, rep.state + '\n');
    return;
  }

  if (mode === '--commit') {
    const expReview = rest[0];
    const expHash = rest[1];
    if (!expReview || !expHash || expReview !== rep.latestReviewId || expHash !== rep.hash) {
      const looksLikeSha = /^[0-9a-f]{40}$/i.test(expHash || '');
      console.log(
        JSON.stringify({
          pr: Number(pr),
          state: 'commit-rejected',
          reason: looksLikeSha
            ? 'the second argument is the 16-hex audit HASH from the report, not a commit SHA; not marking processed'
            : 'audited <reviewId> <hash> are required and must match the latest round (missing or stale, or a newer review arrived); not marking processed',
          latestReviewId: rep.latestReviewId,
          hash: rep.hash,
        }),
      );
      return;
    }
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ lastReviewId: rep.latestReviewId, processedHash: rep.hash, submittedAt: rep.submittedAt }, null, 2));
    console.log(JSON.stringify({ pr: Number(pr), state: 'committed', latestReviewId: rep.latestReviewId, hash: rep.hash }));
    return;
  }

  console.log(JSON.stringify(rep, null, 2));
}
