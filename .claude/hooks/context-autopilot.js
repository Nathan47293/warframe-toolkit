#!/usr/bin/env node
// Context autopilot (Claude Code only). Compaction becomes automatic and safe: the developer never runs
// /context or /compact, and every agent comes out of every compaction as competent as it went in.
// Vendored by Marshal's sync.js; registered in .claude/settings.json on PostToolUse,
// UserPromptSubmit, PreCompact, PostCompact and SessionStart.
//
// How it works (each fact below was measured live on Claude Code 2.1.280 and 2.1.295, 2026-10):
//   - Every agent has its own files in .agent-tooling/handoff/<session>/: `main` for the main session,
//     `agent-<agent_id>` for a subagent or a workflow agent. Each has its handoff note (<agent>.md),
//     its state (<agent>.state.json) and its archived summaries (<agent>.summary-N.md).
//   - The compaction RANGE opens at `start` tokens of context (default 550k on a 1M-window model) and
//     closes at `deadline` (default 650k); a smaller window opens the range at Claude Code's real trigger (167k on 200k). The generated settings set
//     autoCompactWindow = start + 33k, so Claude Code itself starts trying to compact at `start`.
//   - The meter reads the main model's own last pass of the last request (a reply's usage can also
//     carry the advisor's pass) and counts an image at a flat 1,600 tokens, never its base64 length.
//   - When the range opens, the agent is told once (PostToolUse or UserPromptSubmit
//     additionalContext, which it sees) to pick its next good checkpoint and save: durable facts to
//     memory (the main session only), and its handoff note with two sections, "Compaction message"
//     and "First message after compaction". When the notice comes with the developer's prompt, it
//     answers the developer first and saves before its turn ends. A reading that falls back under
//     the start with no compaction under way ends the episode: a note counts as saved only when it
//     was written in the episode that the compaction ends.
//   - Claude Code retries compaction before every request while it is over its trigger. Until the note
//     is saved this hook holds each attempt (PreCompact block, which the agent never sees); the first
//     request after the save compacts. At the deadline, or after 30 minutes of holding, it never holds.
//   - Idle compaction (the last real turn 45+ minutes ago, as the desktop app does) is not the size trigger: it is never held, and is recorded like any other compaction (first message, archived summary).
//   - Plan mode gets no notice and no hold (the note cannot be written there): the summary names the
//     plan file to re-read. Also never held: a window under 1M (too little room to wait) and a
//     compaction fewer than 3 turns after the last one (Claude Code is thrashing).
//   - PreCompact, SessionStart(compact) and PostCompact carry the main session's payload whoever
//     compacts; only tool calls carry `agent_id` and `agent_type`. So PreCompact reads each
//     candidate's own context: the main session always, and every subagent or workflow agent whose
//     transcript (subagents/, three levels deep) was written in the last 10 seconds. A candidate is at
//     its trigger from 95% of it; one whose own compaction is already in flight yields to one whose is
//     not. One at a trigger is the agent compacting; of several, the one written last, and an even
//     tie is nobody's. With nobody at a trigger, it is the main session when no subagent transcript
//     was written in the last 10 seconds (and from half its range start the gate can still hold it:
//     Claude Code's own trigger came first, so the range opens there), and nobody otherwise.
//   - Only writers are gated: the main session and lead agents (`agent_type` `lead`), which write the
//     note. Any other agent gets no notices, and its compaction is treated like nobody's: the
//     read-only types (scout, verifier, reviewer, Plan, Explore) cannot write a note, and the others
//     (general-purpose, fork, workflow-subagent) have Write and Edit but are short helpers this
//     toolkit never runs as writers, so they are left out by choice. Nobody's compaction gets the
//     standing instructions and no hold.
//   - While an orchestrated run is live in this repository (a manifest under the git common dir's
//     agent-runs/ with an active task), the standing instructions name its id and manifest, and the
//     main session's first step after the compaction: saving each run's result with worktree.js.
//   - A compaction an agent has no record of (nobody's, or one credited to another agent) still ends
//     that agent's episode, once its own transcript shows the boundary.
//   - Every compaction gets custom instructions. Plain text a PreCompact hook prints is what the
//     summarizer follows (JSON forms are ignored), and once custom instructions are present a project's
//     own "Compact instructions" are not followed; so the standing list always goes out, with the
//     agent's own compaction message when there is one.
//   - The handoff note reaches the next context once: its compaction message through the summary, its
//     first message through the hook, and no line tells either to read the note (Claude Code also
//     re-attaches a recently written file on its own, which no hook can stop).
//   - After the compaction the agent gets its own first message, verbatim. SessionStart(compact) hands
//     it over at once when exactly one agent's compaction is in flight and no compaction nobody could
//     place ran in the last 10 minutes; otherwise the agent's own next tool call or prompt does, once
//     its transcript shows the compaction. PostCompact archives the summary next to the note, under
//     the same exactly-one rule.
//   - No Jira sweep line: the sweep at every prompt (the stop check holds for it) covers a fresh context.
//   - It is the `autopilot` feature (`git config --global agent.features`, lib/features.js): unticked,
//     no notice and no compaction is held or given instructions, which is plain Claude Code behaviour.
//     The setting is read only where it matters (in the range while its one notice is still due, at a
//     compaction, for the first message after one, at a write to the note), never on an ordinary call
//     below the range.
//   - Cursor and Grok also run .claude/settings.json hooks; this script acts only under Claude Code.
// Any error: no output, exit 0, which is plain Claude Code behaviour.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MILLION = 1000000;
const BUFFER = 33000; // Claude Code compacts this far below its window
const DEFAULTS = { start: 550000, deadline: 650000 };
const HOLD_LIMIT_MS = 30 * 60 * 1000;
const IN_FLIGHT_MS = 30 * 60 * 1000;
const SWEEP_MS = 14 * 24 * 60 * 60 * 1000;
const RECENT_MS = 10 * 1000; // a subagent transcript written this recently may be the one compacting
const GENERIC_MS = 10 * 60 * 1000; // a compaction nobody could place keeps the quick path off this long
const TRIGGER_SLACK = 0.95; // a reading this close to its trigger is at it (the reading is an estimate)
const THRASH_TURNS = 3; // fewer real turns than this since the last compaction: Claude Code is thrashing
const SCAN_DEPTH = 3; // subagents/workflows/wf_<id>/
const IMAGE_TOKENS = 1600; // what an image costs the model, about, whatever its base64 length
// The desktop app caps injected hook text at 10,000 characters. INLINE_MAX clips the note in the
// summarizer's instructions; MESSAGE_MAX is the whole first message, its framing included, so the
// note is clipped to what is left after it.
const INLINE_MAX = 9000;
const MESSAGE_MAX = 9500;
const IDLE_MS = 45 * 60 * 1000; // the agent's last real turn this long ago: an idle (time-based) compaction, not a size one
const NOTE_DIR = ['.agent-tooling', 'handoff'];
const COMPACTION_HEADING = '## Compaction message';
const FIRST_HEADING = '## First message after compaction';
const EVENTS = new Set(['PostToolUse', 'UserPromptSubmit', 'PreCompact', 'PostCompact', 'SessionStart']);
const EPISODE = ['episodeTs', 'openedAt', 'notices', 'held', 'firstHoldTs', 'window'];

