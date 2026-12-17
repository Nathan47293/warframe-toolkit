#!/usr/bin/env node
// Tests for the context autopilot (context-autopilot.js). Vendored by Marshal's sync.js; run
// directly (CI runs it through run-tests.js):
//   node .claude/hooks/context-autopilot.test.js
//
// What must hold, because each is a way compaction could hurt an agent or wedge a session:
//   - only writers (the main session and lead agents) are gated; a read-only agent hears nothing and
//     is never held;
//   - the meter reads the main model's own pass of an advisor turn, never their sum nor the advisor's,
//     and an image at a flat cost, never its base64 length;
//   - each writer hears about its own range once, when it opens (on a prompt, told to answer first),
//     and nothing before or after it, nor in plan mode; any compaction of its own ends that episode,
//     record or not, and so does a reading that falls back under the start with nothing held;
//   - compaction is held only until the agent saves a complete note, and never at or past the
//     deadline, after 30 minutes of holding, when the context cannot be read, in plan mode, on a
//     window under 1M, or right after another compaction;
//   - every compaction gets custom instructions, and only the agent at its own trigger gets its own
//     note: the main session, a subagent or a workflow agent, never one taken for another;
//   - while an orchestrated run is live, every compaction that may be the main session's names it;
//   - a note from before the episode is never called fresh: the summarizer hears it may be stale;
//   - after a compaction each agent gets its own first message, and nobody else's, with no pointer
//     to the note and no Jira sweep line;
//   - only Claude Code's own runs act (Cursor and Grok run these hooks too);
//   - with the `autopilot` feature unticked (agent.features), no notice, no hold and no instructions:
//     plain Claude Code behaviour.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ap = require('./context-autopilot.js');
const HOOK = path.join(__dirname, 'context-autopilot.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'autopilot-'));
// An empty home, so the developer's own ~/.claude/settings.json never reaches a test.
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });
// The features ticked (agent.features), in a global git config of the suite's own, never the developer's:
// the autopilot for every case but the one that checks it unticked.
const gitConfig = (value) => {
  const file = path.join(TMP, `features-${value || 'unset'}.gitconfig`);
  fs.writeFileSync(file, value ? `[agent]\n\tfeatures = ${value}\n` : '');
  return { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' };
};
const TICKED = gitConfig('autopilot');
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const SID = 'sess-1';
const T0 = 1800000000000;
const SEC = 1000;
const MIN = 60 * SEC;
let n = 0;
let ids = 0;

// Transcript entries as Claude Code writes them. `now` is injected, so every time that matters (an
// entry's timestamp, a file's mtime) is set relative to T0.
const iso = (t) => new Date(t).toISOString();
const usage = (t) => ({ input_tokens: 10, cache_read_input_tokens: t - 10, cache_creation_input_tokens: 0, output_tokens: 0 });
const ZERO = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
const asked = () => ({ type: 'user', message: { role: 'user', content: 'start' } });
const said = (tokens, { id = `msg${++ids}`, at = null, model = 'claude-opus-5-5' } = {}) => ({ type: 'assistant', ...(at == null ? {} : { timestamp: iso(at) }), message: { id, model, usage: usage(tokens), content: [] } });
const synthetic = (at) => ({ type: 'assistant', timestamp: iso(at), message: { id: `syn${++ids}`, model: '<synthetic>', usage: ZERO, content: [] } });
const apiError = (at) => ({ type: 'assistant', timestamp: iso(at), isApiErrorMessage: true, message: { id: `err${++ids}`, model: 'claude-opus-5-5', usage: ZERO, content: [] } });
const boundary = (at) => ({ type: 'system', subtype: 'compact_boundary', timestamp: iso(at), compactMetadata: { trigger: 'auto', preTokens: 800000 } });
const planMode = (file) => ({ type: 'attachment', attachment: { type: 'plan_mode', planFilePath: file, isSubAgent: false } });
const touch = (file, t) => fs.utimesSync(file, new Date(t), new Date(t));
const writeLines = (file, lines) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);
};
const appendLines = (file, lines) => fs.appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
const readJson = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
const writeNote = (file, body, mtime) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  if (mtime) touch(file, mtime);
};

// A throwaway project with a transcript whose last request used `tokens`, and its subagents.
function project({ tokens = 100000, model = 'claude-opus-5-5', repo = null, after = [] } = {}) {
  const root = path.join(TMP, `p${++n}`);
  fs.mkdirSync(path.join(root, '.agent-tooling'), { recursive: true });
  // The suite's numbers assume the 800k range; the toolkit default (400k) has its own checks in section 1.
  const cfg = { ...(repo || {}), claude: { compaction: { start: 800000, deadline: 900000 }, ...((repo && repo.claude) || {}) } };
  fs.writeFileSync(path.join(root, '.agent-tooling', 'repo.json'), JSON.stringify(cfg));
  const tx = path.join(root, 'transcripts', `${SID}.jsonl`);
  const dir = path.join(root, '.agent-tooling', 'handoff', SID);
  const p = { root, tx, dir, note: path.join(dir, 'main.md'), state: path.join(dir, 'main.state.json') };
  p.setTokens = (t, extra = []) => writeLines(tx, [asked(), said(t, { model }), ...extra]);
  p.lines = (lines) => writeLines(tx, lines);
  p.append = (...lines) => appendLines(tx, lines);
  p.setTokens(tokens, after);
  p.env = { CLAUDE_PROJECT_DIR: root, USERPROFILE: HOME, HOME, ...TICKED };
  p.call = (event, extra = {}, now = T0) => ap.run({ hook_event_name: event, session_id: SID, transcript_path: tx, cwd: root, ...extra }, p.env, now);
  p.tool = (extra = {}, now = T0) => p.call('PostToolUse', { tool_name: 'Read', tool_input: { file_path: path.join(root, 'x.txt') }, tool_response: 'ok', tool_use_id: `t${now}`, ...extra }, now);
  p.compact = (now = T0, extra = {}) => p.call('PreCompact', { trigger: 'auto', ...extra }, now);
  p.writeNote = (body, mtime) => writeNote(p.note, body, mtime);
  p.readState = () => readJson(p.state);
  p.markers = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /^generic\.\d+\.\d+$/.test(f)) : []);
  // A subagent (with `nest`, a workflow agent) of agent type `type`, whose last request used `tokens`,
  // last written at `at`. Claude Code records the type in a meta file beside the transcript.
  p.sub = (id, { tokens: t = 100000, model: m = 'claude-opus-5-5', nest = '', at = T0, type = 'lead' } = {}) => {
    const file = path.join(tx.replace(/\.jsonl$/, ''), 'subagents', ...nest.split('/').filter(Boolean), `agent-${id}.jsonl`);
    const s = { file, note: path.join(dir, `agent-${id}.md`), state: path.join(dir, `agent-${id}.state.json`) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: type, description: `a ${type}` }));
    s.setTokens = (tok, when = at) => {
      writeLines(file, [asked(), said(tok, { model: m })]);
      touch(file, when);
    };
    s.lines = (lines, when = at) => {
      writeLines(file, lines);
      touch(file, when);
    };
    s.append = (when, ...lines) => {
      appendLines(file, lines);
      touch(file, when);
    };
    s.touch = (when) => touch(file, when);
    s.tool = (extra = {}, now = T0) => p.tool({ agent_id: id, agent_type: type, ...extra }, now);
    s.writeNote = (body, mtime) => writeNote(s.note, body, mtime);
    s.readState = () => readJson(s.state);
    s.setTokens(t);
    return s;
  };
  return p;
}
const NOTE = `# Handoff\n\n${ap.COMPACTION_HEADING}\nTask X, step 3 of 5. Developer said: "keep going". Branch feat/x.\n\n${ap.FIRST_HEADING}\nRead first: a.js, b.md. Then finish step 3.\n`;
const NOTE_W = `# Handoff\n\n${ap.COMPACTION_HEADING}\nWorkflow step 2 of 4.\n\n${ap.FIRST_HEADING}\nRead first: w.js. Then finish step 2.\n`;
const ctxText = (out) => (out && out.json && out.json.hookSpecificOutput ? out.json.hookSpecificOutput.additionalContext : '');
const blocked = (out) => Boolean(out && out.json && out.json.decision === 'block');
const allowedText = (out) => (out && typeof out.text === 'string' ? out.text : '');
// An agent's own compaction instructions (its note's message, or the line saying there is none), as
// against the standing list alone, which a compaction nobody could place gets.
const ownText = (text) => /compaction message|No handoff note was saved/.test(text);

