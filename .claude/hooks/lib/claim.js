'use strict';
// One writer per run worktree. A subagent's first ref-writing git command in a linked worktree claims
// it (the git-policy guard writes the claim, since only the hook knows which agent is calling); while
// the claim is fresh, another agent's ref writes there are denied and worktree.js refuses to remove
// the worktree. So a relaunched lead cannot write over one that is still running. The main agent
// releases a claim with `worktree.js release <run> <task>` once it has stopped the old run, or with
// `worktree.js release --worktree <path>` for a worktree outside a run.
//
// The claim lives in the worktree's OWN git dir (never the shared common dir), as JSON
// { agent, at, transcript }: the claiming agent's id from the hook payload, the time of its last ref
// write, and the transcript_path of that write's hook payload, so a reader whose own transcript does
// not lead to the owner (another session, or worktree.js, which has none) still finds it.
//
// Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.

const fs = require('node:fs');
const path = require('node:path');

const FILE = 'agent-claim';
// Fresh for 60 minutes after the owner's last ref write: well past the 15-minute stall timeout the
// settings give subagents (CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS), so a lead that is only thinking or
// running checks keeps its claim, and a dead one loses it on its own. This is the whole rule when the
// owner's transcript cannot be found (another session, no transcript path, a tool with no such files).
const CLAIM_FRESH_MS = 60 * 60 * 1000;
// When the owner's transcript is found (from the reader's transcript, or else the claim's), the claim
// ends with its owner:
// - any subagent is finished once the last message in its transcript is the result that ended its
//   turn (Claude Code marks it `toolEndsTurn`: an Agent-tool subagent's SubagentHandback, a workflow
//   agent's StructuredOutput), or a final answer in plain text that stopped with `end_turn`. A
//   subagent resumed later writes past it, and counts as live again;
// - a workflow agent is also finished once its workflow's journal records its result. A workflow starts a
//   lane's next pass (a fix round, a conflict pass, the next integrate or repair) only after the
//   previous pass has returned, so that pass finds the claim lapsed; another lane's live lead does not;
// - otherwise the owner is live while its transcript (or the claim) was written in the last 15
//   minutes, or for up to 60 minutes while it sits in one tool call (its last tool_use has no
//   tool_result yet: a foreground call can run 10 minutes, and writes nothing meanwhile).
const OWNER_IDLE_MS = 15 * 60 * 1000;
const SCAN_DEPTH = 3; // subagents/workflows/wf_<id>/
const TAIL_BYTES = 64 * 1024;

// The claim, or null when there is none or it cannot be read (an unreadable claim protects nothing).
function readClaim(gitDir) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(gitDir, FILE), 'utf8'));
    if (!c || typeof c.agent !== 'string' || !c.agent || typeof c.at !== 'number') return null;
    return { agent: c.agent, at: c.at, transcript: typeof c.transcript === 'string' ? c.transcript : '' };
  } catch {
    return null;
  }
}

// The session's subagents folder, from any transcript in the session: the main session's
// <session>.jsonl, or a subagent's own <session>/subagents/.../agent-<id>.jsonl.
function subagentsRoot(transcript) {
  const at = transcript.replace(/\\/g, '/').lastIndexOf('/subagents/');
  return at !== -1 ? transcript.slice(0, at + '/subagents'.length) : path.join(transcript.slice(0, -'.jsonl'.length), 'subagents');
}

// The agent's own transcript file, or null: <session>/subagents/agent-<id>.jsonl, or the same name
// under subagents/workflows/wf_<id>/ for a workflow agent. Links are never followed.
function agentTranscript(transcript, agent) {
  if (typeof transcript !== 'string' || !transcript.endsWith('.jsonl') || typeof agent !== 'string' || !/^[\w-]+$/.test(agent)) return null;
  const name = `agent-${agent}.jsonl`;
  const find = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return null;
    }
    if (entries.some((d) => d.isFile() && d.name === name)) return path.join(dir, name);
    for (const d of entries) {
      const t = d.isDirectory() && depth < SCAN_DEPTH ? find(path.join(dir, d.name), depth + 1) : null;
      if (t != null) return t;
    }
    return null;
  };
  return find(subagentsRoot(transcript), 1);
}