// ---- input -------------------------------------------------------------------------------------

function readStdin() {
  try {
    const text = fs.readFileSync(0).toString('utf8');
    return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  } catch {
    return '';
  }
}

// Claude Code's own payload, run by Claude Code: not Cursor's or Grok's Claude-compatible runs.
function isClaudeCode(p, env) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  if (!EVENTS.has(p.hook_event_name)) return false;
  if (typeof p.transcript_path !== 'string' || !p.transcript_path) return false;
  if (['hookEventName', 'toolName', 'toolInput', 'cursor_version', 'conversation_id'].some((key) => key in p)) return false;
  if (env.CURSOR_PROJECT_DIR || env.CURSOR_VERSION || env.GROK_HOOK_EVENT) return false;
  return Boolean(env.CLAUDE_PROJECT_DIR);
}

// ---- the transcript ----------------------------------------------------------------------------

function readTail(file, bytes) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

// A request's context as the main model saw it. Since the advisor trial a reply's usage can carry
// several passes (`iterations`): the main model's (`message`), each re-reading the whole context and
// summed in the top-level usage, and the advisor's (`advisor_message`, its own input, which may come
// last). So: the main model's last pass, plus the output of any pass after it (advice it reads
// next); the top level only when there is no such pass. Picked by type, never by model: the advisor
// can run on the main session's model.
function usageTokens(u) {
  const it = Array.isArray(u.iterations) ? u.iterations : [];
  const i = it.map((x) => x && x.type).lastIndexOf('message');
  const v = i < 0 ? u : it[i];
  const after = i < 0 ? 0 : it.slice(i + 1).reduce((n, x) => n + ((x && x.output_tokens) || 0), 0);
  return (v.input_tokens || 0) + (v.cache_read_input_tokens || 0) + (v.cache_creation_input_tokens || 0) + (v.output_tokens || 0) + after;
}

// Content as the meter weighs it (four characters a token): its JSON, with each image block (a
// pasted image, a screenshot in a tool result, a Read of an image file) at a flat IMAGE_TOKENS
// instead of its base64 length, which once read 908k at a real 771k.
const IMAGE = 'i'.repeat(IMAGE_TOKENS * 4);
const weigh = (value) => JSON.stringify(value, (key, v) => (v && typeof v === 'object' && v.type === 'image' ? IMAGE : v)) || '';

// One backward pass over the transcript's tail, back to its latest compaction boundary. `tokens` is
// the context: the last real request's input and output (usageTokens), plus tool output that arrived
// after it (weighed); `pending` is the current tool's output, weighed the same way by the caller, and
// counted unless the transcript already holds it. Null when there is no real usage since the boundary. Synthetic entries
// (API errors, Claude Code's own notices) carry zero usage and are skipped. Also read: the boundary and
// when it was written, the real turns since it (distinct message ids: one response is several
// entries), when the agent last answered, and the newest plan file.
function readContext(transcript, { pending = '', pendingId = '' } = {}) {
  const out = { tokens: null, model: '', hasBoundary: false, boundaryTs: null, turns: 0, lastRealTs: null, lastUserTs: null, planFile: '' };
  let lines;
  try {
    lines = readTail(transcript, 2 * 1024 * 1024).split('\n');
  } catch {
    return out;
  }
  let chars = 0;
  let held = false;
  const turns = new Set();
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let e;
    try {
      e = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!e || typeof e !== 'object') continue;
    if (e.type === 'system' && e.subtype === 'compact_boundary') {
      out.hasBoundary = true;
      const ts = Date.parse(e.timestamp);
      out.boundaryTs = Number.isFinite(ts) ? ts : null;
      break;
    }
    const msg = e.message || {};
    const att = e.attachment;
    if (!out.planFile && e.type === 'attachment' && att && att.type === 'plan_mode' && typeof att.planFilePath === 'string') out.planFile = att.planFilePath;
    if (e.type === 'assistant') {
      if (msg.model === '<synthetic>' || e.isApiErrorMessage) continue;
      turns.add(msg.id || e.uuid || `line${i}`);
      const ts = Date.parse(e.timestamp);
      if (out.lastRealTs == null && Number.isFinite(ts)) out.lastRealTs = ts;
      if (out.tokens == null && msg.usage) {
        out.model = String(msg.model || '');
        if (!held) chars += pending.length;
        out.tokens = usageTokens(msg.usage) + Math.round(chars / 4);
      }
      continue;
    }
    if (out.lastUserTs == null && e.type === 'user') {
      const ts = Date.parse(e.timestamp);
      if (Number.isFinite(ts)) out.lastUserTs = ts; // a prompt submitted and not yet answered
    }
    if (out.tokens == null && e.type === 'user' && Array.isArray(msg.content)) {
      for (const c of msg.content) if (pendingId && c && c.tool_use_id === pendingId) held = true;
      chars += weigh(msg.content).length;
    }
  }
  out.turns = turns.size;
  return out;
}

