#!/usr/bin/env node
// Offline tests for coderabbit-prompt.js: the readiness check and the round report, fed with
// GitHub-shaped facts. Every false clean met in the wild is a case here, so it cannot come back:
//   - a rate limit carried ONLY in the commit-status description (state success, no comment);
//   - outside-diff findings that live only in a review BODY (the e3b0c442 empty-hash round);
//   - a COMMENTED review with outside-diff findings, then an empty APPROVED review seconds later on
//     the same commit (the latest review alone looks clean);
//   - the latest review object belonging to an OLDER commit (a clean round posts none), whose
//     findings were already fixed;
//   - a summary that has not reached the head yet;
//   - CodeRabbit's request for changes on an older commit, standing behind later COMMENTED reviews;
//   - the billed plan's "Or wait N minutes for your next included review" ETA.
// Vendored by Marshal's sync.js; run directly or through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const cr = require('./coderabbit-prompt.js');

const HEAD = 'c'.repeat(40);
const OLD = 'b'.repeat(40);
const BOT = { login: 'coderabbitai[bot]' };
const t = (min) => new Date(Date.UTC(2026, 9, 5, 12, min)).toISOString();

const statusDone = [{ context: 'CodeRabbit', state: 'success', description: 'Review completed', updated_at: t(30) }];
const summary = (sha = HEAD, extra = '') => ({
  user: BOT,
  updated_at: t(30),
  body: `<!-- walkthrough_start -->...<!-- final_review_risk_coverage:{"sourceCommitId":"${sha}","coveredCommitId":"${sha}","kind":"reviewed"} -->${extra}`,
});
const facts = (over = {}) => ({
  head: HEAD,
  prState: 'OPEN',
  statuses: statusDone,
  reviews: [],
  reviewComments: [],
  issueComments: [summary()],
  threads: { total: 0, nodes: [] },
  ...over,
});

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};
const ready = (f, sha = HEAD, now) => cr.judgeReady(sha, f, now);
const MIN = 60 * 1000;

check(ready(facts()).ready, 'a completed review covering the head, nothing open: ready');
check(!ready(facts(), OLD).ready, 'a sha that is not the head is never ready');

// P5: CodeRabbit's check run on the head stands in when there is no commit status.
{
  const run = (over) => ({ name: 'CodeRabbit', app: { slug: 'coderabbitai', name: 'CodeRabbit' }, status: 'completed', conclusion: 'success', output: { title: 'Finished' }, completed_at: t(31), ...over });
  const done = cr.checkRunAsStatus(run());
  check(done.state === 'success' && /review completed/i.test(done.description), 'a successful check run reads as a completed review');
  check(ready(facts({ statuses: [done] })).ready, 'a finished review seen only as a check run is ready');
  const limited = cr.checkRunAsStatus(run({ conclusion: 'neutral', output: { title: 'Review rate limited' } }));
  const rl = ready(facts({ statuses: [limited] }), HEAD, Date.parse(t(34)));
  check(!rl.ready && rl.reasons.join().includes('rate limited'), 'a neutral "Review rate limited" check run reads as the rate-limit status');
  for (const status of ['in_progress', 'queued']) {
    const st = cr.checkRunAsStatus(run({ status, conclusion: null }));
    const pending = ready(facts({ statuses: [st] }));
    check(st.state === 'pending' && /in progress/i.test(st.description) && !pending.ready && pending.kinds.join() === 'in-progress', `a check run ${status} reads as a review in progress (pending), a wait and not ready (${JSON.stringify(st)} ${JSON.stringify(pending.kinds)})`);
  }
  check(cr.isCodeRabbitRun(run()) && !cr.isCodeRabbitRun(run({ app: { slug: 'github-actions', name: 'GitHub Actions' } })) && !cr.isCodeRabbitRun(run({ app: undefined })) && !cr.isCodeRabbitRun(run({ name: 'lint' })), 'a check run counts as CodeRabbit'+"'s only when its name AND its GitHub App are CodeRabbit's");
  check(!cr.isCodeRabbitRun(run({ app: { slug: 'my-coderabbit-helper', name: 'CodeRabbit Helper', id: 1 } })) && cr.isCodeRabbitRun(run({ app: { id: 347564, slug: 'renamed' } })), 'a different app whose slug contains coderabbit is not CodeRabbit; the app id counts');
  check(!ready(facts({ statuses: [cr.checkRunAsStatus(run({ conclusion: 'failure', output: { title: 'Review failed' } }))] })).ready, 'a failed check run is not ready');
}

