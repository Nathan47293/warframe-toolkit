'use strict';
// One-time confirmation codes: how a guard asks under Cursor, which cannot pause a call itself.
//
// Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.
//
// Claude Code and Grok honour a hook's `ask`. Cursor does not: it ignores `ask` on MCP calls, and
// its default Auto-review mode can run an asked shell command unprompted. `deny` is the one answer
// it always enforces. So under Cursor a guard that would ask denies with a code bound to that exact
// action in that conversation. The developer approves it by sending `confirm <code>` as their whole
// message, which confirm-ask.js reads on Cursor's beforeSubmitPrompt. The agent then re-runs the
// identical action, and it passes once: every guard that asks about it, on that one attempt.
//
// The store is per user and outside every repo (~/.agent-tooling/confirmations/). There is one
// record per (conversation, action), named by their hash, so two guards running at once (Cursor
// runs a command's hooks in parallel) find or create the SAME code. Each fact is its own file,
// created only if it does not exist yet:
//   <ID>.json           the code, the conversation, the exact action, when it was issued
//   <ID>.approved       the developer's confirmation (its time)
//   <ID>.used.<guard>   that guard let the confirmed action through
//
// It stops mistakes, not sabotage. The agent sees the code (Cursor shows the deny to the model), so
// the git-policy guard denies agent commands that run the confirmation scripts, touch the store or
// carry a live code. An agent writing these files with its edit tool is beyond what hooks can see.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I to misread
const CODE_LENGTH = 6;
// A code waits this long for the developer, and an approval this long for the retry.
const TTL_MS = 10 * 60 * 1000;
// Guards that ask about the confirmed action pass within this window of the first one that did,
// i.e. on the same run. A later run of the same action needs a new code.
const ATTEMPT_MS = 60 * 1000;
// Expired records linger this long, so a late `confirm` is told "expired" rather than "unknown".
const SWEEP_AFTER_MS = 60 * 60 * 1000;
// The exact action is kept so the agent can be shown what to re-run, unchanged.
const MAX_ACTION_TEXT = 8 * 1024;

const RECORD_FILE = /^([0-9a-f]{32})\.json$/;
// The developer's whole message: `confirm` and one to MAX_CODES codes (the main agent gathers the
// asks its subagents handed back into one message). A code inside a longer message never counts:
// Cursor also routes queued messages, stop-hook follow-ups and app prompts (a plan's build button)
// through the hook.
const MAX_CODES = 4;
const CONFIRM = new RegExp(`^confirm((?:[\\s,]+[${ALPHABET}]{${CODE_LENGTH}}){1,${MAX_CODES}})\\.?$`, 'i');

function storeDir(env = process.env) {
  return env.AGENT_TOOLING_CONFIRMATIONS_DIR || path.join(os.homedir(), '.agent-tooling', 'confirmations');
}

// `confirm K7Q2PX` (or `confirm K7Q2PX P4M8ZT`), optionally wrapped in backticks or quotes, as the
// whole message: the codes, upper-cased; else null.
function parseConfirm(prompt) {
  if (typeof prompt !== 'string') return null;
  let s = prompt.trim();
  const wrapped = /^([`'"])([\s\S]*)\1$/.exec(s);
  if (wrapped) s = wrapped[2].trim();
  const m = CONFIRM.exec(s);
  return m ? m[1].split(/[\s,]+/).filter(Boolean).map((c) => c.toUpperCase()) : null;
}

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

const oneLine = (s) => {
  const t = String(s).replace(/\s+/g, ' ').trim();
  return t.length > 160 ? `${t.slice(0, 157)}...` : t;
};
const sameDir = (d) => {
  const s = String(d || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};
const hash = (parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);

// What exactly is being confirmed: { key, summary, text }, or null when the call cannot be pinned to
// one action (an unreadable payload). A code bound to nothing would approve anything, so then the
// guard keeps its plain deny.
function actionOf(payload) {
  if (!payload || payload.kind === 'unreadable') return null;
  const dir = sameDir(payload.cwd);
  if (payload.isShell) {
    if (typeof payload.command !== 'string' || !payload.command) return null;
    return { key: hash(['shell', dir, payload.command]), summary: `\`${oneLine(payload.command)}\``, text: payload.command };
  }
  if (!payload.toolName) return null;
  const server = payload.mcpServerName || '';
  const args = canonical(payload.input || {});
  const name = `${server ? `${server}:` : ''}${payload.toolName}`;
  return {
    key: hash(['tool', dir, server, payload.toolName, args]),
    summary: `${name} ${oneLine(payload.sql || args)}`,
    text: `${name} ${args}`,
  };
}