// The model's real window: 1M for the families that have it, 200k for the rest. An unknown model is
// taken as 200k until the context itself proves it larger.
function knownWindow(model) {
  const m = String(model || '').toLowerCase();
  if (m.includes('[1m]')) return MILLION;
  if (/haiku-[5-9]/.test(m)) return MILLION;
  if (/haiku|claude-3|claude-(opus|sonnet)-4-[0-6]\b|claude-(opus|sonnet)-4-\d{8}/.test(m)) return 200000;
  if (/opus-4-[7-9]|opus-[5-9]|sonnet-[5-9]|fable/.test(m)) return MILLION;
  return null;
}
function modelWindow(model, tokens) {
  const known = knownWindow(model);
  if (known) return known;
  return tokens != null && tokens > 200000 ? MILLION : 200000;
}

// "500k", "1M", "200000", or a bare "200" (thousands), the forms Claude Code takes for its window.
function parseWindow(v) {
  if (v == null || v === '') return null;
  const m = /^\s*(\d+(?:\.\d+)?)\s*([km]?)\s*$/i.exec(String(v));
  if (!m) return null;
  let n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'k') n *= 1000;
  else if (unit === 'm') n *= MILLION;
  else if (n < 10000) n *= 1000;
  return n >= 1000 ? Math.round(n) : null;
}

// A developer's own window, which outranks the repo's: the environment variable, their /autocompact
// value for this model (saved in their user settings), or their local settings file. Null when none.
function devWindow(env, root, model) {
  const fromEnv = parseWindow(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
  if (fromEnv) return fromEnv;
  const read = (f) => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8')) || {};
    } catch {
      return {};
    }
  };
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const perModel = read(path.join(home, '.claude', 'settings.json')).modelSettings || {};
  const m = String(model || '').toLowerCase();
  const key = Object.keys(perModel).find((k) => m === k.toLowerCase() || m.startsWith(k.toLowerCase()));
  const fromModel = key && perModel[key] ? parseWindow(perModel[key].autoCompactWindow) : null;
  if (fromModel) return fromModel;
  return parseWindow(read(path.join(root, '.claude', 'settings.local.json')).autoCompactWindow);
}

// Where Claude Code itself starts compacting under the developer's own window, if they set one.
function devStartFor(env, root, model, window) {
  const w = devWindow(env, root, model);
  return w == null ? null : Math.max(0, Math.min(w, window) - BUFFER);
}

// Where Claude Code compacts this model: its window, the developer's own, or else the repo's
// (autoCompactWindow = start + 33k), less the buffer. 550k on a 1M window by default, 167k on 200k.
function triggerFor(cfg, env, root, model, window) {
  const w = devWindow(env, root, model);
  return Math.max(0, Math.min(window, w == null ? cfg.start + BUFFER : w) - BUFFER);
}

// ---- agents --------------------------------------------------------------------------------------

// An agent's files are named for it: `main`, or `agent-<id>` like its transcript, so a subagent's can
// never be the main session's nor a marker. Null for an id with nothing left once sanitized.
function stemFor(agentId) {
  if (!agentId) return 'main';
  const id = String(agentId).replace(/[^\w-]/g, '');
  return id ? `agent-${id}` : null;
}

// Every subagent and workflow agent transcript of a session: <session>/subagents/agent-<id>.jsonl, and
// the same name under subagents/workflows/wf_<id>/. Links are never followed.
function agentTranscripts(mainTx) {
  const out = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (depth < SCAN_DEPTH) walk(full, depth + 1);
        continue;
      }
      const m = d.isFile() && /^agent-([\w-]+)\.jsonl$/.exec(d.name);
      if (!m) continue;
      try {
        out.push({ id: m[1], file: full, mtime: fs.statSync(full).mtimeMs });
      } catch {}
    }
  };
  walk(path.join(mainTx.replace(/\.jsonl$/, ''), 'subagents'), 1);
  return out;
}

// Only writers are gated: the main session and lead agents, which write a handoff note. Any other agent
// type gets no notices and no hold: the read-only types (scout, verifier, reviewer, Plan, Explore)
// cannot write one, and the others (general-purpose, fork, workflow-subagent) have Write and Edit but
// are short helpers this toolkit never runs as writers, so they are left out by choice. A tool call's
// payload names the type; Claude Code also records it in the meta file beside the agent's transcript,
// the one place PreCompact can read it.
const WRITER_TYPE = 'lead';
function agentType(tx) {
  try {
    return String(JSON.parse(fs.readFileSync(tx.replace(/\.jsonl$/, '.meta.json'), 'utf8')).agentType || '');
  } catch {
    return '';
  }
}