// ---- 1. Pure helpers ---------------------------------------------------------------------------------
const R = { start: 800000, deadline: 900000 };
check(ap.DEFAULTS.start === 550000 && ap.DEFAULTS.deadline === 650000, 'the toolkit default range is 550k-650k');
check(JSON.stringify(ap.rangeFor(ap.DEFAULTS, 1000000, null)) === JSON.stringify({ start: 550000, deadline: 650000 }), 'the default range on 1M is 550k-650k');
check(JSON.stringify(ap.rangeFor(ap.DEFAULTS, 200000, null)) === JSON.stringify({ start: 167000, deadline: 187000 }), 'on 200k the range opens at the real Claude Code trigger (167k), not a share of the 1M one');
check(ap.modelWindow('claude-opus-5-5', 1000) === 1000000, 'Opus 5.5 has a 1M window');
check(ap.modelWindow('claude-opus-5-5[1m]', 1000) === 1000000, 'a [1m] model has a 1M window');
check(ap.modelWindow('claude-haiku-4-5-20251001', 1000) === 200000, 'Haiku 4.5 has a 200k window');
check(ap.knownWindow('claude-haiku-5-5') === 1000000 && ap.modelWindow('claude-haiku-5-5', 1000) === 1000000, 'Haiku 5 has a 1M window');
check(ap.knownWindow('claude-haiku-4-5-20251001') === 200000, 'while Haiku 4.5 stays at 200k');
check(ap.modelWindow('claude-sonnet-4-6', 1000) === 200000, 'Sonnet 4.6 counts as 200k');
check(ap.modelWindow('mystery-model', 1000) === 200000, 'an unknown model counts as 200k');
check(ap.modelWindow('mystery-model', 300000) === 1000000, 'until the context proves it larger');
check(ap.knownWindow('claude-opus-5-5') === 1000000 && ap.knownWindow('mystery-model') === null, 'a known family has a known window; an unknown one has none');
check(ap.parseWindow('500k') === 500000 && ap.parseWindow('1M') === 1000000 && ap.parseWindow('200') === 200000 && ap.parseWindow('200000') === 200000 && ap.parseWindow('abc') === null && ap.parseWindow('') === null, 'window values parse the way Claude Code takes them');
check(JSON.stringify(ap.rangeFor(R, 1000000, null)) === JSON.stringify({ start: 800000, deadline: 900000 }), 'the default range on 1M is 800k-900k');
check(JSON.stringify(ap.rangeFor(R, 200000, null)) === JSON.stringify({ start: 167000, deadline: 187000 }), 'the same under an 800k-900k configuration: a 200k window opens at 167k');
{
  const p = project();
  for (const [model, window] of [['claude-haiku-4-5-20251001', 200000], ['claude-opus-5-5', 1000000]]) {
    check(ap.rangeFor(ap.DEFAULTS, window, null).start === ap.triggerFor(ap.DEFAULTS, p.env, p.root, model, window), 'the range opens where Claude Code compacts (' + window + ')');
  }
}
check(JSON.stringify(ap.rangeFor(R, 1000000, 500000)) === JSON.stringify({ start: 500000, deadline: 600000 }), 'an earlier trigger moves the range, same width');
check(JSON.stringify(ap.rangeFor(R, 1000000, 850000)) === JSON.stringify({ start: 800000, deadline: 900000 }), 'a later trigger does not move it');
{
  const p = project();
  check(ap.triggerFor(R, p.env, p.root, 'claude-opus-5-5', 1000000) === 800000, 'Claude Code compacts at 800k on a 1M window by default');
  check(ap.triggerFor(R, p.env, p.root, 'claude-haiku-4-5-20251001', 200000) === 167000, 'and at 167k on a 200k one');
  check(ap.triggerFor(R, { ...p.env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300k' }, p.root, 'claude-opus-5-5', 1000000) === 267000, "and at 267k under a developer's 300k window");
}
{
  const p = project({ repo: { claude: { compaction: { start: 600000, deadline: 700000 } } } });
  check(ap.readRange(p.root).start === 600000 && ap.readRange(p.root).deadline === 700000, 'repo.json sets the range');
  const q = project({ repo: { claude: { compaction: { start: 700000, deadline: 600000 } } } });
  check(ap.readRange(q.root).start === 550000, 'an inverted range in repo.json falls back to the default (the suite projects pin 800k)');
}
{
  const p = project();
  p.writeNote(`${ap.COMPACTION_HEADING}\nsomething\n`);
  const note = ap.readNote(p.note);
  check(!note.ok && note.missing.includes(ap.FIRST_HEADING), 'a note without its first-message section is incomplete');
  p.writeNote(`${ap.COMPACTION_HEADING}\n\n${ap.FIRST_HEADING}\nread a.js\n`);
  check(!ap.readNote(p.note).ok, 'an empty section is incomplete');
  p.writeNote(NOTE);
  check(ap.readNote(p.note).ok, 'both sections filled: complete');
}

// ---- 2. The meter ----------------------------------------------------------------------------------
{
  const p = project({ tokens: 50000 });
  check(ap.readContext(p.tx).tokens === 50000, 'the meter reads the last request');
  check(ap.readContext(p.tx, { pending: 'x'.repeat(40000), pendingId: 'new' }).tokens === 60000, 'plus the pending tool output (4 chars a token)');
  p.setTokens(50000, [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'held', content: 'y'.repeat(4000) }] } }]);
  const withHeld = ap.readContext(p.tx, { pending: 'y'.repeat(4000), pendingId: 'held' }).tokens;
  check(withHeld < 52000, 'a tool output the transcript already holds is not counted twice');
  p.setTokens(50000, [{ type: 'system', subtype: 'compact_boundary' }]);
  check(ap.readContext(p.tx).tokens === null, 'nothing since the last compaction: no reading');
  check(ap.readContext(path.join(p.root, 'missing.jsonl')).tokens === null, 'no transcript: no reading');
}
{
  const p = project();
  p.setTokens(50000, [synthetic(T0)]);
  check(ap.readContext(p.tx).tokens === 50000, 'a synthetic entry (zero usage) leaves the reading at the last real request, not near 0');
  p.setTokens(50000, [apiError(T0)]);
  check(ap.readContext(p.tx).tokens === 50000, 'and so does an API error entry');
  p.lines([asked(), said(10000, { id: 'old' }), boundary(T0), said(20000, { id: 'a', at: T0 + SEC }), said(20000, { id: 'a', at: T0 + SEC }), said(20000, { id: 'a', at: T0 + SEC }), synthetic(T0 + 2 * SEC), said(30000, { id: 'b', at: T0 + 3 * SEC }), synthetic(T0 + 4 * SEC)]);
  const r = ap.readContext(p.tx);
  check(r.turns === 2, 'turns since the boundary are distinct responses (three entries of one response are one turn), never synthetic entries nor anything before it');
  check(r.hasBoundary && r.boundaryTs === T0 && r.lastRealTs === T0 + 3 * SEC && r.tokens === 30000, 'and the boundary, its time, the last real answer and the reading come back');
  p.setTokens(50000, [planMode('/plans/old.md'), said(50000), planMode('/plans/new.md')]);
  const q = ap.readContext(p.tx);
  check(q.planFile === '/plans/new.md', 'the newest plan file is read');
  check(q.hasBoundary === false && q.boundaryTs === null, 'no boundary: none read');
}
{
  // An advisor turn, shaped as the real ones (3 Nov): the main model's passes, each re-reading the
  // whole context, around the advisor's own pass, on the same model; the top level sums the main
  // passes. The old meter read that sum: 803k at a real 402k.
  const pass = (type, total, output, extra = {}) => ({ type, input_tokens: 2, cache_read_input_tokens: total - output - 2, cache_creation_input_tokens: 0, output_tokens: output, ...extra });
  const turn = (iterations, top) => ({ type: 'assistant', message: { id: `adv${++ids}`, model: 'claude-opus-5-5', usage: { ...top, iterations }, content: [] } });
  const main1 = pass('message', 397600, 600);
  const advice = pass('advisor_message', 384000, 8000, { model: 'claude-opus-5-5' });
  const main2 = pass('message', 399400, 400);
  const p = project();
  p.lines([asked(), turn([main1, advice, main2], usage(397600 + 399400))]);
  check(ap.readContext(p.tx).tokens === 399400, `an advisor turn reads the main model's last pass, never the sum of its passes (${ap.readContext(p.tx).tokens})`);
  p.lines([asked(), turn([main1, advice], usage(397600))]);
  check(ap.readContext(p.tx).tokens === 397600 + 8000, `with the advisor's pass last: the main model's pass plus the advice it reads next, never the advisor's own input (${ap.readContext(p.tx).tokens})`);
  p.lines([asked(), turn([], usage(50000))]);
  check(ap.readContext(p.tx).tokens === 50000, 'no passes listed: the top level');
  p.lines([asked(), turn([advice], usage(50000))]);
  check(ap.readContext(p.tx).tokens === 50000, 'no main pass listed: the top level');
}
{
  // An image costs the model about 1,600 tokens whatever its base64 length: the old meter read a
  // screenshot as base64/4 (908k at a real 771k, 21 Oct; 927k at a real 757k, 4 Nov).
  const image = () => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(400000) } });
  const p = project({ tokens: 50000 });
  p.setTokens(50000, [{ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'shot', content: [image()] }] } }]);
  const shot = ap.readContext(p.tx).tokens;
  check(shot > 50000 + ap.IMAGE_TOKENS && shot < 50000 + ap.IMAGE_TOKENS + 100, `a screenshot in a tool result counts about ${ap.IMAGE_TOKENS} tokens, not its base64 (${shot})`);
  p.setTokens(50000, [{ type: 'user', message: { content: [image(), image(), image()] } }]);
  const pasted = ap.readContext(p.tx).tokens;
  check(pasted > 50000 + 3 * ap.IMAGE_TOKENS && pasted < 50000 + 3 * ap.IMAGE_TOKENS + 100, `three pasted images count three flat costs (${pasted})`);
  const q = project({ tokens: 795000 });
  check(q.tool({ tool_response: { type: 'image', file: { base64: 'A'.repeat(800000), type: 'image/png' } } }) === null && !q.readState().episodeTs, "a Read of an image file (the hook's pending output) opens no range by its base64 length");
}