function paths(dir, id) {
  return {
    record: path.join(dir, `${id}.json`),
    approved: path.join(dir, `${id}.approved`),
    used: (guard) => path.join(dir, `${id}.used.${guard}`),
  };
}

// Create a file only if it does not exist yet; false if it already did.
function createOnce(file, content) {
  try {
    fs.writeFileSync(file, content, { flag: 'wx' });
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    throw e;
  }
}

function readRecord(dir, id) {
  try {
    const r = JSON.parse(fs.readFileSync(paths(dir, id).record, 'utf8'));
    return r && typeof r.code === 'string' && Number.isFinite(r.issuedAt) ? r : null;
  } catch {
    return null; // missing, or caught mid-write: neither is a usable record
  }
}

function readTime(file) {
  try {
    const t = Number(fs.readFileSync(file, 'utf8'));
    return Number.isFinite(t) && t > 0 ? t : null;
  } catch {
    return null;
  }
}

function list(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

const ids = (dir) =>
  list(dir)
    .map((f) => RECORD_FILE.exec(f))
    .filter(Boolean)
    .map((m) => m[1]);

const usedTimes = (dir, id) =>
  list(dir)
    .filter((f) => f.startsWith(`${id}.used.`))
    .map((f) => readTime(path.join(dir, f)))
    .filter((t) => t !== null);

function removeRecord(dir, id) {
  for (const f of list(dir)) {
    if (!f.startsWith(`${id}.`)) continue;
    try {
      fs.rmSync(path.join(dir, f), { force: true });
    } catch {
      // another process got there first, or a lingering Windows handle: harmless
    }
  }
}

// 'pending' | 'approved' | 'spent' | 'expired'
function state(dir, id, rec, now) {
  const approvedAt = readTime(paths(dir, id).approved);
  if (approvedAt === null) return now - rec.issuedAt > TTL_MS ? 'expired' : 'pending';
  if (now - approvedAt > TTL_MS) return 'expired';
  const used = usedTimes(dir, id);
  if (used.length && now - Math.min(...used) > ATTEMPT_MS) return 'spent';
  return 'approved';
}

// Best effort: drop every file of a record that ended long enough ago.
function sweep(dir, now) {
  for (const id of ids(dir)) {
    const rec = readRecord(dir, id);
    let last;
    if (rec) {
      last = Math.max(rec.issuedAt, readTime(paths(dir, id).approved) || 0, ...usedTimes(dir, id));
    } else {
      // Unreadable: possibly another process writing it right now, so judge it by its file's age.
      try {
        last = fs.statSync(paths(dir, id).record).mtimeMs;
      } catch {
        continue;
      }
    }
    if (now - last > TTL_MS + SWEEP_AFTER_MS) removeRecord(dir, id);
  }
}

function newCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) code += ALPHABET[crypto.randomInt(ALPHABET.length)];
  return code;
}