// An agent's own transcript: the main one, or its subagent file (the path is cached in its state).
function transcriptFor(stem, mainTx, state) {
  if (stem === 'main') return mainTx;
  if (typeof state.transcript === 'string' && fs.existsSync(state.transcript)) return state.transcript;
  const t = agentTranscripts(mainTx).find((x) => `agent-${x.id}` === stem);
  return t ? t.file : null;
}

// A compaction let through in the last 30 minutes, whose first message or archive is still due.
const live = (st, now) => (st.compacting && now - st.compacting.ts <= IN_FLIGHT_MS ? st.compacting : null);
const endEpisode = (st) => EPISODE.forEach((key) => delete st[key]);

// Who is compacting, as { agent, ctx, tx }, or null for nobody. PreCompact carries the main session's
// payload whoever compacts, so: an agent_id on the payload, if Claude Code ever sends one; else, among
// the main session (always a candidate) and the subagents and workflow agents written in the last 10
// seconds, the ones whose own reading is at their own trigger, those already compacting yielding to
// those that are not. One: that agent. Several: the one written last, and an even tie is nobody. None:
// the main session when no subagent was written in the last 10 seconds (the gate then judges its
// early trigger, from half its range start), and nobody otherwise. The gate then decides what each
// agent's type allows (see WRITER_TYPE).
function identify({ mainTx, agentId, env, root, cfg, now, agent }) {
  if (agentId) {
    // Not on PreCompact as of 2.1.295; if Claude Code ever names the agent, that outranks any reading.
    const stem = stemFor(agentId);
    const a = stem && agent(stem);
    const tx = a && transcriptFor(stem, mainTx, a.state);
    return tx ? { agent: a, ctx: readContext(tx), tx } : null;
  }
  const candidate = (stem, tx, mtime) => {
    const a = agent(stem);
    const ctx = readContext(tx);
    const window = a.state.window || modelWindow(ctx.model, ctx.tokens);
    const atTrigger = ctx.tokens != null && ctx.tokens >= TRIGGER_SLACK * triggerFor(cfg, env, root, ctx.model, window);
    return { agent: a, ctx, tx, mtime, atTrigger, busy: Boolean(live(a.state, now)) };
  };
  let mainTime = 0;
  try {
    mainTime = fs.statSync(mainTx).mtimeMs;
  } catch {}
  const main = candidate('main', mainTx, mainTime);
  const recent = agentTranscripts(mainTx).filter((t) => now - t.mtime <= RECENT_MS);
  let at = [main, ...recent.map((t) => candidate(`agent-${t.id}`, t.file, t.mtime))].filter((c) => c.atTrigger);
  if (at.some((c) => !c.busy)) at = at.filter((c) => !c.busy);
  if (at.length === 1) return at[0];
  if (at.length > 1) {
    const newest = Math.max(...at.map((c) => c.mtime));
    const top = at.filter((c) => c.mtime === newest);
    return top.length === 1 ? top[0] : null;
  }
  return recent.length ? null : main;
}

// ---- config, state and the note -----------------------------------------------------------------

function readRange(root) {
  const r = { ...DEFAULTS };
  try {
    const c = JSON.parse(fs.readFileSync(path.join(root, '.agent-tooling', 'repo.json'), 'utf8')).claude.compaction;
    if (c && Number.isFinite(c.start) && Number.isFinite(c.deadline) && c.start < c.deadline) Object.assign(r, { start: c.start, deadline: c.deadline });
  } catch {}
  return r;
}

// The range on this model: the configured one on a 1M window, the real trigger of a smaller one, and moved
// earlier (same width) when Claude Code's own trigger came first, as a developer's /autocompact can.
function rangeFor(cfg, window, openedAt, devStart = null) {
  // Claude Code compacts BUFFER below the smaller of the model's window and the configured window
  // (autoCompactWindow = start + BUFFER), so on a smaller window the range opens at that real trigger
  // (167k on 200k with the defaults), never at a proportional share of it that would save the note
  // long before anything compacts. Its width scales with the window.
  const start = window >= MILLION ? cfg.start : Math.max(0, Math.min(window, cfg.start + BUFFER) - BUFFER);
  const deadline = start + Math.round((cfg.deadline - cfg.start) * Math.min(1, window / MILLION));
  const earlier = [openedAt, devStart].filter((v) => v != null && v < start);
  if (!earlier.length) return { start, deadline };
  const opens = Math.min(...earlier);
  return { start: opens, deadline: opens + (deadline - start) };
}