const mtime = (file) => {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
};

// When the owner's transcript was last written, or null when it is not found.
function ownerLastWrite(transcript, agent) {
  const file = agentTranscript(transcript, agent);
  return file ? mtime(file) : null;
}

// Whether the workflow journal next to a workflow agent's transcript records that agent's result.
function finished(file, agent) {
  let text;
  try {
    text = fs.readFileSync(path.join(path.dirname(file), 'journal.jsonl'), 'utf8');
  } catch {
    return false;
  }
  return text.split(/\r?\n/).some((line) => {
    if (!line.includes(agent)) return false;
    try {
      const e = JSON.parse(line);
      return e && e.type === 'result' && e.agentId === agent;
    } catch {
      return false;
    }
  });
}

// The entries in the transcript's tail, parsed ([] when it cannot be read). Only the tail is read; a
// partial first line is skipped.
function tailEntries(file) {
  let text;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    try {
      entries.push(JSON.parse(line));
    } catch {
      // a partial or empty line
    }
  }
  return entries;
}

// Whether the last message in the transcript (attachments and other bookkeeping skipped) ended the
// agent's turn: the tool result of its final report (`toolEndsTurn`), or a final answer in plain text
// (an assistant message that stopped with `end_turn`). Either way the subagent has returned.
function endedTurn(file) {
  const last = tailEntries(file).filter((e) => e && (e.type === 'user' || e.type === 'assistant')).pop();
  if (!last) return false;
  if (last.type === 'user') return last.toolEndsTurn === true;
  return !!last.message && last.message.stop_reason === 'end_turn';
}

// Whether the transcript's tail holds a tool_use with no tool_result after it: the agent is inside
// one tool call.
function inToolCall(file) {
  const open = new Set();
  for (const e of tailEntries(file)) {
    const parts = e && e.message && Array.isArray(e.message.content) ? e.message.content : [];
    for (const p of parts) {
      if (p && p.type === 'tool_use' && typeof p.id === 'string') open.add(p.id);
      if (p && p.type === 'tool_result' && typeof p.tool_use_id === 'string') open.delete(p.tool_use_id);
    }
  }
  return open.size > 0;
}

// `transcript` is the calling hook's transcript_path (worktree.js has none, and relies on the
// claim's). Without the owner's transcript, the 60-minute rule.
function isFresh(claim, now = Date.now(), transcript = '') {
  if (!claim) return false;
  const file = agentTranscript(transcript, claim.agent) || agentTranscript(claim.transcript, claim.agent);
  if (file == null) return now - claim.at < CLAIM_FRESH_MS;
  if (finished(file, claim.agent)) return false;
  if (endedTurn(file)) return false;
  const last = Math.max(mtime(file) || 0, claim.at);
  return now - last < (inToolCall(file) ? CLAIM_FRESH_MS : OWNER_IDLE_MS);
}

// Written aside, then renamed over the claim, so a reader never sees half of one: a torn claim reads
// as no claim, and would let a second writer in.
// `transcript` is the writing hook's transcript_path, kept when it names a transcript.
function writeClaim(gitDir, agent, now = Date.now(), transcript = '') {
  const file = path.join(gitDir, FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(typeof transcript === 'string' && transcript.endsWith('.jsonl') ? { agent, at: now, transcript } : { agent, at: now }));
  fs.renameSync(tmp, file);
}

function releaseClaim(gitDir) {
  fs.rmSync(path.join(gitDir, FILE), { force: true });
}

module.exports = { FILE, CLAIM_FRESH_MS, OWNER_IDLE_MS, readClaim, ownerLastWrite, isFresh, writeClaim, releaseClaim };