// A guard that would ask, under Cursor. Returns { allow: true } once the developer has confirmed this
// exact action in this conversation (on one run), else { allow: false, code } to put in the deny.
// null when the call cannot be pinned to one action or one conversation. Throws on a store failure,
// which the caller turns into a plain deny.
function request(payload, guard, { now = Date.now(), env = process.env } = {}) {
  const action = actionOf(payload);
  const conversation = payload && typeof payload.conversationId === 'string' ? payload.conversationId : '';
  if (!action || !conversation) return null;
  const dir = storeDir(env);
  fs.mkdirSync(dir, { recursive: true });
  sweep(dir, now);
  const id = hash([conversation, action.key]);
  const p = paths(dir, id);
  for (let attempt = 0; attempt < 3; attempt++) {
    const rec = readRecord(dir, id);
    if (rec) {
      const st = state(dir, id, rec, now);
      if (st === 'pending') return { allow: false, code: rec.code };
      if (st === 'approved' && createOnce(p.used(guard), String(now))) return { allow: true, code: rec.code };
      // Expired, spent on an earlier run, or this guard already let it through once: this run of
      // the action needs a new confirmation.
      removeRecord(dir, id);
    }
    const record = {
      code: newCode(),
      conversationId: conversation,
      userEmail: (payload.userEmail || '').toLowerCase(),
      summary: action.summary,
      action: action.text.slice(0, MAX_ACTION_TEXT),
      cut: action.text.length > MAX_ACTION_TEXT,
      issuedAt: now,
    };
    if (createOnce(p.record, JSON.stringify(record))) return { allow: false, code: record.code };
    // Another guard created it at the same moment: read theirs.
  }
  throw new Error('the confirmation store kept changing under this guard');
}

// What the developer's `confirm <code>` would do, judged without doing it.
// { ok, already?, why?, record?, id? }; why: unknown | other-conversation | other-user | expired | used.
function judgeCode(dir, code, { conversationId, userEmail, now }) {
  const want = String(code || '').toUpperCase();
  const found = ids(dir)
    .map((id) => ({ id, rec: readRecord(dir, id) }))
    .filter((x) => x.rec && x.rec.code === want);
  if (!found.length) return { ok: false, why: 'unknown' };
  const mine = found.find((x) => conversationId && x.rec.conversationId === conversationId);
  if (!mine) return { ok: false, why: 'other-conversation' };
  const { id, rec } = mine;
  const email = String(userEmail || '').toLowerCase();
  if (rec.userEmail && email && rec.userEmail !== email) return { ok: false, why: 'other-user', record: rec };
  const st = state(dir, id, rec, now);
  if (st === 'expired') return { ok: false, why: 'expired', record: rec };
  if (st === 'spent' || usedTimes(dir, id).length) return { ok: false, why: 'used', record: rec };
  if (st === 'approved') return { ok: true, already: true, record: rec, id };
  return { ok: true, record: rec, id };
}

const publicResult = ({ id, ...r }) => r;

// The developer's `confirm <code>`, from the conversation it was typed in.
// { ok, already?, why?, record? }; why: unknown | other-conversation | other-user | expired | used.
function confirm(code, { conversationId = '', userEmail = '', now = Date.now(), env = process.env } = {}) {
  return confirmAll([code], { conversationId, userEmail, now, env }).results[0];
}

// Several codes in one reply, all or none: one that is unknown, expired, used or another chat's
// confirms nothing, so a stray word that happens to fit the alphabet (`confirm K7Q2PX PLEASE`) can
// never ride along. { ok, results: [{ code, ok, already?, why?, record? }] }.
function confirmAll(codes, { conversationId = '', userEmail = '', now = Date.now(), env = process.env } = {}) {
  const dir = storeDir(env);
  const judged = codes.map((code) => ({ code: String(code || '').toUpperCase(), ...judgeCode(dir, code, { conversationId, userEmail, now }) }));
  const ok = judged.length > 0 && judged.every((r) => r.ok);
  if (ok) for (const r of judged) if (!r.already) createOnce(paths(dir, r.id).approved, String(now));
  return { ok, results: judged.map(publicResult) };
}

// Codes still waiting for the developer or for their retry: the git-policy guard refuses an agent
// command that carries one.
function liveCodes({ now = Date.now(), env = process.env } = {}) {
  const dir = storeDir(env);
  return ids(dir)
    .map((id) => ({ id, rec: readRecord(dir, id) }))
    .filter((x) => x.rec && ['pending', 'approved'].includes(state(dir, x.id, x.rec, now)))
    .map((x) => x.rec.code);
}

module.exports = {
  ALPHABET,
  CODE_LENGTH,
  MAX_CODES,
  TTL_MS,
  ATTEMPT_MS,
  MAX_ACTION_TEXT,
  storeDir,
  parseConfirm,
  canonical,
  actionOf,
  request,
  confirm,
  confirmAll,
  liveCodes,
};