// The handoff note, judged: both sections present and filled.
function readNote(file) {
  let text;
  let mtime;
  try {
    text = fs.readFileSync(file, 'utf8');
    mtime = fs.statSync(file).mtimeMs;
  } catch {
    return { exists: false, ok: false, missing: [COMPACTION_HEADING, FIRST_HEADING], mtime: 0 };
  }
  const section = (heading) => {
    const i = text.indexOf(heading);
    if (i < 0) return '';
    const rest = text.slice(i + heading.length);
    const next = rest.search(/\n## /);
    return (next < 0 ? rest : rest.slice(0, next)).trim();
  };
  const compaction = section(COMPACTION_HEADING);
  const first = section(FIRST_HEADING);
  const missing = [];
  if (!compaction) missing.push(COMPACTION_HEADING);
  if (!first) missing.push(FIRST_HEADING);
  return { exists: true, ok: missing.length === 0, missing, mtime, compaction, first };
}

// Saved for this range: a complete note written since the range opened.
const saved = (note, state) => Boolean(note.ok && state.episodeTs && note.mtime >= state.episodeTs);

// lib/checkout.js (the git common dir), loaded when needed and failing open, so the hooks that load
// this file for isClaudeCode need nothing beside it.
function checkout() {
  try {
    return require('./lib/checkout.js');
  } catch {
    return null;
  }
}

// Whether the person ticked the `autopilot` feature (lib/features.js); false when that cannot be read.
function autopilotOn(env) {
  try {
    return require('./lib/features.js').features(env).has('autopilot');
  } catch {
    return false;
  }
}

// The orchestrated runs still live here, as { run, manifest }: each manifest worktree.js keeps under
// the git common dir's agent-runs/<run>.json that still has an active task. A compaction in the middle
// of a run must not rest on the agent's own note for these. The id is the file's name, as worktree.js
// names it (letters, digits and dashes), so nothing else in a manifest reaches the summarizer.
function liveRuns(root) {
  const lib = checkout();
  const common = lib && lib.gitCommonDir(root);
  if (!common) return [];
  const dir = path.join(common, 'agent-runs');
  let names;
  try {
    names = fs.readdirSync(dir).filter((f) => /^[\w-]+\.json$/.test(f)).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const f of names) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (Object.values((m && m.tasks) || {}).some((t) => t && t.status === 'active')) out.push({ run: f.slice(0, -5), manifest: path.join(dir, f) });
    } catch {}
  }
  return out;
}

const samePath = (a, b) => {
  const norm = (p) => path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

// Old notes go after 14 days: the flat files of the first layout, and each session folder whose newest
// entry is that old, never the current session's. A folder loses only the names this hook writes and
// is then removed without recursion, so an unknown file keeps it; a link or junction is never followed.
const SESSION_FILE = /^(?:(?:main|agent-[\w-]+)\.(?:md|state\.json|summary-\d+\.md|state\.json\.\d+\.tmp)|generic\.\d+\.\d+)$/;
function sweep(dir, now, sid) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {}
  for (const f of names) {
    // Each entry on its own: one that cannot be read never stops the rest.
    try {
      const p = path.join(dir, f);
      if (/^[\w-]+$/.test(f)) {
        if (f !== sid) sweepSession(p, now);
        continue;
      }
      if (!/^[\w-]+\.(md|state\.json|summary-\d+\.md|state\.json\.\d+\.tmp)$/.test(f)) continue;
      if (now - fs.statSync(p).mtimeMs > SWEEP_MS) fs.rmSync(p, { force: true });
    } catch {}
  }
}
function sweepSession(folder, now) {
  try {
    const st = fs.lstatSync(folder);
    if (!st.isDirectory()) return;
    const names = fs.readdirSync(folder);
    const newest = Math.max(st.mtimeMs, ...names.map((f) => fs.lstatSync(path.join(folder, f)).mtimeMs));
    if (now - newest <= SWEEP_MS) return;
    for (const f of names) if (SESSION_FILE.test(f)) fs.unlinkSync(path.join(folder, f));
    fs.rmdirSync(folder);
  } catch {}
}

// ---- texts -------------------------------------------------------------------------------------

const k = (n) => `${Math.round(n / 1000)}k`;
const NEVER = 'Never ask the developer about this, and never run /compact or /context: compaction is automatic.';
// `budget` is the room for the whole result, the pointer to the rest included.
const clip = (text, notePath, budget = INLINE_MAX) => {
  if (text.length <= budget) return text;
  const more = `\n[... the rest is in ${notePath}]`;
  return `${text.slice(0, Math.max(0, budget - more.length))}${more}`;
};

// A subagent saves no memory: that is the main session's.
function saveSteps(notePath, { memory = true } = {}) {
  const steps = [`the handoff note \`${notePath}\` (overwrite it), with exactly these two sections:`];
  if (memory) steps.unshift('durable facts and decisions to memory (only what stays true beyond this session);');
  return [
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    `   ${COMPACTION_HEADING}: what the summary must carry: the task and its current step, the developer's latest instructions quoted exactly, decisions and why, what is done and verified and what is not, every path, branch, PR and id in play, errors met and their fixes.`,
    `   ${FIRST_HEADING}: what your next context must do first: the files to read (a "Read first" list, never this note: its two sections reach the next context on their own), what to confirm, then the exact next step. Nothing your task list or Jira already hold.`,
  ].join('\n');
}

// The one notice of an episode. On a developer's prompt the agent answers first: compaction is held
// until the note is saved, so the answer never waits on it.
function openNotice(tokens, range, notePath, opts, prompt = false) {
  return [
    `[context autopilot] The context is at about ${k(tokens)} tokens: the compaction range (${k(range.start)} to ${k(range.deadline)}) is open.`,
    prompt
      ? "Answer the developer's prompt first. Then, before this turn ends, at a good checkpoint (never in the middle of an edit), save your state:"
      : 'Keep working, and at your next good checkpoint (a finished step: tests pass, a commit, a sub-task done; never in the middle of an edit) save your state:',
    saveSteps(notePath, opts),
    `Compaction runs on its own right after you save. At ${k(range.deadline)} it runs regardless. ${NEVER}`,
  ].join('\n');
}

const STANDING = [
  'Custom instructions for this compaction (context autopilot). Keep, precisely and completely:',
  "- the developer's latest instructions, quoted verbatim, and every standing rule they set in this session;",
  '- the task, its plan, and the current step;',
  '- the decisions made and the reasons for them;',
  '- every file path, branch, PR, commit, ticket, id and command still in play;',
  '- what is done and verified, and what is not;',
  '- errors met and how they were fixed;',
  '- the exact next step.',
];