// ---- 3. The range opens, and only then -------------------------------------------------------------
{
  const p = project({ tokens: 700000 });
  check(p.tool() === null, 'below the range: silence');
  check(p.call('UserPromptSubmit', { prompt: 'go' }) === null, 'below the range on a prompt: silence');
  p.setTokens(805000);
  const open = ctxText(p.tool({}, T0 + MIN));
  check(/compaction range \(800k to 900k\) is open/.test(open), 'the range opens with the notice');
  check(open.includes(p.note) && open.includes(ap.COMPACTION_HEADING) && open.includes(ap.FIRST_HEADING), 'the notice names the note and both sections');
  check(/memory/.test(open), "the main session's notice includes the memory step");
  check(/never run \/compact or \/context/.test(open) && /Never ask the developer/.test(open), 'and tells the agent never to involve the developer');
  check(/Keep working, and at your next good checkpoint/.test(open), 'on a tool call: keep working, save at the next checkpoint');
  check(/never this note/.test(open) && /Nothing your task list or Jira already hold/.test(open), 'the first-message section reads no note and repeats nothing the task list or Jira hold');
  check(p.tool({}, T0 + 2 * MIN) === null, 'no second notice at the same level');
  p.setTokens(851000);
  check(p.tool({}, T0 + 3 * MIN) === null, 'no reminder at half the range');
  p.setTokens(881000);
  check(p.tool({}, T0 + 4 * MIN) === null, 'nor at four fifths: the one notice is all');
}
{
  // A notice on the developer's prompt: the agent answers first and saves before its turn ends (the
  // hold covers the gap).
  const p = project({ tokens: 801000 });
  const open = ctxText(p.call('UserPromptSubmit', { prompt: 'next' }));
  check(/is open/.test(open) && /Answer the developer's prompt first\. Then, before this turn ends/.test(open) && !/Keep working/.test(open), 'a prompt can open the range too, and its notice says to answer the developer first');
  check(blocked(p.compact(T0 + SEC)), 'while the agent answers, compaction is held');
}
{
  const p = project({ tokens: 168000, model: 'claude-haiku-4-5-20251001' });
  check(/167k to 187k/.test(ctxText(p.tool())), 'a 200k model gets the range that opens at its real trigger');
}
{
  // No early notice: below the range the agent hears nothing, however close.
  const p = project({ tokens: 795000 });
  check(p.tool({}, T0) === null && !p.readState().episodeTs, 'just under the range: silence, and no episode');
  const q = project({ tokens: 155000, model: 'claude-haiku-4-5-20251001' });
  check(q.tool() === null, 'and on a 200k window just under its 167k start');
}
{
  // A false episode: the reading ran past the start, the agent saved, and the reading fell back with no
  // compaction under way (as the old meter's 803k at a real 402k did). The episode ends, so the next
  // range opens with its notice and the old note never counts as saved there.
  const p = project({ tokens: 805000 });
  check(/is open/.test(ctxText(p.tool({}, T0))), 'the range opens');
  p.writeNote(NOTE, T0 + MIN);
  p.setTokens(402000);
  check(p.tool({}, T0 + 2 * MIN) === null && !p.readState().episodeTs && !p.readState().notices, 'a reading back under the start, nothing held: the episode ends');
  p.setTokens(805000);
  check(/is open/.test(ctxText(p.tool({}, T0 + 60 * MIN))), 'the real range opens with its own notice');
  const out = p.compact(T0 + 61 * MIN);
  check(blocked(out), "and the false episode's note does not count as saved in it");
  // A held compaction is under way: a dip leaves the episode, and its 30-minute limit, alone.
  const q = project({ tokens: 805000 });
  q.tool({}, T0);
  check(blocked(q.compact(T0 + MIN)), 'held');
  q.setTokens(790000);
  q.tool({}, T0 + 2 * MIN);
  check(q.readState().episodeTs === T0 && q.readState().held === true && q.readState().firstHoldTs === T0 + MIN, 'a dip under the start during a hold keeps the episode and its hold');
  q.setTokens(805000);
  check(!blocked(q.compact(T0 + 32 * MIN)), 'so the 30-minute limit still counts from the first hold');
}
{
  // A note saved before the episode is never called fresh: the summarizer hears it may be stale and
  // that the conversation wins; the first message says the summary wins.
  const p = project({ tokens: 905000 });
  p.writeNote(NOTE, T0 - 60 * MIN);
  p.tool({}, T0);
  const text = allowedText(p.compact(T0 + MIN));
  check(text.includes('Task X, step 3 of 5') && /may be stale/.test(text) && /the conversation wins/.test(text), 'a stale note: its message still goes to the summarizer, marked as possibly stale');
  check(!/just now/.test(text) && !/already saved/.test(text), 'never as written just now, nor as already saved');
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 2 * MIN));
  check(/No handoff note was saved just before this compaction/.test(first) && /may be stale/.test(first) && /the summary wins/.test(first) && !first.includes('Read first: a.js'), 'and the first message says the older note may be stale, the summary winning');
}
{
  // Plan mode: no notice at all, since the note cannot be written there.
  const p = project({ tokens: 745000 });
  check(p.tool({ permission_mode: 'plan' }, T0) === null && p.readState().permissionMode === 'plan', 'plan mode: the mode is recorded');
  p.setTokens(805000);
  check(p.tool({ permission_mode: 'plan' }, T0 + MIN) === null, 'no open notice in plan mode');
  p.setTokens(860000);
  check(p.call('UserPromptSubmit', { prompt: 'go', permission_mode: 'plan' }, T0 + 2 * MIN) === null, 'nor on a prompt');
  check(/is open/.test(ctxText(p.tool({ permission_mode: 'default' }, T0 + 3 * MIN))), 'notices resume once the mode leaves plan');
  check(p.readState().permissionMode === 'default', 'and the new mode is recorded');
}
{
  // ExitPlanMode's own tool call leaves plan mode, though its payload may still name plan: a compaction
  // before the agent's next tool call is then a normal one, held for the note.
  const p = project({ tokens: 805000 });
  check(p.tool({ permission_mode: 'plan' }, T0) === null && p.readState().permissionMode === 'plan', 'in plan mode: silence');
  const left = ctxText(p.tool({ tool_name: 'ExitPlanMode', tool_input: { plan: 'the plan' }, permission_mode: 'plan' }, T0 + MIN));
  check(p.readState().permissionMode === 'default' && /is open/.test(left), 'ExitPlanMode leaves plan mode on its own call, and the range notice comes at once');
  const out = p.compact(T0 + 2 * MIN);
  check(blocked(out) && !(p.readState().compacting || {}).plan, 'so the next compaction is held for the note, not let through as a plan-mode one');
  const q = project({ tokens: 805000 });
  q.tool({ permission_mode: 'plan' }, T0);
  q.tool({ tool_name: 'ExitPlanMode', tool_input: { plan: 'the plan' }, permission_mode: 'acceptEdits' }, T0 + MIN);
  check(q.readState().permissionMode === 'acceptEdits', 'and the mode its payload names, when that is not plan, is the one recorded');
}
{
  // A subagent hears its own range, from its own transcript, about its own note.
  const p = project({ tokens: 300000 });
  const s = p.sub('a1', { tokens: 805000 });
  const open = ctxText(s.tool({}, T0));
  check(/compaction range \(800k to 900k\) is open/.test(open) && open.includes(path.join('handoff', SID, 'agent-a1.md')), 'a subagent hears its own range, naming its own note');
  check(!/memory/.test(open), "with no memory step (memory is the main session's)");
  check(s.readState().episodeTs === T0 && !fs.existsSync(p.state), "its state moves; the main session's does not");
  s.writeNote(`${ap.COMPACTION_HEADING}\nhalf a note\n`, T0 + MIN);
  const told = ctxText(s.tool({ tool_name: 'Write', tool_input: { file_path: s.note, content: '...' } }, T0 + MIN));
  check(/is missing "First message after compaction"/.test(told) && told.includes(s.note), 'a subagent writing an incomplete note of its own is told what is missing');
  const w = p.sub('w9', { tokens: 805000, nest: 'workflows/wf_x' });
  const wfDir = path.dirname(w.file);
  writeLines(path.join(wfDir, 'journal.jsonl'), [said(900000)]); // beside agent-w9.meta.json, from p.sub
  check(/is open/.test(ctxText(w.tool({}, T0))), 'a workflow agent is found under subagents/workflows/');
  check(JSON.stringify(ap.agentTranscripts(p.tx).map((t) => t.id).sort()) === JSON.stringify(['a1', 'w9']), 'and only agent-<id>.jsonl files count, never journal.jsonl or the .meta.json');
  check(p.tool({ agent_id: 'zz' }, T0) === null && !fs.existsSync(path.join(p.dir, 'agent-zz.state.json')), 'a subagent whose transcript cannot be found: silence, and no state');
  p.sub('xevil', { tokens: 805000 });
  const odd = ctxText(p.tool({ agent_id: 'x/../evil' }, T0));
  check(odd.includes(path.join(p.dir, 'agent-xevil.md')) && fs.existsSync(path.join(p.dir, 'agent-xevil.state.json')), 'an agent id is sanitized into its file name, so no path leaves the session folder');
}