// Rate limit in the status description only, read a few minutes after it was reported (past 10
// minutes the fair-use rule below waives the review).
let r = ready(facts({ statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review rate limited', updated_at: t(31) }] }), HEAD, Date.parse(t(34)));
check(!r.ready && r.reasons.join().includes('rate limited'), `status-only rate limit is not ready (${r.reasons})`);
r = cr.report(1, facts({ statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review rate limited', updated_at: t(31) }], reviews: [{ id: 9, user: BOT, state: 'COMMENTED', commit_id: OLD, submitted_at: t(10), body: 'x' }] }), {}, Date.parse(t(34)));
check(r.state === 'rate-limited' && r.retrigger === 'push-only', `status-only rate limit reports rate-limited, push-only (${JSON.stringify(r)})`);
check(r.retriggerDue === true, `a status-only limit reported three minutes ago is due for a push retrigger (${JSON.stringify(r)})`);
r = cr.report(1, facts({ statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review rate limited', updated_at: new Date().toISOString() }], reviews: [{ id: 9, user: BOT, state: 'COMMENTED', commit_id: OLD, submitted_at: t(10), body: 'x' }] }), {});
check(r.state === 'rate-limited' && r.retriggerDue === false, `a status-only limit reported just now is not due yet (${JSON.stringify(r)})`);

// The fair-use rule (2026-10-13): a cooldown over 10 minutes counts CodeRabbit's review as approved;
// a shorter or unknown one is waited out, and a head still unreviewed 10 minutes after the limit was
// reported counts as reviewed too. Nothing else is waived. A rate-limited head: its status says so,
// the summary still covers the previous commit, and the notice carries the ETA when there is one.
const limitedAt = t(30);
const after = (min) => Date.parse(limitedAt) + min * MIN;
const limited = (eta, over = {}) =>
  facts({
    statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review rate limited', updated_at: limitedAt }],
    issueComments: [summary(OLD, eta == null ? ' Review rate limited.' : ` rate limited by coderabbit.ai. Next review available in: ${eta} minutes`)],
    reviews: [{ id: 51, user: BOT, state: 'COMMENTED', commit_id: OLD, submitted_at: t(10), body: 'Actionable comments posted: 0' }],
    ...over,
  });
r = ready(limited(8), HEAD, after(1));
check(!r.ready && r.kinds.includes('rate-limited') && !r.reviewWaived, `an 8-minute cooldown is not ready (${r.reasons})`);
check(cr.report(1, limited(8), {}, after(1)).state === 'rate-limited', '...it reports rate-limited, which --wait waits through');
r = ready(limited(25), HEAD, after(1));
check(r.ready && r.reviewWaived && r.reviewWaived.reason === 'rate-limited' && r.reviewWaived.cooldownMinutes === 25 && /approved/.test(r.reviewWaived.why), `a 25-minute cooldown with everything else green is ready, the review waived (${JSON.stringify(r)})`);
r = cr.report(1, limited(25), {}, after(1));
check(r.state === 'clean' && r.reviewWaived && r.reviewWaived.cooldownMinutes === 25, `...and reports clean, saying the review is waived (${JSON.stringify(r).slice(0, 200)})`);
r = ready(limited(25, { threads: { total: 1, nodes: [{ isResolved: false }] } }), HEAD, after(1));
check(!r.ready && r.reasons.join().includes('unresolved') && r.reviewWaived, `a 25-minute cooldown with an open thread is not ready (${r.reasons})`);
check(cr.report(1, limited(25, { threads: { total: 1, nodes: [{ isResolved: false }] } }), {}, after(1)).state === 'blocked', '...and reports blocked, not rate-limited: nothing is left to wait for');
r = ready(limited(null), HEAD, after(12));
check(r.ready && r.reviewWaived && r.reviewWaived.cooldownMinutes === null, `an unknown ETA reported 12 minutes ago is waived (${JSON.stringify(r)})`);
check(!ready(limited(null), HEAD, after(3)).ready, 'an unknown ETA reported 3 minutes ago is not');
check(ready(limited(8), HEAD, after(12)).ready, 'an 8-minute cooldown with the head still unreviewed 12 minutes on is waived');
check(ready(limited(25, { reviews: [{ id: 5, user: BOT, state: 'CHANGES_REQUESTED', commit_id: OLD, submitted_at: t(5), body: 'x' }] }), HEAD, after(1)).ready, "CodeRabbit's own stale request for changes is waived with its review");
check(!ready(limited(25, { reviews: [{ id: 2, user: { login: 'a-reviewer' }, state: 'CHANGES_REQUESTED', commit_id: OLD, submitted_at: t(5) }] }), HEAD, after(1)).ready, "a person's request for changes never is");
check(!ready(limited(25), OLD, after(1)).ready, 'a waived review never makes a sha that is not the head ready');

// Statuses newest first: an older "in progress" must not mask a newer "completed", and vice versa.
check(ready(facts({ statuses: [{ context: 'CodeRabbit', state: 'pending', description: 'Review in progress', updated_at: t(10) }, ...statusDone] })).ready, 'the newest CodeRabbit status decides');
check(!ready(facts({ statuses: [{ context: 'CodeRabbit', state: 'pending', description: 'Review in progress', updated_at: t(40) }, ...statusDone] })).ready, 'a newer in-progress status is not ready');
check(!ready(facts({ statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review skipped: 160 files exceed the limit of 150', updated_at: t(40) }] })).ready, 'a skipped review is not ready');
check(!ready(facts({ statuses: [] })).ready, 'no CodeRabbit status at all is not ready');
// A head skipped for want of a manual start, with no summary covering it: an action, not a wait.
const manualSkip = facts({ statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review skipped', updated_at: t(40) }], issueComments: [] });
r = ready(manualSkip);
check(r.kinds.includes('skipped') && !r.kinds.includes('in-progress') && r.reasons.join().includes('@coderabbitai review'), `a skipped head names the manual start and is not in progress (${r.kinds})`);
r = cr.report(1, manualSkip, {});
check(r.state === 'blocked', `...and reports blocked, so the loop acts instead of waiting it out (${r.state})`);

// Outside-diff findings in a review body on the head.
const outside = { id: 11, user: BOT, state: 'COMMENTED', commit_id: HEAD, submitted_at: t(29), body: '<details><summary>⚠️ Outside diff range comments (1)</summary> ... </details>' };
r = ready(facts({ reviews: [outside] }));
check(!r.ready && r.reasons.join().includes('outside-diff'), `outside-diff on the head is not ready (${r.reasons})`);
// ...followed seconds later by an empty APPROVED review on the same commit (seen in the wild).
r = ready(facts({ reviews: [outside, { id: 12, user: BOT, state: 'APPROVED', commit_id: HEAD, submitted_at: t(29), body: '' }] }));
check(!r.ready && r.reasons.join().includes('outside-diff'), 'a later empty APPROVED review does not hide the earlier outside-diff block');
// ...but the same block on an OLDER commit is history, already superseded (seen twice in the wild).
check(ready(facts({ reviews: [{ ...outside, commit_id: OLD }] })).ready, 'outside-diff on an older commit is ignored');

// The summary must have reached the head.
r = ready(facts({ issueComments: [summary(OLD)] }));
check(!r.ready && r.reasons.join().includes('covers'), 'a summary covering an older commit is not ready');
check(
  ready(facts({ issueComments: [{ user: BOT, updated_at: t(30), body: 'Reviewing files that changed from the base of the PR and between ' + OLD.slice(0, 7) + ' and ' + HEAD.slice(0, 7) + '.' }] })).ready,
  'without the marker, the "between <a> and <head>" line is accepted',
);
check(ready(facts({ issueComments: [] })).ready, 'no summary at all, but a completed status on the head: ready');
check(!ready(facts({ issueComments: [], statuses: [{ context: 'CodeRabbit', state: 'pending', description: 'Review in progress', updated_at: t(30) }] })).ready, 'no summary and no completed status is not ready');
// A summary whose marker lags behind a completed review of the head (seen: status "Review completed"
// four minutes after the summary's last edit, marker still on the previous commit).
check(ready(facts({ issueComments: [{ ...summary(OLD), updated_at: t(26) }] })).ready, 'a completed status on the head newer than a lagging summary counts as coverage');
// Outside-diff findings acknowledged by a person after the review.
const ack = (id, min) => ({ user: { login: 'a-dev', type: 'User' }, created_at: t(min), body: `Dispositions above. outside-diff reviewed: ${id}` });
check(ready(facts({ reviews: [outside], humanComments: [ack(11, 31)] })).ready, 'an acknowledged outside-diff review no longer blocks');
check(!ready(facts({ reviews: [outside], humanComments: [ack(11, 20)] })).ready, 'an acknowledgement posted BEFORE the review does not count');
check(!ready(facts({ reviews: [outside], humanComments: [ack(99, 31)] })).ready, 'an acknowledgement of a different review does not count');
// Outdated threads block like any other: CodeRabbit keeps one open when the finding still applies.
const thread = (login, isOutdated) => ({ isResolved: false, isOutdated, comments: { nodes: [{ author: { login } }] } });
check(!ready(facts({ threads: { total: 1, nodes: [thread('coderabbitai', true)] } })).ready, "an outdated, unresolved CodeRabbit thread still blocks (CodeRabbit keeps it open when the finding still applies)");
check(!ready(facts({ threads: { total: 1, nodes: [thread('coderabbitai', false)] } })).ready, 'a current CodeRabbit thread blocks');
check(!ready(facts({ threads: { total: 1, nodes: [thread('a-reviewer', true)] } })).ready, "a person's outdated thread still blocks");
// The kinds let the merge guard tell "still reviewing" (ask) from "findings open" (deny).
check(ready(facts({ statuses: [{ context: 'CodeRabbit', state: 'pending', description: 'Review in progress', updated_at: t(40) }] })).kinds.every((k) => k === 'in-progress'), 'still reviewing is reported as in-progress only');

// Threads and verdicts.
r = ready(facts({ threads: { total: 2, nodes: [{ isResolved: true }, { isResolved: false, isOutdated: true }] } }));
check(!r.ready && r.reasons.join().includes('1 unresolved'), 'an unresolved thread, outdated or not, is not ready');
check(!ready(facts({ threads: { total: 150, nodes: Array(100).fill({ isResolved: true }) } })).ready, 'more threads than were read is not ready');
const human = { login: 'a-reviewer' };
r = ready(facts({ reviews: [{ id: 1, user: human, state: 'CHANGES_REQUESTED', submitted_at: t(5), commit_id: OLD }] }));
check(!r.ready && r.reasons.join().includes('a-reviewer'), "a human's requested changes block");
check(
  ready(facts({ reviews: [{ id: 1, user: human, state: 'CHANGES_REQUESTED', submitted_at: t(5), commit_id: OLD }, { id: 2, user: human, state: 'APPROVED', submitted_at: t(20), commit_id: HEAD }] })).ready,
  'a later approval by the same reviewer clears it',
);

// CodeRabbit's verdict is read as GitHub reads it: its latest APPROVED, CHANGES_REQUESTED or DISMISSED
// review on any commit. An adoption PR (2026-10-13): round 1 requested changes, every later review on
// the head was COMMENTED, GitHub still showed changes requested, and this check read the PR as ready.
const changesAsked = { id: 5, user: BOT, state: 'CHANGES_REQUESTED', commit_id: OLD, submitted_at: t(5), body: 'x' };
r = ready(facts({ reviews: [changesAsked, { id: 7, user: BOT, state: 'COMMENTED', commit_id: HEAD, submitted_at: t(29), body: 'Actionable comments posted: 0' }] }));
check(!r.ready && r.reasons.join().includes('review 5') && r.kinds.includes('findings'), `CodeRabbit's request for changes on an older commit stands behind later COMMENTED reviews (${r.reasons})`);
check(ready(facts({ reviews: [changesAsked, { id: 8, user: BOT, state: 'APPROVED', commit_id: HEAD, submitted_at: t(29), body: '' }] })).ready, "CodeRabbit's APPROVED after its CHANGES_REQUESTED clears it");
check(ready(facts({ reviews: [{ ...changesAsked, state: 'DISMISSED' }] })).ready, 'a dismissed request for changes no longer blocks');
check(!ready(facts({ reviews: [{ id: 6, user: BOT, state: 'CHANGES_REQUESTED', commit_id: HEAD, submitted_at: t(29), body: 'x' }] })).ready, "CodeRabbit's CHANGES_REQUESTED on the head blocks");

// The report: clean only when ready; blocked vs unchanged; the empty-capture tell.
const review = { id: 21, user: BOT, state: 'COMMENTED', commit_id: HEAD, submitted_at: t(29), body: 'Actionable comments posted: 0' };
r = cr.report(1, facts({ reviews: [review] }), {});
check(r.state === 'clean', `ready + nothing unprocessed reports clean (${r.state})`);
r = cr.report(1, facts({ reviews: [review], threads: { total: 1, nodes: [{ isResolved: false }] } }), {});
check(r.state === 'blocked' && r.reasons.length === 1, `green but an open thread reports blocked (${JSON.stringify(r)})`);
r = cr.report(1, facts({ reviews: [review], issueComments: [summary(OLD)] }), {});
check(r.state === 'unchanged', `still reviewing reports unchanged (${r.state})`);
// Still reviewing AND an open thread from the last round: CodeRabbit resolves what the push fixed as
// it reviews, so this is still waiting, not blocked (2026-10-07: a poll stopped on `blocked`
// a minute into the re-review).
r = cr.report(1, facts({ reviews: [review], issueComments: [summary(OLD)], threads: { total: 1, nodes: [{ isResolved: false }] } }), {});
check(r.state === 'unchanged' && r.reasons.some((x) => /thread/.test(x)), `a re-review in progress reports unchanged even with open threads (${JSON.stringify(r)})`);
const bodyOnly = { ...review, body: 'Outside diff range comments (1) ' + 'x'.repeat(600) };
r = cr.report(1, facts({ reviews: [bodyOnly] }), {});
check(r.hash === cr.EMPTY_HASH && r.capturedNothing && r.state === 'blocked', `the empty-hash round is flagged and not clean (${JSON.stringify(r)})`);
const finding = { ...review, body: '<details>\n<summary>🤖 Prompt for AI Agents</summary>\n\n```\nFix the thing.\n```\n</details>' };
r = cr.report(1, facts({ reviews: [finding] }), {});
check(r.state === 'new' && r.findingsCount === 1 && r.promptText.includes('Fix the thing'), 'an unprocessed finding reports new with its prompt');
check(cr.report(1, facts({ reviews: [finding] }), { lastReviewId: '21', processedHash: r.hash }).state === 'clean', 'once committed, the same round is no longer new');
// A clean first round posts no review at all; reading that as `pending` kept --wait polling until it
// timed out. No review is judged on the head like any round.
r = cr.report(1, facts({ reviews: [] }), {});
check(r.state === 'clean' && r.head === HEAD, `no review, but a completed status covering the head: clean (${JSON.stringify(r)})`);
r = cr.report(1, facts({ reviews: [], issueComments: [], statuses: [{ context: 'CodeRabbit', state: 'pending', description: 'Review in progress', updated_at: t(30) }] }), {});
check(r.state === 'pending' && r.reasons.length > 0, `no review and CodeRabbit still reviewing: pending (${JSON.stringify(r)})`);
check(cr.report(1, facts({ reviews: [], statuses: [] }), {}).state === 'pending', 'no review and no CodeRabbit status yet: pending');
r = cr.report(1, facts({ reviews: [], threads: { total: 1, nodes: [{ isResolved: false }] } }), {});
check(r.state === 'blocked' && r.reasons.join().includes('unresolved'), `no review, CodeRabbit done, a thread still open: blocked, not pending (${JSON.stringify(r)})`);
// A head rate-limited before any review is reported as such, with when a push gets
// reviewed (ETA + 2 min after the notice), not as a bare 'pending'. A 5-minute ETA comes due before
// the 10-minute waiver would turn the head clean.
r = cr.report(1, limited(5, { reviews: [] }), {}, after(1));
check(r.state === 'rate-limited' && r.retrigger === 'push-only' && r.retriggerAfter === new Date(after(7)).toISOString() && r.retriggerDue === false, `no review, rate-limited: rate-limited with retriggerAfter (${JSON.stringify(r)})`);
r = cr.report(1, limited(5, { reviews: [] }), {}, after(8));
check(r.state === 'rate-limited' && r.retriggerDue === true, `no review, rate-limited, past ETA + buffer: due for a push (${JSON.stringify(r)})`);
// A notice from an earlier limit, older than the status's newer one by more than the slop, is stale:
// its ETA no longer applies, so the retrigger time runs from the status (+ 2 min).
r = cr.report(1, limited(5, { reviews: [], statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review rate limited', updated_at: t(50) }] }), {}, Date.parse(t(51)));
check(r.state === 'rate-limited' && r.waitSeconds === null && r.retriggerAfter === new Date(Date.parse(t(52))).toISOString(), `a stale rate-limit notice gives no ETA; the newer status's time is the base (${JSON.stringify(r)})`);
// CodeRabbit's reply in a thread is filed as a review of its own: empty, and newer than the round.
// Taken for the round, it hid that round's findings, 0 findings and the empty hash (an adoption PR,
// 2026-10-13).
const roundReview = { id: 41, user: BOT, state: 'COMMENTED', commit_id: HEAD, submitted_at: t(20), body: '**Actionable comments posted: 1**' };
const inline = { id: 801, pull_request_review_id: 41, user: BOT, body: '<details>\n<summary>🤖 Prompt for AI Agents</summary>\n\n```\nGuard the empty list.\n```\n</details>' };
const replyReview = { id: 42, user: BOT, state: 'COMMENTED', commit_id: HEAD, submitted_at: t(25), body: '' };
const reply = { id: 802, pull_request_review_id: 42, in_reply_to_id: 801, user: BOT, body: 'Understood, thanks for the context.' };
const replied = facts({ reviews: [roundReview, replyReview], reviewComments: [inline, reply], threads: { total: 1, nodes: [{ isResolved: false }] } });
r = cr.report(1, replied, {});
check(r.state === 'new' && r.latestReviewId === '41' && r.findingsCount === 1 && r.promptText.includes('Guard the empty list') && r.hash !== cr.EMPTY_HASH, `a reply's empty review does not hide the round's findings (${JSON.stringify(r).slice(0, 200)})`);
check(cr.report(1, replied, { lastReviewId: '41', processedHash: r.hash }).state === 'blocked', '...and once that round is committed, the reply does not reopen it');
// An approval, empty as CodeRabbit posts it, still closes the round before it: with no saved state,
// that round's prompts are not new again (a CodeRabbit review).
const approval = { id: 43, user: BOT, state: 'APPROVED', commit_id: HEAD, submitted_at: t(27), body: '' };
r = cr.report(1, facts({ reviews: [roundReview, approval], reviewComments: [inline] }), {});
check(r.state === 'clean' && r.latestReviewId === '43' && r.findingsCount === 0, `an empty approval after a round closes it (${JSON.stringify(r).slice(0, 200)})`);

// ETA phrasings.
const rl = (body) => cr.rateLimitInfo([{ user: BOT, updated_at: t(1), body }]);
check(rl('rate limited by coderabbit.ai ... Next review available in: 7 minutes').waitSeconds === 420, 'ETA: "Next review available in"');
check(rl('Review rate limited. Or wait 17 minutes for your next included review.').waitSeconds === 1020, 'ETA: "Or wait N minutes for your next included review"');
check(rl('all good') === null, 'no notice, no rate limit');

check(cr.extractBlocks('<summary>Prompt for all review comments with AI Agents</summary>\n```\nA\n```\n<summary>🤖 Prompt for AI Agents</summary>\n```md\nB\n```').join('|') === 'A|B', 'extractBlocks reads both classic shapes');

// The outside-diff shape (synthetic copy of a real review body): the outside-diff comment sits in a
// BLOCKQUOTE, `> ` on every line, prompt included, and the body ends with a "Prompt to fix review
// comments" box listing it. The deployed helper found neither, so the round read as empty.
const OUTSIDE_BODY = [
  '> [!CAUTION]',
  '> Some comments are outside the diff and can’t be posted inline due to GitHub limitations.',
  '> ',
  '> **⚠️ Outside diff range comments (1)**',
  '> ',
  '> <details>',
  '> <summary><em>🟡 Minor</em> · Keep a toggle available. · <code>src/panel.tsx:674</code></summary><blockquote>',
  '> ',
  '> <details>',
  '> <summary>🤖 Prompt for AI Agents</summary>',
  '> ',
  '> ```',
  '> Review comment at @src/panel.tsx at line 674:',
  '> Pass the shared toggle handler to the second table.',
  '> ```',
  '> ',
  '> </details>',
  '> </blockquote></details>',
  '',
  '---',
  '',
  '<details>',
  '<summary>🤖 Prompt to fix review comments</summary>',
  '',
  '```',
  'Outside diff comments:',
  'Review comments at @src/panel.tsx:',
  '- Line 674: Pass the shared toggle handler to the second table.',
  '```',
  '',
  '</details>',
].join('\n');
check(cr.extractBlocks(OUTSIDE_BODY).length === 2, 'both the quoted outside-diff prompt and the fix box are extracted');
check(cr.outsideDiffCount(OUTSIDE_BODY) === 1, 'the outside-diff count is read');
const outsideRound = { id: 31, user: BOT, state: 'COMMENTED', commit_id: HEAD, submitted_at: t(29), body: OUTSIDE_BODY };
r = cr.report(1, facts({ reviews: [outsideRound] }), {});
check(r.state === 'new' && r.outsideDiff === 1 && r.promptText.includes('Outside diff comments') && r.hash !== cr.EMPTY_HASH, `a round whose ONLY findings are outside the diff reports new, with them in the prompt (${JSON.stringify(r).slice(0, 200)})`);
// Without the fix box (older format), the quoted per-finding prompt is still found.
r = cr.report(1, facts({ reviews: [{ ...outsideRound, body: OUTSIDE_BODY.split('---')[0] }] }), {});
check(r.state === 'new' && r.promptText.includes('Pass the shared toggle handler'), 'the quoted per-finding outside-diff prompt alone is found');
// With an older consolidated issue-comment box that lacks them, the outside-diff prompts are added.
r = cr.report(
  1,
  facts({
    reviews: [{ ...outsideRound, body: OUTSIDE_BODY.split('---')[0] }],
    issueComments: [summary(), { user: BOT, updated_at: t(30), body: '<summary>Prompt for all review comments with AI Agents</summary>\n```\nInline finding X.\n```' }],
  }),
  {},
);
check(r.promptText.includes('Inline finding X') && r.promptText.includes('Pass the shared toggle handler'), 'a consolidated box without them still gets the outside-diff prompts added');

// ---- --skip: a finding left unfixed gets a reply with the reason AND its thread resolved ----------
// An open CodeRabbit thread keeps the PR at CHANGES_REQUESTED, which blocked a human's merge with two
// approvals on 2026-10-06; resolving alone, or a reply alone, is not the convention.
const threads = [
  { threadId: 'PRRT_open', commentId: 501, path: 'a.js', line: 3, resolved: false },
  { threadId: 'PRRT_done', commentId: 502, path: 'b.js', line: 9, resolved: true },
];
const REASON = 'Intended: the guard asks here on purpose, see the header comment.';
check(cr.planSkip(threads, '501', REASON).thread.threadId === 'PRRT_open', 'planSkip: a finding is named by its comment id');
check(cr.planSkip(threads, 'https://github.com/o/r/pull/1#discussion_r501', REASON).thread.threadId === 'PRRT_open', 'planSkip: ...or by its comment URL');
check(cr.planSkip(threads, 'PRRT_open', REASON).thread, 'planSkip: ...or by its thread id');
check(/reason/.test(cr.planSkip(threads, '501', '').error) && /reason/.test(cr.planSkip(threads, '501', 'nope').error), 'planSkip: a skip without a reason is refused');
check(/already resolved/.test(cr.planSkip(threads, '502', REASON).error), 'planSkip: a resolved thread is refused');
check(/no review thread/.test(cr.planSkip(threads, '999', REASON).error), 'planSkip: an unknown comment is refused');

(async () => {
  const calls = [];
  const FINDING_SHA = 'a'.repeat(40);
  let headNow = 'b'.repeat(40);
  const gqlThreads = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            totalCount: 2,
            nodes: [
              { id: 'PRRT_open', isResolved: false, isOutdated: false, path: 'a.js', line: 3, comments: { nodes: [{ databaseId: 501, url: 'u', originalCommit: { oid: FINDING_SHA }, author: { login: 'coderabbitai' }, body: '**🎯 Correctness** | **🟡 Minor**\n\n_Rename the flag._' }] } },
              { id: 'PRRT_done', isResolved: true, isOutdated: false, path: 'b.js', line: 9, comments: { nodes: [{ databaseId: 502 }] } },
            ],
          },
        },
      },
    },
  };
  const fakeGh = async (args) => {
    calls.push(args);
    if (args.includes('-X')) return JSON.stringify({ html_url: 'https://github.com/o/r/pull/7#discussion_r900' });
    if (args.some((a) => String(a).includes('resolveReviewThread'))) return JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    if (args[0] === 'pr' && args[1] === 'view') return JSON.stringify({ headRefOid: headNow });
    return JSON.stringify(gqlThreads);
  };
  const listed = await cr.readThreads(fakeGh, 7);
  check(listed[0].title === 'Rename the flag.' && listed[0].commentId === 501, `readThreads: names each thread by its finding, not its badge row (${JSON.stringify(listed[0])})`);
  const out = await cr.skipFinding(fakeGh, 7, '501', REASON);
  const post = calls.find((a) => a.includes('-X'));
  const resolve = calls.find((a) => a.some((x) => String(x).includes('resolveReviewThread')));
  check(out.state === 'skipped' && out.resolved, `skipFinding: reports the skip (${JSON.stringify(out)})`);
  check(post && post.includes('repos/{owner}/{repo}/pulls/7/comments/501/replies') && post.includes(`body=${REASON}`), 'skipFinding: replies to the finding with the reason');
  check(resolve && resolve.includes('threadId=PRRT_open'), 'skipFinding: ...and resolves its thread');
  calls.length = 0;
  const refused = await cr.skipFinding(fakeGh, 7, '502', REASON);
  check(refused.state === 'skip-refused' && !calls.some((a) => a.includes('-X') || a.some((x) => String(x).includes('resolveReviewThread'))), 'skipFinding: a refused skip writes nothing');
  check(cr.SKIP_DONE.has(out.state) && !cr.SKIP_DONE.has(refused.state), '--skip exits 0 once the reply is posted, and 1 when it is refused');
  // ---- --resolve: a fixed finding gets no reply; its thread is resolved once the fix is pushed -----
  calls.length = 0;
  const fixed = await cr.resolveFinding(fakeGh, 7, '501');
  check(fixed.state === 'resolved' && fixed.commentId === 501, `resolveFinding: reports the resolve (${JSON.stringify(fixed)})`);
  check(calls.some((a) => a.includes('threadId=PRRT_open') && a.some((x) => String(x).includes('resolveReviewThread'))), 'resolveFinding: resolves the thread');
  check(!calls.some((a) => a.includes('-X')), 'resolveFinding: ...and posts no reply');
  calls.length = 0;
  const notOpen = await cr.resolveFinding(fakeGh, 7, '502');
  check(notOpen.state === 'resolve-refused' && !calls.some((a) => a.some((x) => String(x).includes('resolveReviewThread'))), 'resolveFinding: a thread already resolved is refused, and nothing is written');
  // No fix can have reached a finding while the head is the commit it was made on (2026-10-20 review).
  check(listed[0].originalCommit === FINDING_SHA, `readThreads: keeps the commit each finding was made on (${listed[0].originalCommit})`);
  headNow = FINDING_SHA;
  calls.length = 0;
  const unfixed = await cr.resolveFinding(fakeGh, 7, '501');
  check(unfixed.state === 'resolve-refused' && /--skip 501/.test(unfixed.reason) && !calls.some((a) => a.some((x) => String(x).includes('resolveReviewThread'))), `resolveFinding: refused while the head is still the finding's commit, nothing written (${JSON.stringify(unfixed)})`);
  const open = { threadId: 'T', commentId: 9, resolved: false, outdated: false, originalCommit: FINDING_SHA };
  check(cr.planFixed([open], '9', FINDING_SHA).error, 'planFixed: the finding\'s own commit at the head is refused');
  check(cr.planFixed([open], '9', FINDING_SHA.slice(0, 12)).error, 'planFixed: ...however short the sha');
  check(cr.planFixed([{ ...open, outdated: true }], '9', FINDING_SHA).thread, 'planFixed: an outdated thread on that commit is taken (its lines changed)');
  check(cr.planFixed([open], '9', 'b'.repeat(40)).thread, 'planFixed: a newer head is taken');
  headNow = 'b'.repeat(40);
  // ---- the loop state is keyed by repository and PR ------------------------------------------------
  const one = await cr.loopStateFile(async () => 'org/one\n', 'cache', 4);
  const two = await cr.loopStateFile(async () => 'org/two\n', 'cache', 4);
  check(one !== two && one.endsWith('coderabbit-loop-org%2Fone-4.json'), `loopStateFile: two repositories' PR 4 keep separate state (${one})`);
  const ownerUnderscore = await cr.loopStateFile(async () => 'jo_acme/tools\n', 'cache', 4);
  const nameUnderscore = await cr.loopStateFile(async () => 'jo/acme_tools\n', 'cache', 4);
  check(ownerUnderscore !== nameUnderscore, `loopStateFile: an underscore in the owner or in the name never makes two repositories one (${ownerUnderscore})`);
  const unknown = await cr.loopStateFile(async () => { throw new Error('not a repository'); }, 'cache', 4);
  check(unknown.endsWith('coderabbit-loop-4.json'), 'loopStateFile: an unknown repository falls back to the PR number');
  // ---- --wait: one portable command polls until there is something to act on ----------------------
  const clock = () => {
    let ms = 0;
    return { now: () => ms, sleep: async (d) => void (ms += d) };
  };
  // Repeats its last state; after 50 polls it throws, so a wait that never gives up fails fast here.
  const seq = (...states) => {
    let i = 0;
    return async () => {
      if (i > 50) throw new Error('polled too long');
      return states[Math.min(i++, states.length - 1)];
    };
  };
  let c = clock();
  let polls = 0;
  check((await cr.waitForState(seq('pending', 'unchanged', 'new'), { ...c, everyMs: 1000, onPoll: () => polls++ })) === 'new' && polls === 3, 'waitForState: waits through pending and unchanged, returns the first actionable state');
  c = clock();
  polls = 0;
  check((await cr.waitForState(seq('rate-limited', 'rate-limited', 'clean'), { ...c, everyMs: 1000, onPoll: () => polls++ })) === 'clean' && polls === 3, 'waitForState: waits through a short cooldown, then returns what follows it');
  for (const s of ['blocked', 'clean']) {
    check((await cr.waitForState(seq(s), clock())) === s, `waitForState: ${s} ends the wait`);
  }
  c = clock();
  check((await cr.waitForState(seq('unchanged'), { ...c, maxMs: 10000, everyMs: 3000 })) === 'timeout' && c.now() <= 10000, 'waitForState: gives up as timeout within the limit');
  check((await cr.waitForState(async () => { throw new Error('gh down'); }, clock())) === 'error', 'waitForState: a helper failure ends the wait as error');

  // ---- --ready: the gate before a PR is called ready (twice one went to the developer with CI or
  // the review still open) ------------------------------------------------------------------------
  const prView = (over = {}) => ({ number: 8, state: 'OPEN', isDraft: false, headRefOid: HEAD, baseRefName: 'main', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', url: 'https://github.com/example-org/example/pull/8', ...over });
  const gate = ({ pr = {}, ...over } = {}, opts) => cr.judgePrReady({ pr: prView(pr), checks: [{ name: 'ci', state: 'SUCCESS', bucket: 'pass' }], required: ['ci'], facts: facts(), ...over }, opts);
  const kinds = (g) => (g.missing || []).map((m) => m.kind).join();
  let g = gate();
  check(g.ready && g.merge === `gh pr merge 8 --merge --match-head-commit ${HEAD} --repo example-org/example` && g.line.startsWith(`READY: PR #8 at ${HEAD}`) && !g.missing, `ready: CI green, the loop done, mergeable: READY with the exact merge line, naming the PR's repository (${JSON.stringify(g)})`);
  check(gate({}, { repo: 'o/r' }).merge.endsWith(' --repo o/r'), 'ready: the merge line names the repository it was asked about');
  check(gate({ pr: { url: undefined } }).merge === `gh pr merge 8 --merge --match-head-commit ${HEAD}`, 'ready: with no repository known, the merge line names none rather than a wrong one');
  g = gate({ checks: [{ name: 'ci', bucket: 'pending' }] });
  check(!g.ready && !g.merge && kinds(g) === 'wait' && g.line.startsWith('NOT READY') && /still running/.test(g.line), `ready: a required check still running is not ready, and waits (${g.line})`);
  g = gate({ checks: [{ name: 'ci', bucket: 'fail' }] });
  check(!g.ready && kinds(g) === 'fix', 'ready: a failed required check is something to fix');
  check(kinds(gate({ checks: [{ name: 'ci', bucket: 'skipping' }] })) === 'fix', 'ready: a skipped required check is not green');
  check(kinds(gate({ checks: [] })) === 'wait', 'ready: a required check that has not reported yet waits');
  check(!gate({ checks: [{ name: 'ci', bucket: 'pass' }, { name: 'ci', bucket: 'fail' }] }).ready, 'ready: every run of a required check must pass');
  check(kinds(gate({ required: [], checks: [] })) === 'fix', 'ready: with no required check known, CI green cannot be shown, so never ready');
  // Every check on the head counts, required or not (a PR once went to the developer with two red).
  g = gate({ checks: [{ name: 'ci', bucket: 'pass' }, { name: 'optional', bucket: 'fail' }] });
  check(!g.ready && !g.merge && kinds(g) === 'fix' && g.line.includes('check optional failed on the head; a PR is ready only with every check green'), `ready: a failed check that is not required is NOT READY, named (${g.line})`);
  check(kinds(gate({ checks: [{ name: 'ci', bucket: 'pass' }, { name: 'optional', bucket: 'cancel' }] })) === 'fix', 'ready: a cancelled check that is not required is something to fix');
  check(kinds(gate({ checks: [{ name: 'ci', bucket: 'pass' }, { name: 'optional', bucket: 'pending' }] })) === 'wait', 'ready: a check that is not required and still running waits');
  g = gate({ checks: [{ name: 'ci', bucket: 'pass' }, { name: 'optional', bucket: 'pass' }, { name: 'docs', bucket: 'skipping' }] });
  check(g.ready && g.line.includes('every check green'), `ready: every check green (a skipped optional one included) is READY (${g.line})`);
  g = gate({ pr: { mergeStateStatus: 'UNSTABLE' } });
  check(!g.ready && !g.merge && kinds(g) === 'wait' && /unstable/.test(g.line), `ready: GitHub's UNSTABLE is never READY (${g.line})`);
  g = gate({ facts: facts({ statuses: [{ context: 'CodeRabbit', state: 'pending', description: 'Review in progress', updated_at: t(40) }] }) });
  check(!g.ready && kinds(g) === 'wait', 'ready: CodeRabbit still reviewing waits');
  g = gate({ facts: facts({ threads: { total: 1, nodes: [{ isResolved: false }] } }) });
  check(!g.ready && kinds(g) === 'fix' && /unresolved/.test(g.line), 'ready: an open thread is something to fix');
  g = gate({ facts: facts({ reviews: [outside] }) });
  check(!g.ready && g.acknowledge && g.acknowledge[0] === 'gh pr comment 8 --repo example-org/example --body "outside-diff reviewed: 11"', `ready: outside-diff findings give the acknowledging comment to post once each is answered (${JSON.stringify(g.acknowledge)})`);
  check(kinds(gate({ pr: { mergeable: 'UNKNOWN' } })) === 'wait' && kinds(gate({ pr: { mergeable: 'CONFLICTING' } })) === 'fix' && kinds(gate({ pr: { mergeStateStatus: 'BEHIND' } })) === 'fix', 'ready: mergeability being computed waits; a conflict or a head behind its base is something to fix');
  check(!gate({ pr: { isDraft: true } }).ready && !gate({ pr: { state: 'MERGED' } }).ready, 'ready: a draft or a PR that is not open is never ready');
  // A branch rule GitHub enforces (a required review, a ruleset) reads BLOCKED with everything else green.
  g = gate({ pr: { mergeStateStatus: 'BLOCKED' } });
  check(!g.ready && !g.merge && kinds(g) === 'fix' && /branch rule/.test(g.line), `ready: BLOCKED with nothing else missing is a branch rule to meet, never READY (${g.line})`);
  g = gate({ pr: { mergeStateStatus: 'BLOCKED' }, checks: [{ name: 'ci', bucket: 'pending' }] });
  check(!g.ready && kinds(g) === 'wait', `ready: BLOCKED while a required check runs only waits, so --wait keeps waiting (${g.line})`);
  // Blocked only by a required approval: the developer gets the link, never a merge line.
  g = gate({ pr: { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' } });
  check(!g.ready && !g.merge && kinds(g) === 'approval' && g.awaitingApproval === 'https://github.com/example-org/example/pull/8' && g.line.startsWith('AWAITING APPROVAL: PR #8') && g.line.endsWith('https://github.com/example-org/example/pull/8'), `ready: blocked only by a required approval reads AWAITING APPROVAL with the link and no merge line (${JSON.stringify(g)})`);
  g = gate({ pr: { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }, checks: [{ name: 'ci', bucket: 'fail' }] });
  check(!g.awaitingApproval && g.line.startsWith('NOT READY'), 'ready: ...but with anything else to fix, it is NOT READY');
  check(kinds(gate({ pr: { mergeStateStatus: 'BLOCKED', reviewDecision: 'APPROVED' } })) === 'fix', 'ready: BLOCKED with the approval given is a branch rule to meet');
  g = gate({ pr: { mergeStateStatus: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED' } });
  check(!g.ready && !g.merge && kinds(g) === 'fix' && /changes requested by a reviewer/.test(g.line) && !/branch rule/.test(g.line), `ready: BLOCKED by a reviewer's requested changes says so, not a branch rule (${g.line})`);
  g = cr.judgePrReady({ pr: prView(), checks: [{ name: 'ci', bucket: 'pass' }], required: ['ci'], facts: limited(25) }, {}, after(1));
  check(g.ready && g.reviewWaived, 'ready: a review waived by the fair-use rule, with everything else green, is ready and says so');

  // Reading the facts: gh's own required checks plus the repo's list, and the checks' JSON even when
  // gh exits non-zero because one is pending.
  const ghStub = (answers) => async (args) => {
    const k = args.join(' ');
    let best = null;
    for (const p of Object.keys(answers)) if (k.startsWith(p) && (best === null || p.length > best.length)) best = p;
    if (best === null) throw new Error(`stub gh: no answer for ${k}`);
    const v = answers[best];
    if (v instanceof Error) throw v;
    return typeof v === 'string' ? v : JSON.stringify(v);
  };
  const pages = (xs) => [xs];
  const stub = ghStub({
    'pr view 8 --json number': prView(),
    'pr view 8 --json headRefOid': { headRefOid: HEAD, state: 'OPEN' },
    'pr checks 8 --json': Object.assign(new Error('some checks are still pending'), { stdout: JSON.stringify([{ name: 'ci', state: 'PENDING', bucket: 'pending' }]) }),
    'pr checks 8 --required': [{ name: 'ci' }],
    'api --paginate --slurp repos/{owner}/{repo}/pulls/8/reviews': pages([]),
    'api --paginate --slurp repos/{owner}/{repo}/pulls/8/comments': pages([]),
    'api --paginate --slurp repos/{owner}/{repo}/issues/8/comments': pages([summary()]),
    'api --paginate --slurp repos/{owner}/{repo}/commits/': pages(statusDone),
    'api graphql': { data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } },
  });
  const rf = await cr.readReadyFacts(stub, '8', ['lint']);
  check(rf.required.join() === 'ci,lint' && rf.checks[0].bucket === 'pending' && rf.pr.number === 8 && rf.facts.head === HEAD, `readReadyFacts: GitHub's required checks and the repo's, and the checks of a pending run (${JSON.stringify({ required: rf.required, checks: rf.checks })})`);
  // gh with no checks at all exits non-zero with no JSON: that alone is an empty list. Any other
  // failure (the network, auth, a rate limit) is an error, never "no required checks".
  const noChecks = ghStub({ 'pr checks 8 --json': new Error("no checks reported on the 'x' branch"), 'pr checks 8 --required': new Error("no required checks reported on the 'x' branch") });
  const rf0 = await cr.readReadyFacts(async (args) => (args[1] === 'checks' ? noChecks(args) : stub(args)), '8', ['lint']);
  check(rf0.checks.length === 0 && rf0.required.join() === 'lint', `readReadyFacts: gh reporting no checks is an empty list (${JSON.stringify({ checks: rf0.checks, required: rf0.required })})`);
  for (const which of ['--required', '--json']) {
    const down = async (args) => (args[1] === 'checks' && args.includes(which) ? Promise.reject(Object.assign(new Error('HTTP 502: Bad Gateway'), { stdout: '' })) : stub(args));
    let threw = null;
    try {
      await cr.readReadyFacts(down, '8', ['lint']);
    } catch (e) {
      threw = e;
    }
    check(threw && /502/.test(threw.message), `readReadyFacts: a failed gh pr checks ${which} is an error, not an empty list (${threw && threw.message})`);
  }
  g = cr.judgePrReady(rf);
  check(!g.ready && kinds(g) === 'wait,wait', `...judged: ci still running and lint not reported, both waits (${g.line})`);

  // --ready --wait: until READY, until something is left to fix, or the limit.
  const R = gate();
  const W = gate({ checks: [{ name: 'ci', bucket: 'pending' }] });
  const B = gate({ checks: [{ name: 'ci', bucket: 'fail' }] });
  const reports = (...xs) => {
    let i = 0;
    return async () => xs[Math.min(i++, xs.length - 1)];
  };
  c = clock();
  check((await cr.waitReady(reports(W, W, R), { ...c, everyMs: 1000 })).ready, 'waitReady: waits through running CI to READY');
  c = clock();
  let w = await cr.waitReady(reports(W, B, R), { ...c, everyMs: 1000 });
  check(!w.ready && kinds(w) === 'fix', 'waitReady: stops at something to fix, which waiting would not change');
  c = clock();
  w = await cr.waitReady(reports(W), { ...c, maxMs: 10000, everyMs: 3000 });
  check(!w.ready && w.timedOut && c.now() <= 10000, 'waitReady: gives up at the limit, saying so');
  c = clock();
  w = await cr.waitReady(reports(gate({ pr: { mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' } })), { ...c, everyMs: 1000 });
  check(w.awaitingApproval && c.now() === 0, 'waitReady: an approval waiting on a person ends the wait at once');
  let gone = null;
  try {
    await cr.waitReady(async () => { throw new Error('HTTP 401: Bad credentials (gh auth login)'); }, clock());
  } catch (e) {
    gone = e;
  }
  check(gone && /Bad credentials/.test(gone.message), `waitReady: a gh failure keeps gh's own message (${gone && gone.message})`);

  // The repo's own required checks: read for this checkout's PR, with or without --repo naming it.
  const cfgLoad = () => ({ ok: true, config: { ci: { requiredChecks: ['lint'] } } });
  const origin = (url) => ({ originUrl: () => url, load: cfgLoad });
  check(cr.configuredChecks('', '.', origin('')).join() === 'lint', 'configuredChecks: no --repo reads repo.json');
  check(cr.configuredChecks('Example-Org/Example', '.', origin('https://github.com/example-org/example.git\n')).join() === 'lint', 'configuredChecks: --repo naming this checkout\'s origin still reads repo.json');
  check(cr.configuredChecks('example-org/example', '.', origin('git@github.com:example-org/example.git')).join() === 'lint', 'configuredChecks: ...an ssh origin too');
  check(cr.configuredChecks('example-org/example', '.', origin('http://local_proxy@127.0.0.1:43123/git/example-org/example')).join() === 'lint', 'configuredChecks: ...and a cloud session\'s git proxy origin');
  check(cr.configuredChecks('example-org/other', '.', origin('https://github.com/example-org/example.git')).length === 0 && cr.configuredChecks('example-org/example', '.', origin('')).length === 0, 'configuredChecks: another repository, or no origin, reads none');

  // The command line: --repo anywhere, and `ready <pr>` for `<pr> --ready`.
  check(JSON.stringify(cr.parseArgs(['ready', '8', '--wait', '--repo', 'o/r'])) === JSON.stringify({ repo: 'o/r', pr: '8', mode: '--ready', rest: ['--wait'] }), 'parseArgs: `ready <pr>` is `<pr> --ready`, and --repo is read anywhere');
  check(cr.parseArgs(['8', '--merge-ready', 'abc1234', '--repo', 'o/r']).rest[0] === 'abc1234' && cr.parseArgs(['8', '--repo', 'not a repo']).error, 'parseArgs: --repo leaves the mode its arguments, and must be owner/name');
  {
    // P5: readFacts falls back to CodeRabbit's check run on the head when it has no commit status.
    const gh = async (args) => {
      const a = args.join(' ');
      if (args[0] === 'pr') return JSON.stringify({ headRefOid: HEAD, state: 'OPEN' });
      if (a.includes('graphql')) return JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { totalCount: 0, nodes: [] } } } } });
      if (a.includes('/check-runs')) return JSON.stringify([{ check_runs: [{ name: 'CodeRabbit', app: { slug: 'coderabbitai' }, status: 'completed', conclusion: 'success', output: { title: 'Finished' }, completed_at: t(31) }, { name: 'CodeRabbit lint', app: { slug: 'github-actions', name: 'GitHub Actions' }, status: 'completed', conclusion: 'success', output: { title: 'ok' }, completed_at: t(32) }, { name: 'ci', status: 'completed', conclusion: 'failure' }] }]);
      return JSON.stringify([[]]);
    };
    const rf = await cr.readFacts(gh, '5');
    check(rf.statuses.length === 1 && /review completed/i.test(rf.statuses[0].description), 'readFacts: no commit status, so the CodeRabbit check run (and only it) stands in');
  }
  {
    // A Claude Code cloud session: GraphQL is closed, so no thread query is sent, and the threads are
    // read from REST, as unverified while any review comment opened one.
    const calls = [];
    let comments = [];
    const gh = async (args) => {
      calls.push(args.join(' '));
      const a = args.join(' ');
      if (args[0] === 'pr') return JSON.stringify({ headRefOid: HEAD, state: 'OPEN' });
      if (a.includes('graphql')) throw new Error('HTTP 403: GitHub GraphQL is not available from Claude Code sessions');
      if (a.includes('/pulls/5/comments')) return JSON.stringify([comments]);
      if (a.includes('/check-runs')) return JSON.stringify([{ check_runs: [] }]);
      return JSON.stringify([[]]);
    };
    let rf = await cr.readFacts(gh, '5', { cloud: true });
    check(!calls.some((c) => c.includes('graphql')) && rf.threads.total === 0 && !rf.threads.unverified, 'cloud: no GraphQL call; no review comment means no thread');
    comments = [{ id: 501, path: 'a.js', line: 3, position: 4, original_commit_id: FINDING_SHA, user: { login: 'coderabbitai[bot]' }, html_url: 'https://github.com/o/r/pull/5#discussion_r501', body: '**🎯** | **🟡**\n\n_Rename the flag._' }, { id: 502, in_reply_to_id: 501, user: { login: 'dev' }, body: 'done' }];
    rf = await cr.readFacts(gh, '5', { cloud: true });
    check(rf.threads.total === 1 && rf.threads.unverified, `cloud: a review comment that replies to none opens a thread whose resolution is unknown (${JSON.stringify(rf.threads)})`);
    const r = cr.judgeReady(HEAD, { ...rf, statuses: [{ context: 'CodeRabbit', state: 'success', description: 'Review completed', updated_at: t(40) }], issueComments: [{ body: `final_review_risk_coverage:{"coveredCommitId":"${HEAD}"}`, updated_at: t(39) }] });
    check(!r.ready && r.kinds.join() === 'unverified' && /cannot be read here/.test(r.reasons[0]), `cloud: unverified threads keep the PR from reading ready, as their own kind (the merge guard asks) (${JSON.stringify(r)})`);
    const threads = await cr.readThreads(gh, 5, { cloud: true });
    check(threads.length === 1 && threads[0].commentId === 501 && threads[0].resolved === null && threads[0].threadId === null && threads[0].title === 'Rename the flag.', `cloud: --threads lists the threads REST shows, resolution unknown (${JSON.stringify(threads)})`);
    calls.length = 0;
    const skip = await cr.skipFinding(async (args) => (args.includes('-X') ? JSON.stringify({ html_url: 'reply-url' }) : gh(args)), 5, '501', REASON, { cloud: true });
    check(skip.state === 'skipped-unresolved' && skip.reply === 'reply-url' && skip.resolveOn.includes('discussion_r501') && !calls.some((c) => c.includes('graphql')), `cloud: --skip replies, and names the thread to resolve on the PR page (${JSON.stringify(skip)})`);
    check(cr.SKIP_DONE.has(skip.state), 'cloud: ...and exits 0, its reply posted, so a retry on a failure cannot post it twice');
    const res = await cr.resolveFinding(async (args) => (args[0] === 'pr' ? JSON.stringify({ headRefOid: 'b'.repeat(40) }) : gh(args)), 5, '501', { cloud: true });
    check(res.state === 'resolve-refused' && /closed to a cloud session/.test(res.reason), `cloud: --resolve is refused, with where to resolve it (${JSON.stringify(res)})`);
  }
  console.log(`coderabbit-prompt: ${pass}/${total} cases passed`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