// The standing list, plus one line naming the live orchestrated runs (see liveRuns) when there are any.
// Only the main session coordinates a run, so the line says whose first step it is.
function standing(runs) {
  if (!runs.length) return STANDING;
  const list = runs.map((r) => `${r.run} (manifest \`${r.manifest}\`)`).join(', ');
  const line = `- for the main session (the coordinator) only: the orchestrated runs still live, ${list}; its first step after the compaction, for each, before anything else acts on that run: when the run's workflow has finished (its output file exists), \`node .claude/scripts/worktree.js result <that output file> --save <run>\`; while it is still running, \`node .claude/scripts/worktree.js progress <its workflow id>\`, then wait for its result;`;
  return [...STANDING.slice(0, -1), line, STANDING[STANDING.length - 1]];
}

// What the summarizer gets. `generic` is for a compaction nobody could place: the standing list only,
// never an agent's note. In plan mode the summary names the plan file to re-read. It never names the
// note as something to read: its compaction message is carried here, and its first message comes
// after. A note saved before this episode may be stale: the conversation wins. `runs` are the live
// orchestrated runs, for any compaction that may be the main session's.
function instructions(note, fresh, notePath, { generic = false, plan = false, planFile = '', runs = [] } = {}) {
  if (generic) return standing(runs).join('\n');
  const reread = plan ? [`The agent is in plan mode. End the summary by naming the plan file${planFile ? ` \`${planFile}\`` : ''} as the first thing to re-read after the compaction.`] : [];
  const out = [...standing(runs), ...reread, ''];
  if (note.ok) {
    if (fresh) out.push('The handoff note is already saved: the summary must not list saving or overwriting it as a next step.');
    out.push(fresh ? "The agent's own compaction message, written at its checkpoint just now; carry all of it:" : "The agent's last compaction message, saved before this compaction was announced, so it may be stale: wherever it and the conversation disagree, the conversation wins, and the summary must also cover what came after it:");
    out.push(clip(note.compaction, notePath));
  } else {
    out.push('No handoff note was saved for this compaction, so the summary itself must carry everything above.');
  }
  return out.join('\n');
}

// The agent's own first message after a compaction, and nothing the summary, the task list or Jira
// already carry: no pointer to the note (it is not to be read again) and no sweep line.
function firstMessage(note, fresh, notePath, { plan = false, planFile = '' } = {}) {
  const head = "[context autopilot] The context was just compacted automatically. Before anything else, do what follows, and don't ask the developer to repeat anything.";
  if (plan) return `${head}\n\nYou are in plan mode. Re-read the plan file${planFile ? ` \`${planFile}\`` : ''}, then continue planning.`;
  if (note.ok && fresh) {
    const before = `${head}\n\nYour own first message, written at your checkpoint:\n\n`;
    return `${before}${clip(note.first, notePath, MESSAGE_MAX - before.length)}`;
  }
  const older = note.exists ? ` An older handoff note is at \`${notePath}\`; it may be stale, and where it and the summary differ, the summary wins.` : '';
  return `${head}\n\nNo handoff note was saved just before this compaction. Re-read the files and decisions the summary above names, check memory, then continue with the summary's next step.${older}`;
}

// ---- the hook ----------------------------------------------------------------------------------