// ---- 4. The gate -----------------------------------------------------------------------------------
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + MIN)), 'no note yet: the compaction is held');
  check(p.readState().held === true, 'and the hold is recorded');
  p.writeNote(NOTE, T0 + 2 * MIN);
  const out = p.call('PreCompact', { trigger: 'auto' }, T0 + 3 * MIN);
  check(!blocked(out) && allowedText(out).length > 0, 'the note is saved: the very next attempt compacts');
  const text = allowedText(out);
  check(text.startsWith('Custom instructions for this compaction'), 'with the standing instructions');
  check(text.includes('Task X, step 3 of 5') && /written at its checkpoint just now/.test(text), "and the agent's own compaction message, as fresh");
  check(!text.includes(p.note) && !/first thing to read/.test(text), 'never pointing the summary at the note: its message is carried, and nothing says to read it again');
  check(!text.includes('Read first: a.js'), 'but not the first message, which is for after');
}
{
  const p = project({ tokens: 805000 });
  p.writeNote(NOTE, T0 - 60 * MIN); // written long before the range opened
  p.tool({}, T0);
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + MIN)), 'a note older than the range does not count: held');
}
{
  // One session's hooks run at once (parallel tool calls), so a save must never rewrite the state file
  // in place: a reader that caught half of it would start again from an empty state.
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  const before = p.readState();
  const write = fs.writeFileSync;
  let inPlace = 0;
  fs.writeFileSync = function (file, data, ...rest) {
    if (path.resolve(String(file)) === path.resolve(p.state)) {
      inPlace++;
      write.call(fs, file, String(data).slice(0, 5), ...rest); // the write is cut short
      throw new Error('killed mid-write');
    }
    return write.call(fs, file, data, ...rest);
  };
  try {
    p.tool({}, T0 + MIN);
  } catch {
    // the cut-short write above, if the hook ever writes in place
  } finally {
    fs.writeFileSync = write;
  }
  let after = null;
  try {
    after = p.readState();
  } catch {}
  check(inPlace === 0 && after && after.episodeTs === before.episodeTs, 'a save replaces the state file whole, so a parallel hook never reads half of one');
  check(!fs.readdirSync(path.dirname(p.state)).some((f) => f.endsWith('.tmp')), 'and leaves no temp file behind');
}
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(`${ap.COMPACTION_HEADING}\nhalf a note\n`, T0 + MIN);
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + 2 * MIN)), 'an incomplete note does not count: held');
  const told = ctxText(p.call('PostToolUse', { tool_name: 'Write', tool_input: { file_path: p.note, content: '...' }, tool_response: 'ok' }, T0 + 3 * MIN));
  check(/is missing "First message after compaction"/.test(told), 'and writing it that way gets the agent told what is missing');
  p.writeNote(NOTE, T0 + 4 * MIN);
  check(p.call('PostToolUse', { tool_name: 'Write', tool_input: { file_path: p.note, content: '...' }, tool_response: 'ok' }, T0 + 5 * MIN) === null, 'a complete note: silence');
  check(!blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + 6 * MIN)), 'and the next attempt compacts');
}
{
  const p = project({ tokens: 905000 });
  p.tool({}, T0);
  const out = p.call('PreCompact', { trigger: 'auto' }, T0 + MIN);
  check(!blocked(out) && /No handoff note was saved/.test(allowedText(out)), 'at the deadline it compacts regardless, with instructions');
}
{
  const p = project({ tokens: 820000 });
  p.tool({}, T0);
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + MIN)), 'held at first');
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + 20 * MIN)), 'still held within 30 minutes');
  check(!blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + 32 * MIN)), 'never held beyond 30 minutes');
}
{
  const p = project({ tokens: 805000 });
  p.setTokens(805000, [{ type: 'system', subtype: 'compact_boundary' }]);
  const out = p.call('PreCompact', { trigger: 'auto' }, T0);
  check(!blocked(out) && allowedText(out).length > 0, 'a context it cannot read is never held, and still gets instructions');
}
{
  const p = project({ tokens: 120000 });
  const out = p.call('PreCompact', { trigger: 'manual', custom_instructions: 'focus on X' }, T0);
  check(!blocked(out) && allowedText(out).startsWith('Custom instructions'), "a developer's /compact always runs, with the instructions");
  check(p.readState().compacting && p.readState().compacting.ts === T0, 'and counts as the main session');
}
{
  // Claude Code tried to compact early (a developer's /autocompact): the range opens there.
  const p = project({ tokens: 520000 });
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0)), 'an early trigger opens the range and holds');
  check(/compaction range \(520k to 620k\) is open/.test(ctxText(p.tool({}, T0 + MIN))), 'and the agent hears about the moved range');
  p.setTokens(625000);
  check(!blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + 2 * MIN)), 'whose deadline moved with it');
}
{
  // An unknown model compacting under 200k has a 200k window, where nothing is held (too little room);
  // its range still opens where Claude Code tried, which the agent hears if that compaction never ran.
  const p = project({ tokens: 150000, model: 'mystery-model' });
  const out = p.call('PreCompact', { trigger: 'auto' }, T0);
  check(!blocked(out) && /No handoff note was saved for this compaction/.test(allowedText(out)), 'an unknown model compacting under 200k is not held, and gets its own instructions');
  p.append(said(150000, { model: 'mystery-model', at: T0 + MIN }));
  check(/compaction range \(150k to 170k\) is open/.test(ctxText(p.tool({}, T0 + 2 * MIN))), 'with the 200k range, moved to where it opened');
}
{
  // Live QA, 2026-10-09: a KNOWN 1M model with a small configured range (100k-140k) was taken for a
  // 200k model, so every compaction ran at once and the agent's own first message never came back.
  const p = project({ tokens: 105000, repo: { claude: { compaction: { start: 100000, deadline: 140000 } } } });
  check(/compaction range \(100k to 140k\) is open/.test(ctxText(p.tool({}, T0))), 'a known 1M model keeps its window under a small configured range');
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + MIN)), 'and its compaction is held until the save');
  p.writeNote(NOTE, T0 + 2 * MIN);
  check(!blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + 3 * MIN)), 'then runs right after it');
  check(/Your own first message/.test(ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 4 * MIN))), 'and the agent gets its own first message back');
}
{
  // A developer's own window outranks the repo's: the range opens where Claude Code starts compacting.
  const p = project({ tokens: 270000 });
  p.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = '300k';
  check(/compaction range \(267k to 367k\) is open/.test(ctxText(p.tool({}, T0))), "a developer's window variable opens the range at its trigger");
  check(blocked(p.call('PreCompact', { trigger: 'auto' }, T0 + MIN)), 'and holds there, not as "far below the range"');
  const q = project({ tokens: 470000 });
  fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.claude', 'settings.json'), JSON.stringify({ modelSettings: { 'claude-opus-5-5': { autoCompactWindow: 500000 } } }));
  check(/compaction range \(467k to 567k\) is open/.test(ctxText(q.tool({}, T0))), "a developer's /autocompact window for this model does too");
  fs.rmSync(path.join(HOME, '.claude'), { recursive: true, force: true });
  const r = project({ tokens: 270000 });
  fs.mkdirSync(path.join(r.root, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(r.root, '.claude', 'settings.local.json'), JSON.stringify({ autoCompactWindow: 300000 }));
  check(/compaction range \(267k to 367k\) is open/.test(ctxText(r.tool({}, T0))), "and so does a developer's local settings file");
}
{
  const p = project({ tokens: 300000 });
  const out = p.call('PreCompact', { trigger: 'auto' }, T0);
  check(!blocked(out) && /^Custom instructions/.test(allowedText(out)) && !ownText(allowedText(out)), 'far below the range: generic instructions only, never held');
  check(!fs.existsSync(p.state), 'and no state');
}
{
  // Plan mode: never held, and the summary and the first message point at the plan file.
  const p = project();
  p.lines([asked(), planMode('/plans/my-plan.md'), said(805000)]);
  p.tool({ permission_mode: 'plan' }, T0);
  check(p.readState().permissionMode === 'plan' && p.readState().planFile === '/plans/my-plan.md', 'plan mode and its plan file are recorded');
  const out = p.compact(T0 + MIN);
  check(!blocked(out) && allowedText(out).includes('`/plans/my-plan.md` as the first thing to re-read'), 'a plan-mode compaction is never held, and its instructions name the plan file');
  const rec = p.readState().compacting;
  check(rec && rec.plan === true && rec.planFile === '/plans/my-plan.md', 'its record carries the plan');
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 2 * MIN));
  check(/Re-read the plan file `\/plans\/my-plan\.md`, then continue planning/.test(first), 'and the first message says to re-read the plan file, then continue planning');
}
{
  // The meter saw plan mode before the plan file: the record takes the file from the agent's own reading.
  const p = project({ tokens: 805000 });
  p.tool({ permission_mode: 'plan' }, T0);
  check(p.readState().permissionMode === 'plan' && !p.readState().planFile, 'plan mode is recorded, with no plan file yet');
  p.lines([asked(), said(805000), planMode('/plans/late.md'), said(805000)]);
  const out = p.compact(T0 + MIN);
  const rec = p.readState().compacting;
  check(!blocked(out) && allowedText(out).includes('`/plans/late.md` as the first thing to re-read') && rec && rec.planFile === '/plans/late.md', "the record's plan file falls back to the one the agent's transcript names");
}
{
  // A plan file the transcript names after the agent's last tool call outranks the one the meter saw.
  const p = project();
  p.lines([asked(), planMode('/plans/first.md'), said(805000)]);
  p.tool({ permission_mode: 'plan' }, T0);
  check(p.readState().planFile === '/plans/first.md', 'the meter records the plan file it saw');
  p.append(planMode('/plans/second.md'), said(805000));
  const out = p.compact(T0 + MIN);
  const rec = p.readState().compacting;
  check(allowedText(out).includes('`/plans/second.md` as the first thing to re-read') && rec && rec.planFile === '/plans/second.md', "the record takes the plan file the agent's transcript names now over the one the meter recorded");
}
{
  // Compacting again within 3 turns of the last compaction: Claude Code is thrashing, never held.
  const p = project();
  p.lines([asked(), boundary(T0 - 10 * MIN), said(805000, { id: 'r1' }), said(805000, { id: 'r1' }), said(805000, { id: 'r1' })]);
  check(!blocked(p.compact(T0)), 'at its trigger one response after a compaction (three entries, one id): not held');
  const q = project();
  q.lines([asked(), boundary(T0 - 10 * MIN), said(700000, { id: 'r1' }), synthetic(T0 - 9 * MIN), synthetic(T0 - 8 * MIN), said(805000, { id: 'r2' })]);
  check(!blocked(q.compact(T0)), 'synthetic entries are no turns');
  const r = project();
  r.lines([asked(), boundary(T0 - 10 * MIN), said(600000, { id: 'r1' }), said(700000, { id: 'r2' }), said(805000, { id: 'r3' })]);
  check(blocked(r.compact(T0)), 'three real turns since: held as usual');
}

{
  // A3: a fresh note is said to be saved, so the summary never lists "overwrite the note" as a next step.
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + 2 * MIN);
  check(/already saved: the summary must not list saving or overwriting it as a next step/.test(allowedText(p.call('PreCompact', { trigger: 'auto' }, T0 + 3 * MIN))), 'a fresh note: the instructions say it is already saved');
}
{
  // A4: the first message stays under the desktop app's 10,000-character cap, however long the note.
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(`# Handoff

${ap.COMPACTION_HEADING}
x

${ap.FIRST_HEADING}
${'y'.repeat(30000)}
`, T0 + 2 * MIN);
  p.call('PreCompact', { trigger: 'auto' }, T0 + 3 * MIN);
  p.append({ type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 4 * MIN), compactMetadata: { trigger: 'auto', preTokens: 805000 } }, said(150000));
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 5 * MIN));
  check(first.length > 8000 && first.length <= 9500, 'the first message stays under the desktop app 10,000-character injection cap');
}
{
  // A2: an idle compaction (the last real turn 45+ minutes ago) gets the standing instructions and is never held.
  const idle = project({ tokens: 0 });
  idle.lines([asked(), said(805000, { at: T0 })]);
  idle.tool({}, T0);
  const out = idle.compact(T0 + 54 * MIN);
  check(!blocked(out) && allowedText(out).startsWith('Custom instructions for this compaction') && !idle.readState().held, 'an idle compaction is not held and gets the standing instructions');
  const rec = idle.readState().compacting;
  check(rec && rec.ts === T0 + 54 * MIN, 'an idle compaction is recorded like any other (so the first message and the archived summary follow)');
  idle.append({ type: 'system', subtype: 'compact_boundary', timestamp: iso(T0 + 55 * MIN), compactMetadata: { trigger: 'auto', preTokens: 805000 } }, said(150000));
  check(/just compacted/.test(ctxText(idle.call('SessionStart', { source: 'compact' }, T0 + 56 * MIN))), 'and SessionStart hands over its first message');
  const busy = project({ tokens: 0 });
  busy.lines([asked(), said(805000, { at: T0 })]);
  busy.tool({}, T0);
  check(blocked(busy.compact(T0 + 2 * MIN)), 'while one that follows a recent turn is held as before');
  // A prompt submitted 1 minute ago and not yet answered: the assistant's last timestamp is 60 minutes old, but the user is active.
  const prompted = project({ tokens: 0 });
  prompted.lines([asked(), said(805000, { at: T0 }), { type: 'user', timestamp: iso(T0 + 59 * MIN), message: { role: 'user', content: 'next' } }]);
  prompted.tool({}, T0);
  check(blocked(prompted.compact(T0 + 60 * MIN)), 'a compaction right after an unanswered prompt is held, not taken for an idle one');
}
// ---- 5. Who is compacting --------------------------------------------------------------------------
{
  // Main below its trigger, a workflow agent at its own: the workflow agent's gate, with its own note.
  const p = project({ tokens: 300000 });
  const w = p.sub('w1', { tokens: 805000, nest: 'workflows/wf_1', at: T0 - 2 * SEC });
  check(blocked(p.compact(T0)) && w.readState().held === true && !fs.existsSync(p.state), "main below its trigger, a workflow agent at its own: that agent's compaction is held");
  w.writeNote(NOTE_W, T0 + MIN);
  w.touch(T0 + 2 * MIN - SEC);
  const out = p.compact(T0 + 2 * MIN);
  check(!blocked(out) && allowedText(out).includes('Workflow step 2 of 4'), 'once it saves its own note, it compacts with its own compaction message');
  check(w.readState().compacting && w.readState().compacting.fresh === true && !fs.existsSync(p.state), 'and the record is its own');
}
{
  const p = project({ tokens: 805000 });
  touch(p.tx, T0 - 5 * SEC);
  p.sub('w2', { tokens: 200000, nest: 'workflows/wf_2', at: T0 - SEC });
  check(blocked(p.compact(T0)) && p.readState().held === true, 'main at its trigger, a newer workflow agent far below its own: main (the coordinator is not taken for the workflow agent)');
}
{
  const p = project({ tokens: 600000 });
  touch(p.tx, T0 - SEC);
  const w = p.sub('w3', { tokens: 805000, nest: 'workflows/wf_3', at: T0 - 5 * SEC });
  check(blocked(p.compact(T0)) && w.readState().held === true && !fs.existsSync(p.state), 'main the newest writer but below its trigger, a workflow agent at its own: the workflow agent');
}
{
  // Both at their triggers: the strictly newest writer, either way; an even tie is nobody's.
  const p = project({ tokens: 805000 });
  const s = p.sub('t1', { tokens: 805000, at: T0 - SEC });
  touch(p.tx, T0 - 3 * SEC);
  check(blocked(p.compact(T0)) && s.readState().held === true && !fs.existsSync(p.state), 'a tie goes to the newer writer: here the subagent');
  const q = project({ tokens: 805000 });
  const t = q.sub('t2', { tokens: 805000, at: T0 - 3 * SEC });
  touch(q.tx, T0 - SEC);
  check(blocked(q.compact(T0)) && q.readState().held === true && !fs.existsSync(t.state), 'and here the main session');
  const r = project({ tokens: 805000 });
  const u = r.sub('t3', { tokens: 805000, at: T0 - SEC });
  touch(r.tx, T0 - SEC);
  const out = r.compact(T0);
  check(!blocked(out) && /^Custom instructions/.test(allowedText(out)) && !ownText(allowedText(out)), 'an even tie: the standing instructions only, never held');
  check(!fs.existsSync(r.state) && !fs.existsSync(u.state), 'and nobody gets a record');
}
{
  const p = project({ tokens: 300000 });
  const s = p.sub('old', { tokens: 805000, at: T0 - 11 * SEC });
  check(!blocked(p.compact(T0)) && !fs.existsSync(s.state), 'a subagent at its trigger but last written over 10 s ago is not a candidate');
}
{
  const p = project({ tokens: 300000 });
  const s = p.sub('blind', { at: T0 - SEC });
  s.lines([asked()], T0 - SEC);
  const out = p.compact(T0);
  check(!blocked(out) && /^Custom instructions/.test(allowedText(out)) && !ownText(allowedText(out)) && !fs.existsSync(s.state), 'a recent subagent with no reading is never identified; with nobody at a trigger, the standing instructions');
  p.setTokens(805000);
  s.touch(T0 + MIN - SEC);
  check(blocked(p.compact(T0 + MIN)) && p.readState().held === true, 'and beside main at its trigger, main');
}
{
  // The half-start early trigger is the main session's only while no subagent is writing.
  const p = project({ tokens: 520000 });
  check(blocked(p.compact(T0)), 'main at 520k with no subagent writing: its early trigger holds');
  const q = project({ tokens: 520000 });
  q.sub('busy', { tokens: 100000, at: T0 - SEC });
  const out = q.compact(T0);
  check(!blocked(out) && !ownText(allowedText(out)) && !fs.existsSync(q.state), "with a subagent writing, the same compaction is nobody's: not held");
}
{
  // A main session whose own compaction is under way yields to a subagent at its trigger.
  const p = project({ tokens: 805000 });
  p.tool({}, T0 - 3 * MIN);
  p.writeNote(NOTE, T0 - 2 * MIN);
  check(!blocked(p.compact(T0 - MIN)) && p.readState().compacting, 'main compacts');
  touch(p.tx, T0);
  const s = p.sub('late', { tokens: 805000, at: T0 - SEC });
  check(blocked(p.compact(T0 + SEC)) && s.readState().held === true && !p.readState().held, 'and is passed over for a subagent at its trigger, though it wrote last');
}
{
  const p = project({ tokens: 300000 });
  const s = p.sub('named', { tokens: 805000, at: T0 - MIN });
  check(!blocked(p.compact(T0)) && !fs.existsSync(s.state), 'a stale subagent is nobody');
  check(blocked(p.compact(T0 + SEC, { agent_id: 'named' })) && s.readState().held === true, 'unless PreCompact names it with an agent_id (if Claude Code ever sends one)');
}
{
  // A 200k window leaves no room to wait: a Haiku 4.5 subagent at its 167k trigger is never held, and
  // still compacts with its own message once it has saved.
  const p = project({ tokens: 300000 });
  const s = p.sub('h1', { tokens: 168000, model: 'claude-haiku-4-5-20251001' });
  check(/167k to 187k/.test(ctxText(s.tool({}, T0))), 'the subagent hears its scaled range');
  s.writeNote(NOTE_W, T0 + MIN);
  s.setTokens(167000, T0 + 2 * MIN - SEC);
  const out = p.compact(T0 + 2 * MIN);
  check(!blocked(out) && allowedText(out).includes('Workflow step 2 of 4') && /written at its checkpoint just now/.test(allowedText(out)), 'at its trigger it compacts with its own fresh message');
  const q = project({ tokens: 300000 });
  const t = q.sub('h2', { tokens: 167000, model: 'claude-haiku-4-5-20251001', at: T0 - SEC });
  check(!blocked(q.compact(T0)) && t.readState().compacting, 'and is never held without one either');
}
{
  // Every PreCompact leaves a marker unless it holds or places the compaction with an agent.
  const p = project({ tokens: 300000 });
  p.compact(T0);
  check(p.markers().length === 1 && p.markers()[0].startsWith(`generic.${T0}.`), 'a compaction nobody could place leaves exactly one marker');
  const q = project({ tokens: 805000 });
  q.compact(T0);
  check(q.markers().length === 0, 'a hold leaves none');
  q.writeNote(NOTE, T0 + MIN);
  q.compact(T0 + 2 * MIN);
  check(q.markers().length === 0 && q.readState().compacting, 'and one placed with an agent becomes its record');
}
{
  // Only writers are gated: the main session and lead agents. A read-only agent (a reviewer, a scout)
  // cannot write a note, so it hears nothing and its compaction is nobody's.
  const p = project({ tokens: 300000 });
  const r = p.sub('rev', { tokens: 805000, type: 'reviewer', at: T0 - SEC });
  check(r.tool({}, T0 - SEC) === null && r.tool({ agent_type: '' }, T0 - SEC) === null && !fs.existsSync(r.state), 'a reviewer in its range hears nothing, whether its payload or its meta file names its type, and gets no state');
  const out = p.compact(T0);
  check(!blocked(out) && /^Custom instructions/.test(allowedText(out)) && !ownText(allowedText(out)), "a reviewer at its trigger is never held: its compaction is nobody's, with the standing instructions");
  check(!fs.existsSync(r.state) && !fs.existsSync(p.state) && p.markers().length === 1, 'so nobody gets a record, and the marker stays');
  const q = project({ tokens: 805000 });
  touch(q.tx, T0 - 3 * SEC);
  q.sub('scout1', { tokens: 805000, type: 'scout', at: T0 - SEC });
  check(!blocked(q.compact(T0)) && !fs.existsSync(q.state), "nor is the main session held for a newer scout's compaction");
  const l = project({ tokens: 300000 });
  const lead = l.sub('lead1', { tokens: 805000, at: T0 - SEC });
  check(/is open/.test(ctxText(lead.tool({ agent_type: '' }, T0 - 2 * SEC))), 'a lead hears its range, its type read from its meta file when the payload has none');
  check(blocked(l.compact(T0)) && lead.readState().held === true, 'and a lead at its trigger is held until it saves');
}
{
  // A non-writer's tool call names its type, so it stops there: no walk of subagents/ for its transcript.
  const p = project({ tokens: 300000 });
  const r = p.sub('ro1', { tokens: 805000, type: 'scout', nest: 'workflows/wf_ro' });
  const readdir = fs.readdirSync;
  let scans = 0;
  fs.readdirSync = function (dir, ...rest) {
    if (/subagents/.test(String(dir))) scans++;
    return readdir.call(fs, dir, ...rest);
  };
  let out;
  try {
    out = r.tool({}, T0);
  } finally {
    fs.readdirSync = readdir;
  }
  check(out === null && scans === 0 && !fs.existsSync(r.state), "a read-only agent's tool call stops at its payload's type, before any transcript scan, and gets no state");
}
{
  // A subagent at its trigger whose meta file is missing has no known type: its compaction is nobody's.
  const p = project({ tokens: 300000 });
  const s = p.sub('nometa', { tokens: 805000, at: T0 - SEC });
  fs.rmSync(s.file.replace(/\.jsonl$/, '.meta.json'));
  const out = p.compact(T0);
  check(!blocked(out) && /^Custom instructions/.test(allowedText(out)) && !ownText(allowedText(out)), 'a subagent at its trigger with no meta file is never held: the standing instructions only');
  check(!fs.existsSync(s.state) && !fs.existsSync(p.state), 'and nobody gets a record');
}