function run(p, env, now) {
  const root = env.CLAUDE_PROJECT_DIR;
  const sid = String(p.session_id || '').replace(/[^\w-]/g, '');
  if (!sid) return null;
  const dir = path.join(root, ...NOTE_DIR);
  const sessionDir = path.join(dir, sid);
  const agents = new Map();
  // One agent's note and state, loaded once per run. The state is replaced whole, never rewritten in
  // place: one session's hooks run at once (parallel tool calls), and a reader that caught half a file
  // would start again from an empty state.
  const agent = (stem) => {
    if (agents.has(stem)) return agents.get(stem);
    const statePath = path.join(sessionDir, `${stem}.state.json`);
    let state = {};
    try {
      state = JSON.parse(fs.readFileSync(statePath, 'utf8')) || {};
    } catch {}
    const save = () => {
      fs.mkdirSync(sessionDir, { recursive: true });
      const data = JSON.stringify(state);
      const tmp = `${statePath}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, data);
        fs.renameSync(tmp, statePath);
      } catch {
        // Windows can refuse a rename while another program holds the file open. Writing in place then
        // beats a save that throws, which would drop this hook's answer (a compaction's instructions).
        try {
          fs.rmSync(tmp, { force: true });
        } catch {}
        fs.writeFileSync(statePath, data);
      }
    };
    const a = { stem, notePath: path.join(sessionDir, `${stem}.md`), state, save };
    agents.set(stem, a);
    return a;
  };
  const context = (text) => ({ json: { hookSpecificOutput: { hookEventName: p.hook_event_name, additionalContext: text } } });
  const event = p.hook_event_name;
  const cfg = readRange(root);

  // SessionStart(compact) and PostCompact carry the main session's payload whoever compacted, so they
  // act only when exactly one agent's compaction is in flight (still unrestored, or unarchived) and no
  // compaction nobody could place ran in the last 10 minutes. Otherwise each agent's own next tool call
  // or prompt brings its first message (the exact path, in the meter).
  const quick = (flag) => {
    let names;
    try {
      names = fs.readdirSync(sessionDir);
    } catch {
      return null;
    }
    let young = false;
    for (const f of names) {
      const m = /^generic\.(\d+)\.\d+$/.exec(f);
      if (!m) continue;
      if (now - Number(m[1]) < GENERIC_MS) young = true;
      else {
        try {
          fs.rmSync(path.join(sessionDir, f), { force: true });
        } catch {}
      }
    }
    const due = names
      .map((f) => /^(main|agent-[\w-]+)\.state\.json$/.exec(f))
      .filter(Boolean)
      .map((m) => agent(m[1]))
      .filter((a) => live(a.state, now) && !a.state.compacting[flag]);
    return !young && due.length === 1 ? due[0] : null;
  };

  if (event === 'SessionStart') {
    if (p.source !== 'compact') {
      sweep(dir, now, sid);
      return null;
    }
    const a = quick('restored');
    if (!a) return null;
    const rec = a.state.compacting;
    // Unticked since the compaction was recorded: no first message, but the record still clears.
    const out = autopilotOn(env) ? context(firstMessage(readNote(a.notePath), rec.fresh, a.notePath, rec)) : null;
    rec.restored = true;
    endEpisode(a.state);
    if (rec.archived) delete a.state.compacting;
    a.save();
    return out;
  }

  if (event === 'PostCompact') {
    const a = quick('archived');
    if (!a) return null;
    const { state } = a;
    state.compactions = (state.compactions || 0) + 1;
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(path.join(sessionDir, `${a.stem}.summary-${state.compactions}.md`), String(p.compact_summary || ''));
    } catch {}
    state.compacting.archived = true;
    endEpisode(state);
    if (state.compacting.restored) delete state.compacting;
    a.save();
    return null;
  }

  if (event === 'PreCompact') {
    // Not ticked: plain Claude Code behaviour, no instructions, no hold and no record.
    if (!autopilotOn(env)) return null;
    // First, before anything that can throw: the mark of a compaction nobody has placed yet. A hold
    // removes it (nothing compacts), and a compaction placed with an agent turns it into that agent's
    // record; one left behind keeps the quick path off (see `quick`).
    const marker = path.join(sessionDir, `generic.${now}.${process.pid}`);
    try {
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(marker, '');
    } catch {}
    const unmark = () => {
      try {
        fs.rmSync(marker, { force: true });
      } catch {}
    };
    let a = agent('main');
    let { state } = a;
    let note = readNote(a.notePath);
    let ctx = {};
    const runs = liveRuns(root);
    const allow = () => {
      const fresh = saved(note, state);
      const plan = state.permissionMode === 'plan';
      // The plan file the agent's own transcript names now, else the one the meter recorded: a
      // plan_mode attachment can arrive after the agent's last tool call.
      state.compacting = { ts: now, fresh, plan, planFile: plan ? ctx.planFile || state.planFile || '' : '' };
      delete state.held;
      a.save();
      unmark();
      return { text: instructions(note, fresh, a.notePath, { ...state.compacting, runs: a.stem === 'main' ? runs : [] }) };
    };
    const generic = () => ({ text: instructions(note, false, a.notePath, { generic: true, runs }) });
    if (p.trigger === 'manual') return allow(); // a developer's /compact always runs, with instructions
    if (p.trigger !== 'auto') return generic();
    const who = identify({ mainTx: p.transcript_path, agentId: p.agent_id, env, root, cfg, now, agent });
    if (!who) return generic(); // nobody at a trigger, or an even tie: the standing instructions only
    if (who.agent.stem !== 'main' && agentType(who.tx) !== WRITER_TYPE) return generic(); // read-only: nothing to wait for
    a = who.agent;
    state = a.state;
    note = readNote(a.notePath);
    ctx = who.ctx;
    if (ctx.tokens == null) return allow(); // blind: never hold
    // Idle compaction (the desktop app compacts a session left alone for about 54 minutes whatever its size):
    // not the size trigger this hook steers, so never held; but it is recorded like any compaction (state, marker),
    // so SessionStart still hands over the first message and PostCompact archives the summary.
    // Last activity is the newer of the agent's last answer and the user's last entry: a prompt the agent has not answered yet is activity.
    const lastActive = Math.max(ctx.lastRealTs ?? -Infinity, ctx.lastUserTs ?? -Infinity);
    if (Number.isFinite(lastActive) && now - lastActive >= IDLE_MS) return allow();
    // A known model keeps its real window: a 1M model compacting early means a smaller configured or
    // developer window, never a 200k model (taking it for one held nothing, live QA 2026-10-09).
    const window = state.window || modelWindow(ctx.model, ctx.tokens);
    state.window = window;
    const devStart = devStartFor(env, root, ctx.model, window);
    const configured = rangeFor(cfg, window, null, devStart);
    if (ctx.tokens < configured.start && state.openedAt == null) {
      if (ctx.tokens < configured.start / 2) return generic(); // far below any range: not ours to hold
      state.openedAt = ctx.tokens; // Claude Code's trigger came first: the range opens here
    }
    if (!state.episodeTs) state.episodeTs = now;
    if (state.permissionMode === 'plan') return allow(); // plan mode: the note cannot be written there
    if (window < MILLION) return allow(); // overflow: under 1M there is too little room to wait
    if (ctx.hasBoundary && ctx.turns < THRASH_TURNS) return allow(); // thrash: it compacted just now
    const range = rangeFor(cfg, window, state.openedAt, devStart);
    if (saved(note, state) || ctx.tokens >= range.deadline) return allow();
    if (state.firstHoldTs && now - state.firstHoldTs > HOLD_LIMIT_MS) return allow();
    state.held = true;
    state.firstHoldTs = state.firstHoldTs || now;
    a.save();
    unmark();
    return { json: { decision: 'block', reason: 'Context autopilot: compaction waits for the agent to save its handoff note, then runs on its own.' } };
  }

  // PostToolUse and UserPromptSubmit: each agent's own meter, notices and note check. A prompt is the
  // main session's; a subagent's tool call carries its agent_id.
  const stem = event === 'UserPromptSubmit' ? 'main' : stemFor(p.agent_id);
  if (!stem) return null;
  // A subagent's tool call names its type: a non-writer stops here, before any scan for its transcript.
  if (stem !== 'main' && p.agent_type && p.agent_type !== WRITER_TYPE) return null;
  const a = agent(stem);
  const { state, notePath } = a;
  const tx = transcriptFor(stem, p.transcript_path, state);
  if (!tx) return null; // its transcript cannot be found: silence, and no state
  if (stem !== 'main' && (p.agent_type || agentType(tx)) !== WRITER_TYPE) return null; // read-only: no notices, no state
  if (stem !== 'main') state.transcript = tx;
  const isTool = event === 'PostToolUse';
  const pending = isTool ? weigh(p.tool_response === undefined ? '' : p.tool_response) : '';
  const ctx = readContext(tx, { pending, pendingId: p.tool_use_id || '' });
  // PreCompact never carries the permission mode, so the meter records it (and the plan file) for it.
  // ExitPlanMode's own call leaves plan mode at once, whatever mode its payload still names: a
  // compaction before the agent's next tool call would otherwise be taken for a plan-mode one.
  let dirty = false;
  let mode = typeof p.permission_mode === 'string' ? p.permission_mode : '';
  if (isTool && p.tool_name === 'ExitPlanMode' && (!mode || mode === 'plan')) mode = 'default';
  if (mode && mode !== (state.permissionMode || 'default')) {
    state.permissionMode = mode;
    dirty = true;
  }
  if (ctx.planFile && ctx.planFile !== state.planFile) {
    state.planFile = ctx.planFile;
    dirty = true;
  }
  const done = () => {
    if (dirty) a.save();
    return null;
  };

  // This agent's own compaction: once its transcript shows the boundary, its own first message (unless
  // SessionStart gave it already), and the episode is over. Until then, silence, unless the agent has
  // answered since with no boundary (an orphan: nothing compacted) or the record is past 30 minutes.
  const rec = state.compacting;
  if (rec) {
    if (ctx.boundaryTs != null && ctx.boundaryTs >= rec.ts) {
      const out = live(state, now) && !rec.restored && autopilotOn(env) ? context(firstMessage(readNote(notePath), rec.fresh, notePath, rec)) : null;
      endEpisode(state);
      delete state.compacting;
      a.save();
      return out;
    }
    if (live(state, now) && !(ctx.lastRealTs > rec.ts)) return done();
    delete state.compacting;
    dirty = true;
  }
  // A compaction this agent has no record of (nobody's, or one credited to another agent) ends its
  // episode all the same, once its transcript shows a boundary from after the episode began. Otherwise
  // the next range would open with no notice, and this range's note would count as saved there.
  const began = state.episodeTs ?? Infinity;
  if (ctx.boundaryTs != null && ctx.boundaryTs >= began) {
    endEpisode(state);
    dirty = true;
  }

  const fp = isTool && p.tool_input && (p.tool_input.file_path || p.tool_input.path);
  if (fp && /^(Write|Edit|MultiEdit)$/.test(p.tool_name || '') && samePath(path.resolve(root, String(fp)), notePath)) {
    const note = readNote(notePath);
    done();
    if (note.ok || !autopilotOn(env)) return null;
    return context(`[context autopilot] The handoff note \`${notePath}\` is missing ${note.missing.map((h) => `"${h.slice(3)}"`).join(' and ')}. Rewrite it with both sections, each filled in; compaction waits for that.`);
  }
  if (state.permissionMode === 'plan') return done(); // plan mode: no notices, the note cannot be written
  if (ctx.tokens == null) return done();
  const window = state.window || modelWindow(ctx.model, ctx.tokens);
  const range = rangeFor(cfg, window, state.openedAt, devStartFor(env, root, ctx.model, window));
  if (ctx.tokens < range.start) {
    // Back under the start with no compaction under way (none in flight, none held): the episode was
    // a false one (a reading that ran high), so it ends, and the note saved in it never counts for the
    // next one. A held episode keeps its 30-minute limit.
    if (state.episodeTs && !state.held) {
      endEpisode(state);
      dirty = true;
    }
    return done();
  }
  if (!state.episodeTs) state.episodeTs = now; // the range opens now
  if (saved(readNote(notePath), state)) return done(); // saved: the next request compacts
  // Not ticked: no notice, and it stays due, so ticking the autopilot in the range still gives it.
  // ponytail: while unticked, each call in the range reads the setting (one `git config` run); cache
  // the reading in the state if that ever shows.
  if (state.notices || !autopilotOn(env)) {
    a.save();
    return null;
  }
  state.notices = 1;
  a.save();
  const opts = { memory: stem === 'main' };
  return context(openNotice(ctx.tokens, range, notePath, opts, event === 'UserPromptSubmit'));
}

function main() {
  try {
    const p = JSON.parse(readStdin());
    if (!isClaudeCode(p, process.env)) return;
    const out = run(p, process.env, Date.now());
    if (out) process.stdout.write(out.json ? JSON.stringify(out.json) : out.text);
  } catch {
    // plain Claude Code behaviour
  }
}

if (require.main === module) main();

module.exports = { isClaudeCode, readContext, knownWindow, modelWindow, parseWindow, devWindow, agentTranscripts, identify, triggerFor, sweep, readRange, rangeFor, readNote, liveRuns, instructions, firstMessage, run, COMPACTION_HEADING, FIRST_HEADING, DEFAULTS, BUFFER, HOLD_LIMIT_MS, IMAGE_TOKENS };