// ---- 5b. Live orchestrated runs ------------------------------------------------------------------------
{
  // While a run has an active task, the standing instructions name it and the main session's first step.
  const manifest = (common, run, tasks) => {
    fs.mkdirSync(path.join(common, 'agent-runs'), { recursive: true });
    const file = path.join(common, 'agent-runs', `${run}.json`);
    fs.writeFileSync(file, JSON.stringify({ run, style: 'working', destination: 'dev', tasks }));
    return file;
  };
  const p = project({ tokens: 300000 });
  const live = manifest(path.join(p.root, '.git'), 'fix-a1b2', { t1: { status: 'active' }, t2: { status: 'removed' } });
  manifest(path.join(p.root, '.git'), 'old-c3d4', { t1: { status: 'removed' } });
  const generic = allowedText(p.compact(T0));
  check(generic.includes('fix-a1b2') && generic.includes(live) && generic.includes('worktree.js result') && generic.includes('--save') && generic.includes('worktree.js progress') && !generic.includes('old-c3d4'), 'a compaction nobody could place names each live run, its manifest and the first step; a finished run is left out');
  check(/^- the exact next step\.$/m.test(generic) && generic.trim().endsWith('- the exact next step.'), 'and the standing list still ends with the exact next step');
  const q = project({ tokens: 805000 });
  const common = path.join(q.root, 'main-checkout.git');
  const wtGit = path.join(common, 'worktrees', 'lane');
  fs.mkdirSync(wtGit, { recursive: true });
  fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(q.root, '.git'), `gitdir: ${wtGit}\n`);
  manifest(common, 'wt-e5f6', { t1: { status: 'active' } });
  q.tool({}, T0 - 2 * MIN);
  q.writeNote(NOTE, T0 - MIN);
  const own = allowedText(q.compact(T0));
  check(own.includes('wt-e5f6') && own.includes('Task X, step 3 of 5'), "from a linked worktree the common dir's runs are found, and the main session's own compaction names them beside its message");
  const r = project({ tokens: 300000 });
  manifest(path.join(r.root, '.git'), 'lane-g7h8', { t1: { status: 'active' } });
  const lead = r.sub('ld', { tokens: 805000, at: T0 - SEC });
  lead.tool({}, T0 - 2 * MIN);
  lead.writeNote(NOTE_W, T0 - MIN);
  lead.touch(T0 - SEC);
  const leadText = allowedText(r.compact(T0));
  check(leadText.includes('Workflow step 2 of 4') && !leadText.includes('lane-g7h8'), "a lead's own compaction never carries the coordinator's run line");
  check(project().call('PreCompact', { trigger: 'manual' }, T0).text.includes('Custom instructions') && ap.liveRuns(path.join(TMP, 'nowhere')).length === 0, 'with no git dir there are no runs, and nothing breaks');
}

// ---- 5c. A lean first message --------------------------------------------------------------------------
{
  // Even in a repo with Jira, the first message after a compaction asks for no sweep (the sweep at
  // every prompt covers a fresh context) and points at no note: the agent's own first message is all.
  const jira = { schemaVersion: 1, name: 'J', branches: { production: 'main' }, jira: { projectKey: 'EX' } };
  const p = project({ tokens: 805000, repo: jira });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.call('PreCompact', { trigger: 'auto' }, T0 + 2 * MIN);
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN));
  check(first.includes('Read first: a.js, b.md. Then finish step 3.') && !/sweep|jira skill/i.test(first) && !first.includes(p.note), `a repo with Jira: the main session's first message is its own, with no sweep line and no pointer to the note (${first})`);
  const q = project({ tokens: 805000, repo: jira });
  q.tool({}, T0);
  q.call('PreCompact', { trigger: 'manual' }, T0 + MIN);
  check(!/sweep/.test(ctxText(q.call('SessionStart', { source: 'compact' }, T0 + 2 * MIN))), "nor with no note saved (a developer's /compact)");
}

// ---- 5d. The autopilot unticked: plain Claude Code ------------------------------------------------------
{
  const p = project({ tokens: 805000 });
  p.env = { ...p.env, ...gitConfig('') };
  check(p.tool({}, T0) === null, 'unticked: the range opens with no notice');
  check(p.compact(T0 + MIN) === null && p.compact(T0 + 2 * MIN, { trigger: 'manual' }) === null && p.call('PreCompact', { trigger: 'other' }, T0 + 3 * MIN) === null, 'unticked: no compaction is held or given instructions');
  check(p.call('SessionStart', { source: 'compact' }, T0 + 4 * MIN) === null && !(fs.existsSync(p.dir) && fs.readdirSync(p.dir).some((f) => /^generic\./.test(f))) && !p.readState().compacting, '...and no record of it, so no first message after');
  p.env = { ...p.env, ...gitConfig('jira, ship') };
  check(p.compact(T0 + 5 * MIN) === null, 'other features ticked, not the autopilot: still plain');
  p.env = { ...p.env, ...TICKED };
  check(p.compact(T0 + 6 * MIN) !== null, 'ticked again: the compaction gets its answer');
}
{
  // Unticked as the range opens: its one notice stays due, so ticking the autopilot in the range still gives it.
  const p = project({ tokens: 805000 });
  p.env = { ...p.env, ...gitConfig('') };
  check(p.tool({}, T0) === null && !p.readState().notices, 'unticked: the notice is not given, and stays due');
  p.env = { ...p.env, ...TICKED };
  check(/is open/.test(ctxText(p.tool({}, T0 + MIN))), 'ticked in the range: the next call gives the notice');
}
{
  // A compaction recorded while ticked, then unticked before it lands: no first message, but the record still clears.
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.compact(T0 + 2 * MIN);
  p.env = { ...p.env, ...gitConfig('') };
  check(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN) === null && p.readState().compacting.restored === true, 'unticked after the compaction: SessionStart hands over nothing, and marks it restored');
  p.call('PostCompact', { trigger: 'auto', compact_summary: 's' }, T0 + 3 * MIN);
  check(!p.readState().compacting && !p.readState().episodeTs, 'and the episode ends as usual');
  const q = project({ tokens: 805000 });
  q.tool({}, T0);
  q.writeNote(NOTE, T0 + MIN);
  q.compact(T0 + 2 * MIN);
  q.env = { ...q.env, ...gitConfig('') };
  q.append(boundary(T0 + 3 * MIN), said(50000, { at: T0 + 3 * MIN + SEC }));
  check(q.tool({}, T0 + 4 * MIN) === null && !q.readState().compacting && !q.readState().episodeTs, 'nor does the boundary path, which still clears the record');
  const r = project({ tokens: 805000 });
  r.tool({}, T0);
  r.env = { ...r.env, ...gitConfig('') };
  r.writeNote(`${ap.COMPACTION_HEADING}\nhalf a note\n`, T0 + MIN);
  check(r.call('PostToolUse', { tool_name: 'Write', tool_input: { file_path: r.note, content: '...' }, tool_response: 'ok' }, T0 + 2 * MIN) === null, 'unticked: an incomplete note gets no warning');
}

// ---- 6. After the compaction -----------------------------------------------------------------------
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.call('PreCompact', { trigger: 'auto' }, T0 + 2 * MIN);
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN));
  check(/just compacted automatically/.test(first) && first.includes('Read first: a.js, b.md. Then finish step 3.'), 'the agent gets its own first message, verbatim');
  check(!first.includes('Task X'), 'and not the compaction message');
  check(p.call('PostCompact', { trigger: 'auto', compact_summary: 'THE SUMMARY' }, T0 + 3 * MIN) === null, 'PostCompact stays silent');
  const archived = path.join(p.dir, 'main.summary-1.md');
  check(fs.existsSync(archived) && fs.readFileSync(archived, 'utf8') === 'THE SUMMARY', 'and archives the summary next to the note');
  const s = p.readState();
  check(!s.compacting && !s.episodeTs && !s.held && s.compactions === 1, 'the episode is over and the counter moved');
  check(p.call('SessionStart', { source: 'compact' }, T0 + 4 * MIN) === null, 'a second restore never happens');
  p.setTokens(30000);
  check(p.tool({}, T0 + 5 * MIN) === null, 'the next range starts from scratch');
}
{
  // The two after-compaction hooks in the other order.
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.call('PreCompact', { trigger: 'auto' }, T0 + 2 * MIN);
  p.call('PostCompact', { trigger: 'auto', compact_summary: 's' }, T0 + 3 * MIN);
  check(/Read first: a\.js/.test(ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN))), 'the restore works whichever after-hook runs first');
  check(!p.readState().compacting, 'and both clear the in-flight record');
}
{
  // A subagent's lone compaction: the quick path hands it its own first message and archive.
  const p = project({ tokens: 300000 });
  const s = p.sub('q1', { tokens: 805000 });
  s.tool({}, T0);
  s.writeNote(NOTE_W, T0 + MIN);
  s.touch(T0 + 2 * MIN - SEC);
  p.compact(T0 + 2 * MIN);
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN));
  check(first.includes('Read first: w.js') && !first.includes('a.js'), "a subagent's lone compaction: SessionStart hands it its own first message");
  p.call('PostCompact', { trigger: 'auto', compact_summary: 'SUB SUMMARY' }, T0 + 3 * MIN);
  const archived = path.join(p.dir, 'agent-q1.summary-1.md');
  check(fs.existsSync(archived) && fs.readFileSync(archived, 'utf8') === 'SUB SUMMARY' && !s.readState().compacting, 'and PostCompact archives its summary under its own name');
}
{
  // The same in the other hook order: PostCompact first, then SessionStart.
  const p = project({ tokens: 300000 });
  const s = p.sub('q2', { tokens: 805000 });
  s.tool({}, T0);
  s.writeNote(NOTE_W, T0 + MIN);
  s.touch(T0 + 2 * MIN - SEC);
  p.compact(T0 + 2 * MIN);
  const archived = path.join(p.dir, 'agent-q2.summary-1.md');
  check(p.call('PostCompact', { trigger: 'auto', compact_summary: 'SUB SUMMARY 2' }, T0 + 3 * MIN) === null && fs.existsSync(archived) && fs.readFileSync(archived, 'utf8') === 'SUB SUMMARY 2', "PostCompact first archives the subagent's summary under its own name");
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN));
  check(first.includes('Read first: w.js') && !first.includes('a.js') && !s.readState().compacting, 'and SessionStart after it still hands the subagent its own first message');
}
{
  const p = project({ tokens: 905000 });
  p.tool({}, T0);
  p.call('PreCompact', { trigger: 'auto' }, T0 + MIN);
  const first = ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 2 * MIN));
  check(/No handoff note was saved just before this compaction/.test(first), 'forced at the deadline: a standard first message');
}
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.call('PreCompact', { trigger: 'auto' }, T0 + 2 * MIN);
  check(p.call('SessionStart', { source: 'compact' }, T0 + 40 * MIN) === null, 'a restore long after the compaction it was for never happens');
}
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.call('PreCompact', { trigger: 'auto' }, T0 + MIN); // held
  check(p.call('SessionStart', { source: 'compact' }, T0 + 2 * MIN) === null, 'no restore while the compaction is still held');
}
{
  // A compaction nobody could place, just before: the quick path waits, and the agent's own next
  // tool call after its own boundary brings its first message (the exact path).
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.compact(T0 + 2 * MIN);
  fs.writeFileSync(path.join(p.dir, `generic.${T0 + 2 * MIN - SEC}.4242`), '');
  check(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN) === null, 'a compaction nobody could place in the last 10 minutes: SessionStart stays silent');
  check(p.call('PostCompact', { trigger: 'auto', compact_summary: 's' }, T0 + 3 * MIN) === null && !fs.existsSync(path.join(p.dir, 'main.summary-1.md')), 'and PostCompact archives nothing');
  check(p.tool({}, T0 + 3 * MIN + SEC) === null && p.readState().compacting, 'before its boundary the agent hears nothing');
  p.append(boundary(T0 + 4 * MIN), said(60000, { at: T0 + 4 * MIN + SEC }));
  check(/Read first: a\.js/.test(ctxText(p.tool({}, T0 + 5 * MIN))), "after it, the agent's next tool call brings its own first message");
  check(!p.readState().compacting && !p.readState().episodeTs, 'and the episode is over');
}
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.compact(T0 + 2 * MIN);
  const old = path.join(p.dir, `generic.${T0 - 11 * MIN}.4242`);
  fs.writeFileSync(old, '');
  check(/Read first: a\.js/.test(ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN))), 'a marker older than 10 minutes does not block the quick path');
  check(!fs.existsSync(old), 'and is pruned');
}
{
  // Main and a subagent compacting at once (bug 1): each gets its own first message, nobody else's.
  const p = project({ tokens: 805000 });
  const s = p.sub('b1', { tokens: 300000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  check(!blocked(p.compact(T0 + 2 * MIN)) && p.readState().compacting, 'main compacts');
  s.setTokens(805000, T0 + 2 * MIN + 5 * SEC);
  s.tool({}, T0 + 2 * MIN + 5 * SEC);
  s.writeNote(NOTE_W, T0 + 2 * MIN + 6 * SEC);
  s.touch(T0 + 2 * MIN + 9 * SEC);
  check(!blocked(p.compact(T0 + 2 * MIN + 10 * SEC)) && s.readState().compacting, 'then the subagent, while main is still compacting');
  check(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN) === null && p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN + SEC) === null, 'two compactions in flight: SessionStart hands nobody a message');
  check(p.call('PostCompact', { trigger: 'auto', compact_summary: 'x' }, T0 + 3 * MIN) === null && !fs.readdirSync(p.dir).some((f) => /summary/.test(f)), 'nor does PostCompact archive either summary');
  s.append(T0 + 4 * MIN, boundary(T0 + 3 * MIN), said(50000, { at: T0 + 4 * MIN }));
  const subFirst = ctxText(s.tool({}, T0 + 4 * MIN + SEC));
  check(subFirst.includes('Read first: w.js') && !subFirst.includes('a.js'), 'the subagent gets its own first message after its own boundary');
  check(p.tool({}, T0 + 4 * MIN + 2 * SEC) === null && p.readState().compacting, 'main, whose boundary has not come yet, still waits');
  p.append(boundary(T0 + 5 * MIN), said(60000, { at: T0 + 5 * MIN + SEC }));
  const mainFirst = ctxText(p.call('UserPromptSubmit', { prompt: 'go on' }, T0 + 6 * MIN));
  check(mainFirst.includes('Read first: a.js') && !mainFirst.includes('w.js'), 'then main gets its own, here on a prompt');
}
{
  // The agent answered again with no boundary: its compaction never ran, or was not its own.
  const p = project({ tokens: 805000 });
  p.call('PreCompact', { trigger: 'manual' }, T0);
  check(p.tool({}, T0 + SEC) === null && p.readState().compacting, 'while its compaction is in flight the agent hears nothing');
  p.append(said(806000, { at: T0 + MIN }));
  const out = ctxText(p.tool({}, T0 + 2 * MIN));
  check(/is open/.test(out) && !/just compacted/.test(out) && !p.readState().compacting, 'an orphan record is dropped with no first message, and the meter resumes');
}
{
  // A compaction with no record for the agent (nobody's) still ends its episode at its own boundary, so
  // the next range opens with its notice and this range's note never counts as saved there. The agent
  // is held first: a held episode outlives a dip in the reading, so only the boundary can end it.
  const p = project({ tokens: 805000 });
  check(/is open/.test(ctxText(p.tool({}, T0))), 'the range opens');
  check(blocked(p.compact(T0 + MIN / 2)) && p.readState().held === true, 'and its compaction is held');
  p.writeNote(NOTE, T0 + MIN);
  const s = p.sub('even', { tokens: 805000, at: T0 + 2 * MIN - SEC });
  touch(p.tx, T0 + 2 * MIN - SEC);
  check(!blocked(p.compact(T0 + 2 * MIN)) && !p.readState().compacting && !fs.existsSync(s.state), "an even tie: the compaction runs as nobody's");
  p.append(boundary(T0 + 3 * MIN), said(50000, { at: T0 + 3 * MIN + SEC }));
  check(p.tool({}, T0 + 4 * MIN) === null && !p.readState().episodeTs && !p.readState().notices, "the agent's own boundary ends its episode all the same");
  p.append(said(400000, { at: T0 + 50 * MIN }), said(600000, { at: T0 + 55 * MIN }), said(805000, { at: T0 + 60 * MIN }));
  check(/compaction range \(800k to 900k\) is open/.test(ctxText(p.tool({}, T0 + 61 * MIN))), 'so the next range opens with its notice');
  check(blocked(p.compact(T0 + 62 * MIN)), "and the last range's note does not count as saved in it");
}
{
  // Credited to another agent: the main session compacted, but a newer lead at its trigger got the record.
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  const l = p.sub('wrong', { tokens: 805000, at: T0 + 2 * MIN - SEC });
  l.tool({}, T0 + MIN);
  l.writeNote(NOTE_W, T0 + MIN + SEC);
  touch(p.tx, T0 + 2 * MIN - 3 * SEC);
  check(!blocked(p.compact(T0 + 2 * MIN)) && l.readState().compacting && !p.readState().compacting, 'a compaction credited to a newer lead');
  p.append(boundary(T0 + 3 * MIN), said(50000, { at: T0 + 3 * MIN + SEC }));
  check(p.tool({}, T0 + 4 * MIN) === null && !p.readState().episodeTs && !p.readState().notices, "still ends the main session's episode, whose boundary it was");
  check(l.readState().compacting && l.readState().episodeTs, "and leaves the lead's own record and episode alone");
}
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.compact(T0 + 2 * MIN);
  check(/Read first/.test(ctxText(p.call('SessionStart', { source: 'compact' }, T0 + 3 * MIN))) && p.readState().compacting.restored === true, 'restored at SessionStart, with no PostCompact yet');
  p.append(boundary(T0 + 3 * MIN), said(50000, { at: T0 + 4 * MIN }));
  check(p.tool({}, T0 + 5 * MIN) === null && !p.readState().compacting, 'the next tool call after the boundary clears it, with no second delivery');
}
{
  const p = project({ tokens: 805000 });
  p.tool({}, T0);
  p.writeNote(NOTE, T0 + MIN);
  p.compact(T0 + 2 * MIN);
  p.append(boundary(T0 + 3 * MIN), said(50000, { at: T0 + 4 * MIN }));
  check(p.tool({}, T0 + 40 * MIN) === null && !p.readState().compacting && !p.readState().episodeTs, 'a record older than 30 minutes is dropped, never delivered');
}
{
  // The first layout's flat files.
  const p = project();
  const dir = path.dirname(p.dir);
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, 'old-sess.md');
  const fresh = path.join(dir, 'new-sess.md');
  const keep = path.join(dir, 'README.txt');
  const oldTmp = path.join(dir, 'old-sess.state.json.4242.tmp'); // a save cut short before its rename
  const freshTmp = path.join(dir, 'new-sess.state.json.4343.tmp');
  for (const f of [old, fresh, keep, oldTmp, freshTmp]) fs.writeFileSync(f, 'x');
  const longAgo = new Date(T0 - 20 * 24 * 60 * MIN);
  fs.utimesSync(old, longAgo, longAgo);
  fs.utimesSync(keep, longAgo, longAgo);
  fs.utimesSync(oldTmp, longAgo, longAgo);
  fs.utimesSync(fresh, new Date(T0 - MIN), new Date(T0 - MIN));
  fs.utimesSync(freshTmp, new Date(T0 - MIN), new Date(T0 - MIN));
  check(p.call('SessionStart', { source: 'startup' }, T0) === null, 'session start is silent');
  check(!fs.existsSync(old) && fs.existsSync(fresh) && fs.existsSync(keep), 'and sweeps only its own notes older than 14 days');
  check(!fs.existsSync(oldTmp) && fs.existsSync(freshTmp), 'and its old temp files too');
}
{
  // Session folders: a whole folder goes once its newest entry is over 14 days old.
  const p = project();
  const hand = path.dirname(p.dir);
  const longAgo = T0 - 20 * 24 * 60 * MIN;
  const folder = (name, files, t = longAgo) => {
    const d = path.join(hand, name);
    fs.mkdirSync(d, { recursive: true });
    for (const f of files) {
      fs.writeFileSync(path.join(d, f), 'x');
      touch(path.join(d, f), t);
    }
    touch(d, t);
    return d;
  };
  const gone = folder('old-sess', ['main.md', 'main.state.json', 'main.summary-1.md', 'agent-a1.md', 'agent-a1.state.json', 'main.state.json.42.tmp', `generic.${longAgo}.42`]);
  const mixed = folder('mixed-sess', ['main.md']);
  fs.writeFileSync(path.join(mixed, 'agent-b.md'), 'x');
  touch(path.join(mixed, 'agent-b.md'), T0 - MIN);
  touch(mixed, longAgo);
  const odd = folder('odd-sess', ['main.md', 'notes.txt']);
  const mine = folder(SID, ['main.md', 'main.state.json']);
  const target = path.join(p.root, 'elsewhere');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'main.md'), 'x');
  touch(path.join(target, 'main.md'), longAgo);
  touch(target, longAgo);
  fs.symlinkSync(target, path.join(hand, 'link-sess'), 'junction');
  check(p.call('SessionStart', { source: 'startup' }, T0) === null, 'session start is silent');
  check(!fs.existsSync(gone), 'a session folder whose newest file is over 14 days old is removed, every known file in it');
  check(fs.existsSync(path.join(mine, 'main.md')) && fs.existsSync(path.join(mine, 'main.state.json')), "the current session's folder never is, however old");
  check(fs.existsSync(path.join(mixed, 'main.md')) && fs.existsSync(path.join(mixed, 'agent-b.md')), 'a folder with a fresh file is kept whole');
  check(fs.existsSync(path.join(odd, 'notes.txt')) && !fs.existsSync(path.join(odd, 'main.md')), 'an unknown file keeps itself and its folder');
  check(fs.existsSync(path.join(target, 'main.md')), 'and a link or junction named like a session folder is never followed');
}
{
  // One entry the sweep cannot read never stops the rest.
  const p = project();
  const hand = path.dirname(p.dir);
  fs.mkdirSync(hand, { recursive: true });
  const olds = ['a-sess.md', 'b-sess.md', 'c-sess.md'].map((f) => path.join(hand, f));
  for (const f of olds) {
    fs.writeFileSync(f, 'x');
    touch(f, T0 - 20 * 24 * 60 * MIN);
  }
  const stat = fs.statSync;
  let failed = 0;
  fs.statSync = function (file, ...rest) {
    if (!failed && olds.includes(path.resolve(String(file)))) {
      failed++;
      throw new Error('EPERM: the first old note cannot be read');
    }
    return stat.call(fs, file, ...rest);
  };
  try {
    p.call('SessionStart', { source: 'startup' }, T0);
  } finally {
    fs.statSync = stat;
  }
  check(failed === 1 && olds.filter((f) => fs.existsSync(f)).length === 1, 'an entry the sweep cannot read keeps only itself: the other old notes still go');
}

// ---- 7. Only Claude Code's own runs act --------------------------------------------------------------
{
  const p = project({ tokens: 805000 });
  const base = { hook_event_name: 'PostToolUse', session_id: SID, transcript_path: p.tx, tool_name: 'Read' };
  check(ap.isClaudeCode(base, p.env), "Claude Code's payload acts");
  check(!ap.isClaudeCode(base, { ...p.env, CURSOR_PROJECT_DIR: p.root }), "Cursor's run does not");
  check(!ap.isClaudeCode(base, { ...p.env, GROK_HOOK_EVENT: 'PostToolUse' }), "Grok's run does not");
  check(!ap.isClaudeCode({ ...base, hookEventName: 'PostToolUse' }, p.env), "a camelCase (Grok) payload does not");
  check(!ap.isClaudeCode({ ...base, conversation_id: 'c' }, p.env), "a Cursor payload does not");
  check(!ap.isClaudeCode(base, {}), 'nor anything without CLAUDE_PROJECT_DIR');
  check(!ap.isClaudeCode({ ...base, hook_event_name: 'PreToolUse' }, p.env), 'nor another event');
  check(!ap.isClaudeCode({ ...base, transcript_path: '' }, p.env), 'nor a payload with no transcript');
}

// ---- 8. The real process: stdin, stdout, exit code -------------------------------------------------
{
  const p = project({ tokens: 805000 });
  const env = { ...process.env, CLAUDE_PROJECT_DIR: p.root, USERPROFILE: HOME, HOME, ...TICKED };
  delete env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  delete env.CURSOR_PROJECT_DIR;
  delete env.GROK_HOOK_EVENT;
  delete env.CURSOR_VERSION;
  const spawn = (payload, extraEnv = {}) => spawnSync(process.execPath, [HOOK], { input: typeof payload === 'string' ? payload : JSON.stringify(payload), env: { ...env, ...extraEnv }, encoding: 'utf8' });
  const base = { session_id: SID, transcript_path: p.tx, cwd: p.root };
  let r = spawn({ ...base, hook_event_name: 'PostToolUse', tool_name: 'Read', tool_input: {}, tool_response: 'ok' });
  check(r.status === 0 && JSON.parse(r.stdout).hookSpecificOutput.hookEventName === 'PostToolUse', 'the notice goes out as hookSpecificOutput JSON');
  r = spawn({ ...base, hook_event_name: 'PreCompact', trigger: 'auto' });
  check(r.status === 0 && JSON.parse(r.stdout).decision === 'block', 'a hold goes out as a block decision');
  p.writeNote(NOTE);
  r = spawn({ ...base, hook_event_name: 'PreCompact', trigger: 'auto' });
  check(r.status === 0 && r.stdout.startsWith('Custom instructions') && !r.stdout.trim().startsWith('{'), 'instructions go out as PLAIN text, the one form the summarizer reads');
  r = spawn(`﻿${JSON.stringify({ ...base, hook_event_name: 'SessionStart', source: 'compact' })}`);
  check(r.status === 0 && /just compacted/.test(JSON.parse(r.stdout).hookSpecificOutput.additionalContext), 'a BOM-prefixed payload (Windows PowerShell) is read');
  r = spawn('not json');
  check(r.status === 0 && r.stdout === '', 'unreadable input: no output, exit 0');
  r = spawn({ ...base, hook_event_name: 'PreCompact', trigger: 'auto' }, { CURSOR_PROJECT_DIR: p.root });
  check(r.status === 0 && r.stdout === '', 'under Cursor: nothing');
}

console.log(`context-autopilot: ${pass}/${total} passed`);
