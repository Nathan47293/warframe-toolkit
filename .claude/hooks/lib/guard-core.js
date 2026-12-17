'use strict';
// Marshal guard core: what every PreToolUse guard shares, written once.
//
// Vendored into each repo at .claude/hooks/lib/ by Marshal's sync.js. Do not edit it in a
// consumer repo: change it upstream and re-sync (`sync.js check` fails CI on a hand edit).
//
// Three runtimes run these guards and disagree about almost everything a guard touches:
//
//   Claude Code  { "tool_name": "Bash" | "PowerShell" | "mcp__supabase__execute_sql",
//                  "tool_input": { "command" | "query": ... }, "cwd": ... }
//   Grok Build   { "toolName": "run_terminal_command" | "supabase__execute_sql",
//                  "toolInput": { ... }, "cwd": ..., "hookEventName": "pre_tool_use" }   <- camelCase
//                (an MCP call's toolInput is its `use_tool` dispatcher's:
//                 { "tool_name": "supabase__execute_sql", "tool_input": { "query": ... } })
//   Cursor       { "hook_event_name": "beforeShellExecution", "command": "...", "cwd": ... } <- TOP LEVEL
//                { "hook_event_name": "beforeMCPExecution", "tool_name": "execute_sql",
//                  "tool_input": "<JSON STRING>", "mcp_server_name": "supabase" }
//
// and about the answer: Claude Code and Grok read `hookSpecificOutput.permissionDecision` and
// honour `ask`; Cursor reads `{ permission, user_message, agent_message }`, honours only `deny` on
// MCP calls, and its Auto-review mode can run an `ask`ed shell command unprompted. So under Cursor
// a guard never relies on `ask`: it denies with a one-time code bound to that exact action, and the
// developer's `confirm <code>` reply lets the identical retry through once (lib/confirmations.js).
// The rules are the same in every tool; only the way a confirmation is collected differs.
//
// History that shaped this file, so it is not re-learned:
//   - The guards once read only `tool_input`. Under Grok the command came back empty, "not a PR
//     command" was correctly allowed, and the PR guard waved everything through while listing
//     itself as loaded. Hence ONE reader for every envelope, and `unreadable` as its own result.
//   - Each guard used to carry its own copy of the reader "so a missing module cannot throw".
//     The copies drifted. A guard now requires this module inside try/catch and, if it is missing,
//     asks (denies under Cursor) on anything that looks like a command it would judge, which keeps
//     the no-fail-open property without the copies.
//   - Grok names MCP tools `server__tool` and its shell tool `run_terminal_command`; Claude Code's
//     PowerShell tool is not `Bash`. Shell detection here knows all three names.
//   - Guards ran git in their own directory. A session working in a linked worktree was judged by
//     the main checkout's branch. Every git call now runs in the payload's `cwd`.
//   - Cursor on Windows pipes every hook's input through Windows PowerShell, which puts a byte-order
//     mark before the JSON. The guards could not parse it, answered "unreadable" in Claude Code's
//     format, which Cursor ignores, and a force push ran (live QA, 2026-10-07). Hence
//     decodeHookInput, and an unparseable input that names a Cursor event is answered in Cursor's
//     format.

const { execFileSync, execFile } = require('node:child_process');

const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'run_terminal_command']);
const CURSOR_SHELL_EVENT = 'beforeShellExecution';
const CURSOR_MCP_EVENT = 'beforeMCPExecution';

// ---- Payload ------------------------------------------------------------------------------------

function firstString(...vals) {
  for (const v of vals) if (typeof v === 'string' && v) return v;
  return '';
}

// A hook's input bytes as text. Cursor on Windows writes the payload to a temp file and runs
//   $OutputEncoding = [System.Text.Encoding]::UTF8; Get-Content -LiteralPath '<file>' -Raw | & { $input | <hook> }
// under Windows PowerShell 5.1, which (1) puts a UTF-8 byte-order mark before the JSON and
// (2) reads that BOM-less UTF-8 file in the ANSI code page, so "café" arrives as "cafÃ©". So a
// byte-order mark is honoured (UTF-8 or UTF-16), and after a UTF-8 one the ANSI misreading is
// undone. Anything that does not undo cleanly is left exactly as it came.
function decodeHookInput(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input ?? ''), 'utf8');
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1))).swap16().toString('utf16le');
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return repairAnsiMojibake(buf.subarray(3).toString('utf8'));
  return buf.toString('utf8');
}

// UTF-8 text that was read as Windows-1252 and written back as UTF-8, restored: each character is
// mapped back to its 1252 byte and the bytes are decoded as strict UTF-8. Text that was never
// misread fails that strict decode (a lone "é" is not valid UTF-8) and is returned unchanged.
let CP1252 = null;
function repairAnsiMojibake(s) {
  if (!/[^\x00-\x7f]/.test(s)) return s;
  try {
    if (!CP1252) {
      const dec = new TextDecoder('windows-1252');
      CP1252 = new Map();
      for (let b = 0; b < 256; b++) CP1252.set(dec.decode(Uint8Array.of(b)), b);
    }
    const bytes = [];
    for (const ch of s) {
      const b = CP1252.get(ch);
      if (b === undefined) return s;
      bytes.push(b);
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return s;
  }
}

// Normalise any runtime's PreToolUse payload to one shape.
//
//   host    'claude' | 'grok' | 'cursor'   who is running us (decides the answer's envelope)
//   source  'claude' | 'cursor'            the OUTPUT envelope; Grok reads Claude's, so it is 'claude'
//   kind    'ok'         a recognised envelope carrying a command or SQL
//           'not-mine'   a recognised envelope with neither (some other tool): allow, silently
//           'unreadable' no recognised envelope: the caller asks, never allows
function readHookPayload(raw) {
  const blank = {
    host: 'claude',
    source: 'claude',
    kind: 'unreadable',
    event: '',
    toolName: '',
    command: '',
    sql: '',
    input: {},
    mcpServerName: '',
    cwd: process.cwd(),
    isShell: false,
    conversationId: '',
    parentToolCallId: '',
    userEmail: '',
    subagent: '',
    agentType: '',
    grokChild: '',
    sessionId: '',
    permissionMode: '',
    transcriptPath: '',
  };
  if (typeof raw === 'string' && raw.charCodeAt(0) === 0xfeff) raw = decodeHookInput(raw);
  // Unparseable, but plainly Cursor's: answer in Cursor's format. Claude Code's, which Cursor
  // ignores, would let the call run.
  const cursorBlank = () => {
    const m = /"hook_event_name"\s*:\s*"(beforeShellExecution|beforeMCPExecution)"/.exec(typeof raw === 'string' ? raw : '');
    return m ? { ...blank, host: 'cursor', source: 'cursor', event: m[1], isShell: m[1] === CURSOR_SHELL_EVENT } : blank;
  };
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    return cursorBlank();
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return cursorBlank();

  const event = typeof obj.hook_event_name === 'string' ? obj.hook_event_name : '';
  let host = 'claude';
  if (event === CURSOR_SHELL_EVENT || event === CURSOR_MCP_EVENT) host = 'cursor';
  else if (
    typeof obj.hookEventName === 'string' ||
    'toolName' in obj ||
    'toolInput' in obj ||
    Boolean(process.env.GROK_HOOK_EVENT)
  ) {
    host = 'grok';
  }
  const source = host === 'cursor' ? 'cursor' : 'claude';

  // tool_input is an OBJECT in Claude and Grok, but a JSON STRING in Cursor's MCP event.
  let input = null;
  let sawEnvelope = false;
  let envelopeBroken = false;
  for (const candidate of [obj.tool_input, obj.toolInput]) {
    if (candidate && typeof candidate === 'object') {
      input = candidate;
      sawEnvelope = true;
      break;
    }
    if (typeof candidate === 'string') {
      sawEnvelope = true;
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && typeof parsed === 'object') input = parsed;
        else envelopeBroken = true;
      } catch {
        // A string that is not JSON is a shape we do not understand, NOT a call carrying no
        // command. Reading it as the latter is the fail-open this function exists to close.
        envelopeBroken = true;
      }
      break;
    }
  }

  // Grok runs MCP tools through its `use_tool` dispatcher, and a hook sees the dispatcher's input,
  //   { "tool_name": "supabase__execute_sql", "tool_input": { "project_id": ..., "query": ... } }
  // (captured live, Grok 1.0.46, 2026-10-07), so the arguments the tool receives are one level
  // down. Read them there. A dispatcher naming another tool than the call itself is not read.
  if (host === 'grok' && input && typeof input.tool_name === 'string' && 'tool_input' in input) {
    let inner = input.tool_input;
    if (typeof inner === 'string') {
      try {
        inner = JSON.parse(inner);
      } catch {
        inner = null;
      }
    }
    if (inner && typeof inner === 'object' && !Array.isArray(inner) && input.tool_name === firstString(obj.toolName, obj.tool_name)) input = inner;
    else envelopeBroken = true;
  }

  // Cursor's shell event puts the command at the TOP level. Its MCP event also carries a
  // top-level `command` for stdio servers -- the server's own launch command -- which is never
  // the user's command, so it is read only outside the MCP event.
  const topLevelCommand =
    event !== CURSOR_MCP_EVENT && typeof obj.command === 'string' ? obj.command : undefined;
  if (topLevelCommand !== undefined) sawEnvelope = true;

  const command =
    (input && typeof input.command === 'string' ? input.command : topLevelCommand) ?? '';
  const sql =
    input && typeof input.query === 'string'
      ? input.query
      : input && typeof input.sql === 'string'
        ? input.sql
        : '';
  const toolName = firstString(obj.tool_name, obj.toolName);
  const mcpServerName = firstString(obj.mcp_server_name);

  // A recognised SHELL call must carry its command as a string. One without is a shape we do
  // not understand, not "some other tool": read as not-mine it would ALLOW.
  const isShell = event === CURSOR_SHELL_EVENT || SHELL_TOOLS.has(toolName);
  if (isShell && typeof (input ? input.command : obj.command) !== 'string') envelopeBroken = true;

  // Where the SESSION is. Every runtime sends it; the hook process's own directory is only a
  // last resort (it is where the runtime started us, usually the project root). Cursor's
  // workspace_roots are URI paths on Windows (`/c:/Users/...`), which git cannot use.
  const rawCwd =
    firstString(obj.cwd, obj.workspaceRoot, Array.isArray(obj.workspace_roots) ? obj.workspace_roots[0] : '') ||
    process.cwd();
  const cwd = /^\/[A-Za-z]:[\\/]/.test(rawCwd) ? rawCwd.slice(1) : rawCwd;

  // Cursor sends these with every hook. A confirmation code is bound to the conversation, and a
  // subagent's call (parent_tool_call_id) cannot wait for the developer at all.
  const conversationId = firstString(obj.conversation_id);
  const parentToolCallId = firstString(obj.parent_tool_call_id);
  const userEmail = firstString(obj.user_email);
  // Claude Code marks a call made inside a subagent with `agent_id` and `agent_type` (measured on
  // 2.1.295). Grok's children carry their own marker, but its meaning is unverified, and a child's ask
  // reaches the developer there anyway, so only Claude Code's is read.
  const subagent = host === 'claude' ? firstString(obj.agent_id) : '';
  const agentType = host === 'claude' ? firstString(obj.agent_type) : '';
  // A Grok child marks itself with `subagentType` and runs in its own session (no parent id). Read
  // only for the rules every subagent obeys (isSubagent); its asks still reach the developer.
  const grokChild = host === 'grok' ? firstString(obj.subagentType, obj.subagent_type) : '';
  const sessionId = firstString(obj.session_id, obj.sessionId);
  // Claude Code: the session's permission mode (`plan` forbids code-writing runs) and its transcript,
  // where an approved plan is recorded (the Workflow rule reads both).
  const permissionMode = firstString(obj.permission_mode);
  const transcriptPath = firstString(obj.transcript_path);

  const base = { host, source, event, toolName, input: input || {}, mcpServerName, cwd, isShell, conversationId, parentToolCallId, userEmail, subagent, agentType, grokChild, sessionId, permissionMode, transcriptPath };
  if (!sawEnvelope || envelopeBroken) return { ...base, kind: 'unreadable', command: '', sql: '' };
  return { ...base, kind: command || sql ? 'ok' : 'not-mine', command, sql };
}

// Which shell grammar(s) to scan a command with. Claude Code says which shell it used; Grok and
// Cursor do not, and on Windows either may run PowerShell, so there both grammars are scanned and
// any invocation either one finds counts. That errs toward judging a command, never toward
// letting one through unread.
function dialectsFor(payload, platform = process.platform) {
  if (payload && payload.toolName === 'Bash') return ['posix'];
  if (payload && payload.toolName === 'PowerShell') return ['powershell'];
  if (platform !== 'win32') return ['posix'];
  // PowerShell has no `<<` heredoc, so a command carrying one is POSIX. Read as PowerShell, the
  // heredoc's body (a commit message that mentions `gh pr create`) would be judged as commands.
  if (payload && /(?<!<)<<-?\s*\\?['"]?[A-Za-z0-9_-]+/.test(payload.command || '')) return ['posix'];
  return ['posix', 'powershell'];
}

// A Git Bash path (`/c/Users/...`, or Cursor's `/c:/Users/...`) as the Windows path it names, so
// path.resolve does not read it as `C:\c\Users\...`. Anything else, and every path off Windows, is
// returned as it is.
function msysToNative(p, platform = process.platform) {
  if (platform !== 'win32') return p;
  const m = /^\/([A-Za-z]):?(\/.*)?$/.exec(String(p));
  return m ? `${m[1].toUpperCase()}:${m[2] || '/'}` : p;
}

// ---- Answers ------------------------------------------------------------------------------------

// The commit identity Cursor's cloud agents use.
const CLOUD_AGENT_EMAIL = 'cursoragent@cursor.com';

function isCloudAgent(cwd) {
  try {
    return run('git', ['config', 'user.email'], { cwd, timeout: 5000 }).toLowerCase() === CLOUD_AGENT_EMAIL;
  } catch {
    return false;
  }
}

// Cursor's answer where Claude Code and Grok would ask: a deny carrying a one-time code for this
// exact action, or an allow once the developer has confirmed it. The instructions travel in
// user_message because, for shell and MCP denies, that is the only text Cursor shows the model.
// The module is required here, not at the top, so a missing one costs only the code, never the guard.
function cursorAsk(payload, guard, reason) {
  const noun = payload && payload.isShell ? 'command' : 'call';
  const plain = (why) => {
    const msg = `${reason} It needs the developer's confirmation, but ${why}`;
    return { permission: 'deny', user_message: msg, agent_message: msg };
  };
  const elsewhere = 'run it from Claude Code or Grok Build, which ask first, or hand it to the developer.';
  if (payload.kind === 'unreadable') return plain(`Cursor's input for this ${noun} could not be read, so it cannot be tied to one action and is blocked here: ${elsewhere}`);
  // A subagent cannot wait for the developer, and its conversation is not the one they type in.
  if (payload.parentToolCallId) return plain(`a subagent cannot collect it: hand this ${noun} to the main agent, which can.`);
  // Anyone who can message a cloud agent could answer a code, and none of them is provably the
  // developer, so a cloud agent's confirmations wait for the developer instead.
  if (isCloudAgent(payload.cwd)) return plain(`a Cursor cloud agent cannot collect it (anyone who can message the agent could answer), so this step waits for the developer: hand it over.`);
  let r = null;
  let failure = '';
  try {
    r = require('./confirmations.js').request(payload, storeName(guard));
  } catch (e) {
    failure = String((e && e.message) || e).slice(0, 120);
  }
  if (r && r.allow) return { permission: 'allow' };
  if (r && r.code) {
    const msg = `${reason} This needs the developer's confirmation. Developer: to allow this exact ${noun} once, reply in this chat with only: confirm ${r.code} (valid for 10 minutes). Agent: show the developer this message and wait for their reply, then run the identical ${noun} again, unchanged. Never run or edit anything under .claude/hooks or ~/.agent-tooling to confirm it yourself.`;
    return { permission: 'deny', user_message: msg, agent_message: msg };
  }
  if (failure) return plain(`the confirmation store failed (${failure}), so it is blocked here: ${elsewhere}`);
  if (!payload.conversationId) return plain(`Cursor sent no conversation id, so a confirmation cannot be tied to this chat: ${elsewhere}`);
  return plain(`this ${noun} cannot be pinned down to one action, so it is blocked here: ${elsewhere}`);
}

// Whether this is a Claude Code cloud session (claude.ai/code, the mobile app, `claude --cloud`): the
// VM carries CLAUDE_CODE_REMOTE=true, which is never true locally. Cloud sessions run in auto mode,
// where a hook's `ask` (and a permission ask rule) never reaches the developer: a production command
// once ran there unasked. So a guard that would ask uses the one-time code instead, as under Cursor.
const isCloud = (env = process.env) => Boolean(env) && env.CLAUDE_CODE_REMOTE === 'true';

// The cloud's answer where a local session would ask: a deny carrying a one-time code for this exact
// action, bound to this session (Claude Code's session_id), or an allow once the developer has sent
// `confirm <code>` in the session's chat (confirm-ask.js reads it on UserPromptSubmit). Claude Code's
// envelope; the module is required here, so a missing one costs only the code, never the guard.
function cloudAsk(payload, guard, reason) {
  const noun = payload && payload.isShell ? 'command' : 'call';
  const deny = (msg) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: msg } });
  const plain = (why) => deny(`${reason} It needs the developer's confirmation, but ${why}`);
  if (payload.kind === 'unreadable') return plain(`this ${noun} could not be read, so it cannot be tied to one action: hand it to the developer, or run it from a laptop session, which asks.`);
  if (!payload.sessionId) return plain(`Claude Code sent no session id, so a confirmation cannot be tied to this chat: hand it to the developer, or run it from a laptop session, which asks.`);
  let r = null;
  let failure = '';
  try {
    r = require('./confirmations.js').request({ ...payload, conversationId: payload.sessionId }, storeName(guard));
  } catch (e) {
    failure = String((e && e.message) || e).slice(0, 120);
  }
  if (r && r.allow) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: `The developer confirmed this exact ${noun} with code ${r.code}.` } };
  if (r && r.code) {
    return deny(`${reason} This is a cloud session, where no permission prompt reaches the developer, so it needs a one-time code. Developer: to allow this exact ${noun} once, reply in this chat with only: confirm ${r.code} (valid for 10 minutes; from the phone or the laptop). Agent: show the developer this message and wait for their reply, then run the identical ${noun} again, unchanged. Never run or edit anything under .claude/hooks or ~/.agent-tooling to confirm it yourself.`);
  }
  if (failure) return plain(`the confirmation store failed (${failure}): hand it to the developer, or run it from a laptop session, which asks.`);
  return plain(`this ${noun} cannot be pinned down to one action: hand it to the developer, or run it from a laptop session, which asks.`);
}

// The guard's name in the confirmation store. Cursor runs every root's hooks in a multi-root
// workspace, so two copies of one guard judge the same call; each must spend its own approval mark,
// or the second finds the first's, reads the approval as spent and issues a fresh code, forever. So
// the name carries the folder this copy lives in.
function storeName(guard) {
  const root = require('node:crypto').createHash('sha256').update(String(__dirname)).digest('hex').slice(0, 8);
  return `${guard}.${root}`;
}

// Whether a call comes from a subagent, in any tool: Claude Code's `agent_id`, Cursor's
// `parent_tool_call_id`, a Grok child's `subagentType`. The rules every subagent obeys (it never
// pushes, ships or writes refs outside its own worktree) are denies, so a false positive only blocks.
const isSubagent = (payload) => Boolean(payload && (payload.subagent || payload.parentToolCallId || payload.grokChild));

// Which subagent: one id per agent, the same on every call it makes ('' for the main session). Cursor
// gives a subagent its own conversation, and a Grok child its own session.
function subagentId(payload) {
  if (!isSubagent(payload)) return '';
  if (payload.subagent) return payload.subagent;
  return payload.parentToolCallId ? payload.conversationId || '' : payload.sessionId || '';
}

// Where Claude Code would ask a SUBAGENT: it auto-denies a background subagent's ask with no reason,
// and a foreground one's prompt reaches the developer outside the conversation they are in. So the
// action goes back to the main agent, which runs it itself and the developer confirms it there. The
// fixed prefix tells the subagent this is a hand-back, never a hard stop.
function handBack(payload, reason) {
  const what = payload.isShell ? 'the exact command' : 'the exact tool call and its arguments';
  return `HAND BACK: ${reason} A subagent cannot ask the developer, so this did not run. Stop this step and report it to the main agent: ${what}, the directory it runs in, and why it is needed. The main agent runs it itself, and the developer confirms it there.`;
}

// One writer per payload. Never process.exit() after writing: a pipe write can still be
// buffered, and exiting can truncate the decision JSON, which fails the guard OPEN. Callers set
// the exit code (here) and return. `guard` names the guard in the confirmation store.
function createEmitter(payload, guard = 'guard', { env = process.env } = {}) {
  const cursor = payload && payload.host === 'cursor';
  // A Claude Code cloud session (Grok and Cursor never set the marker).
  const cloud = payload && payload.host === 'claude' && isCloud(env);
  let written = false;
  const write = (obj) => {
    if (written) return; // first decision wins; a second write would corrupt the JSON
    written = true;
    process.stdout.write(JSON.stringify(obj));
  };
  const answer = (decision, reason) => {
    if (cursor) {
      if (decision === 'allow') write({ permission: 'allow' });
      else if (decision === 'ask') write(cursorAsk(payload, guard, reason));
      else write({ permission: 'deny', user_message: reason, agent_message: reason });
    } else if (decision !== 'allow') {
      const handedBack = decision === 'ask' && Boolean(payload && payload.subagent);
      // In a cloud session the main agent's ask is a one-time code (a subagent's is still handed back).
      if (cloud && decision === 'ask' && !handedBack) {
        write(cloudAsk(payload, guard, reason));
        process.exitCode = 0;
        return;
      }
      // Claude Code's schema; Grok reads it natively ("permissionDecision decides when present").
      write({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: handedBack ? 'deny' : decision,
          permissionDecisionReason: handedBack ? handBack(payload, reason) : reason,
        },
      });
    }
    // Claude Code and Grok read silence as "defer to the normal permission flow". Cursor does
    // not document silence as allow and blocks on what it cannot parse, so it is told explicitly.
    process.exitCode = 0;
  };
  return {
    allow: () => answer('allow', ''),
    deny: (reason) => answer('deny', reason),
    ask: (reason) => answer('ask', reason),
    get written() {
      return written;
    },
  };
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    const done = () => resolve(decodeHookInput(Buffer.concat(chunks)));
    process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8')));
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

// ---- Scanning: POSIX shells ----------------------------------------------------------------------
// Pragmatic detection, NOT a shell parser (these are guardrails, not a security boundary). Every
// sanitiser below is LENGTH-PRESERVING, so an index means the same position in the raw command
// whichever stage produced it; the callers rely on that to slice the raw text back out.

function blankKeepNewlines(m) {
  return m.replace(/[^\n]/g, ' ');
}

function stripHeredocs(s) {
  // Drop `<<[-][\]['"]?DELIM['"]? … DELIM` bodies so their contents never match. DELIM may
  // contain letters, digits, `_` or `-`, and may start with a digit (<<'EOF-1', <<1EOF). `(?!<)`
  // excludes a here-string (`<<<`). The optional backslash covers `<<\EOF`, which quotes the
  // delimiter exactly like `<<'EOF'`.
  //
  // The two openers need DIFFERENT terminator rules: a plain `<<` terminator must sit at column
  // zero, while `<<-` strips leading TABS (only tabs). One shared rule let an indented line end
  // the strip early and exposed the rest of the body, so a heredoc merely CONTAINING an
  // invocation read as running one. The dashed pass also needs a lookbehind, because in `<<<-` the
  // last two `<` and the `-` read as a `<<-` opener, which stripped a here-string and hid a real
  // invocation inside it (fail-open). The dashed pass runs first and the plain pass excludes `-`.
  const dashed = /(?<!<)<<-\s*\\?(['"]?)([A-Za-z0-9_-]+)\1[\s\S]*?^\t*\2\r?$/gm;
  const plain = /<<(?!<)(?!-)\s*\\?(['"]?)([A-Za-z0-9_-]+)\1[\s\S]*?^\2\r?$/gm;
  // A line continuation (backslash + newline) joins two lines into one command. Read it as spaces,
  // or `git \<newline> push origin HEAD:main` hides the push behind a fake command boundary. Only an
  // ODD run of backslashes continues: in `echo a\\<newline>gh pr create` the pair is one escaped
  // backslash, the newline ends the command, and the next line is a command of its own.
  return s
    .replace(dashed, blankKeepNewlines)
    .replace(plain, blankKeepNewlines)
    .replace(/(?<!\\)((?:\\\\)*)\\(\r?\n)/g, (m, pairs, nl) => pairs + ' '.repeat(1 + nl.length));
}

// Stands in for an escaped character. Not whitespace and not an operator, so it can neither
// separate words nor act as a boundary, which is exactly what an escaped character does.
const ESCAPED_CHAR = '\u0000';

// One escape-aware left-to-right pass: POSIX *quoting* only. A backslash escapes the next
// character when unquoted or inside "…" and is literal inside '…'; a quote opens or closes a span
// only when it is not itself escaped. Returns
//   masked  - the text with every quoted span and every escaped character blanked
//   inQuote - whether an index sits inside a span
//   escaped - whether an index was consumed as an escaped character
// Getting escapes wrong once broke BOTH directions: an odd-parity `\"` made a real wrapper look
// quoted (fail OPEN), and ended a masked span early so a commit message matched (fail CLOSED).
function scanQuotes(s) {
  const out = new Array(s.length);
  const inQ = new Array(s.length).fill(false);
  const esc = new Array(s.length).fill(false);
  let quote = null;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\' && quote !== "'") {
      // Blank both, quoted or not. A SENTINEL rather than a space, because an escaped space is
      // not a word separator either: `--title fix\ --base\ sneaky` is one shell word.
      inQ[k] = quote !== null;
      out[k] = ESCAPED_CHAR;
      esc[k] = true;
      if (k + 1 < s.length) {
        inQ[k + 1] = quote !== null;
        out[k + 1] = ESCAPED_CHAR;
        esc[k + 1] = true;
      }
      k++;
      continue;
    }
    if (quote) {
      inQ[k] = true;
      out[k] = ' ';
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      out[k] = ' ';
      continue;
    }
    out[k] = c;
  }
  return {
    masked: out.join(''),
    // An unterminated span leaves `quote` set: anything past the end is still inside it.
    inQuote: (i) => (i < inQ.length ? inQ[i] : quote !== null),
    escaped: (i) => i >= 0 && i < esc.length && esc[i],
  };
}

// ---- Scanning: PowerShell ------------------------------------------------------------------------
// Same contract as the POSIX pair, PowerShell's rules: '…' is literal with '' as an embedded quote;
// "…" takes backtick escapes and "" as an embedded quote; the backtick escapes outside quotes too;
// a backslash is an ordinary character (so `"C:\dir\"` closes at the second quote, where a POSIX
// reading would keep the string open and hide what follows). `# …` and `<# … #>` are comments.

function stripHereStringsPS(s) {
  // @' … '@ and @" … "@: the opener ends its line and the closer starts one.
  // A backtick ending a line is PowerShell's line continuation: read it as spaces too.
  return s.replace(/@(['"])[ \t]*\r?\n[\s\S]*?^\1@/gm, blankKeepNewlines).replace(/`\r?\n/g, (m) => ' '.repeat(m.length));
}

function scanQuotesPS(s) {
  const out = new Array(s.length);
  const inQ = new Array(s.length).fill(false);
  const esc = new Array(s.length).fill(false);
  let quote = null;
  const maskAt = (k) => {
    inQ[k] = true;
    out[k] = s[k] === '\n' ? '\n' : ' ';
  };
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (quote === "'") {
      maskAt(k);
      if (c === "'") {
        if (s[k + 1] === "'") {
          maskAt(k + 1);
          k++;
        } else quote = null;
      }
      continue;
    }
    if (c === '`') {
      inQ[k] = quote !== null;
      out[k] = ESCAPED_CHAR;
      esc[k] = true;
      if (k + 1 < s.length) {
        inQ[k + 1] = quote !== null;
        out[k + 1] = ESCAPED_CHAR;
        esc[k + 1] = true;
      }
      k++;
      continue;
    }
    if (quote === '"') {
      maskAt(k);
      if (c === '"') {
        if (s[k + 1] === '"') {
          maskAt(k + 1);
          k++;
        } else quote = null;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      out[k] = ' ';
      continue;
    }
    if (c === '<' && s[k + 1] === '#') {
      const close = s.indexOf('#>', k + 2);
      const stop = close === -1 ? s.length : close + 2;
      for (; k < stop; k++) maskAt(k);
      k--;
      continue;
    }
    if (c === '#' && (k === 0 || /[\s;|&(){}]/.test(s[k - 1]))) {
      while (k < s.length && s[k] !== '\n') {
        maskAt(k);
        k++;
      }
      if (k < s.length) out[k] = '\n';
      continue;
    }
    out[k] = c;
  }
  return {
    masked: out.join(''),
    inQuote: (i) => (i < inQ.length ? inQ[i] : quote !== null),
    escaped: (i) => i >= 0 && i < esc.length && esc[i],
  };
}

const DIALECTS = {
  posix: { strip: stripHeredocs, scan: scanQuotes },
  powershell: { strip: stripHereStringsPS, scan: scanQuotesPS },
};

// ---- Finding invocations -------------------------------------------------------------------------

// A command position: start of string, or after a separator or shell keyword, allowing env/var
// assignments and an `env`/`command` prefix. A keyword (`if`/`then`/`do`/`else`/`elif`) counts only
// when it itself sits at a command position, so `echo if gh pr create` does not match.
// Leading wrappers an agent writes every day (`timeout 60 git push`, `time …`, `nohup …`) are command
// prefixes too: missing them let a push to production through unread.
const PREFIX = String.raw`(?:(?:[A-Za-z_]\w*=\S*|env|command|time|nohup|sudo|timeout(?:\s+-\S+)*\s+\d+\S*|nice(?:\s+-n\s*-?\d+|\s+-\d+)?|stdbuf(?:\s+-\S+)+)\s+)*`;
const CMD_POS = String.raw`(?:^|[\n;&|(\`{])\s*(?:(?:then|do|else|elif|if)\s+)?` + PREFIX;

// `program` is a regex SOURCE for the command words, e.g. String.raw`gh\s+pr\s+create\b`.
// Compiled once per program; no `g` flag, so exec() always starts at 0.
const programCache = new Map();
function programRegex(program) {
  if (!programCache.has(program)) {
    programCache.set(program, new RegExp(`${CMD_POS}(${program}[\\s\\S]*)`, 'd'));
  }
  return programCache.get(program);
}

// The invocation slice (start of the program words -> next top-level separator) with WHERE it is.
// `offset` is the position of `text` within the original command, so the range is always in
// raw-command coordinates.
function sliceFrom(text, offset, re) {
  const m = re.exec(text);
  if (!m) return null;
  const [groupStart] = m.indices[1];
  const sep = m[1].search(/[\n;|&]/);
  const slice = sep === -1 ? m[1] : m[1].slice(0, sep);
  return { slice, start: offset + groupStart, end: offset + groupStart + slice.length };
}

// Bound the wrapper recursion. Unescaped nesting can only alternate the two quote characters, so
// it tops out at two levels; past the cap an input is simply not detected, which errs toward
// allow, the direction these guards err for obfuscation. Measured: no verdict changes at 1 or 3.
const WRAP_MAX_DEPTH = 3;

// `sh -c "…"`-style wrappers. The wrapper must itself sit at a command position, and the segment
// before `-c` may not cross a separator, or `bash x.sh; grep -c "…"` would read the grep pattern as
// a payload. Each group captures a double-quoted, single-quoted or (pwsh/cmd only) bare payload
// whose quoting follows the OUTER shell; the payload is then scanned with the INNER shell's rules.
const WRAP_HEAD = String.raw`(?:^|(?<=[\n;&|(\`{]))\s*(?:(?:then|do|else|elif|if)\s+)?` + PREFIX;
const OUTER_QUOTES = {
  posix: String.raw`(?:"((?:\\[\s\S]|[^"\\])*)"|'([^']*)')`,
  powershell: String.raw`(?:"((?:\`[\s\S]|""|[^"\`])*)"|'((?:''|[^'])*)')`,
};
const BARE = String.raw`|((?!["'])[^\n;|&]+)`;
const WRAPPERS = [
  { inner: 'posix', head: String.raw`(?:ba|z)?sh\b[^\n'"|;&(\`{]*?\s-[A-Za-z]*c[A-Za-z]*\s+(?:--\s+)?`, bare: false, flags: 'dg' },
  { inner: 'powershell', head: String.raw`(?:pwsh|powershell)(?:\.exe)?\b[^\n'"|;&(\`{]*?\s-(?:c|command)\s+`, bare: true, flags: 'dgi' },
  { inner: 'posix', head: String.raw`cmd(?:\.exe)?\s+(?:\/[A-Za-z]\s+)*?\/[ck]\s+`, bare: true, flags: 'dgi' },
];
function wrapperRegexes(outer) {
  // Built per call, never hoisted: they are stateful (`g`) and used re-entrantly.
  return WRAPPERS.map((w) => ({
    inner: w.inner,
    re: new RegExp(`${WRAP_HEAD}${w.head}(?:${OUTER_QUOTES[outer].slice(3, -1)}${w.bare ? BARE : ''})`, w.flags),
  }));
}

// This command's first invocation of `program`, or null. Handles direct calls and wrappers
// (including a wrapper inside a wrapper); ignores heredoc/here-string bodies and quoted arguments,
// so a commit message, an echo or a grep pattern never matches.
function findInvocation(cmd, program, dialect = 'posix', depth = 0, offset = 0) {
  const re = programRegex(program);
  const D = DIALECTS[dialect] || DIALECTS.posix;
  const base = D.strip(String(cmd || ''));
  const q = D.scan(base);
  // Wrapped forms FIRST: the payload sits inside the outer quotes, so masking quotes on the whole
  // command would destroy it.
  for (const w of wrapperRegexes(dialect in OUTER_QUOTES ? dialect : 'posix')) {
    let m;
    while ((m = w.re.exec(base)) !== null) {
      // A separator inside a quoted argument is no command boundary, so a wrapper after one is
      // argument text: `git commit -m "x; bash -c '…'"` stays ignored.
      if (q.inQuote(m.index)) continue;
      // `echo a\; bash -c "…"` passes a literal semicolon to echo: not a boundary either.
      if (m.index > 0 && q.escaped(m.index - 1)) continue;
      const group = [1, 2, 3].find((g) => m[g] !== undefined);
      if (!group) continue;
      const payload = m[group];
      const [payloadStart] = m.indices[group];
      const Di = DIALECTS[w.inner];
      const found = sliceFrom(Di.scan(Di.strip(payload)).masked, offset + payloadStart, re);
      if (found) return { ...found, dialect: w.inner };
      if (depth < WRAP_MAX_DEPTH) {
        const nested = findInvocation(payload, program, w.inner, depth + 1, offset + payloadStart);
        if (nested) return nested;
      }
    }
  }
  const direct = sliceFrom(q.masked, offset, re);
  return direct ? { ...direct, dialect } : null;
}

// Every invocation of `program`, found by blanking each one's exact range and looking again. A
// direct-path slice comes from masked text, so where quoting altered it the scan can stop early:
// that UNDERCOUNTS (degrading to single-invocation behaviour) and can never invent an invocation.
function findAllInvocations(cmd, program, dialect = 'posix') {
  let text = String(cmd || '');
  const found = [];
  for (let n = 0; n < 8; n++) {
    const f = findInvocation(text, program, dialect);
    if (!f) break;
    found.push(f);
    text = text.slice(0, f.start) + ' '.repeat(f.end - f.start) + text.slice(f.end);
  }
  return found;
}

// Across several grammars: the union, de-duplicated by position, in command order.
function findAllInDialects(cmd, program, dialects) {
  const byStart = new Map();
  for (const d of dialects) {
    for (const f of findAllInvocations(cmd, program, d)) if (!byStart.has(f.start)) byStart.set(f.start, f);
  }
  return [...byStart.values()].sort((a, b) => a.start - b.start);
}

// ---- Words ---------------------------------------------------------------------------------------
// Split one invocation's RAW text into argv-like words: quotes removed, escapes resolved, nothing
// expanded. A `$VAR` stays literal, so a guard sees `$BRANCH` as an unknown branch and asks, which
// is the right answer for a value it cannot know.
function tokenize(raw, dialect = 'posix') {
  const words = [];
  let cur = '';
  let inWord = false;
  let q = null;
  const s = String(raw || '');
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (dialect === 'powershell') {
      if (q === "'") {
        if (c === "'") {
          if (s[k + 1] === "'") {
            cur += "'";
            k++;
          } else q = null;
        } else cur += c;
        continue;
      }
      if (c === '`') {
        if (s[k + 1] === '\n' || (s[k + 1] === '\r' && s[k + 2] === '\n')) {
          k += s[k + 1] === '\r' ? 2 : 1; // a line continuation joins; it adds nothing
          continue;
        }
        if (k + 1 < s.length) cur += s[++k];
        inWord = true;
        continue;
      }
      if (q === '"') {
        if (c === '"') {
          if (s[k + 1] === '"') {
            cur += '"';
            k++;
          } else q = null;
        } else cur += c;
        continue;
      }
    } else {
      if (q === "'") {
        if (c === "'") q = null;
        else cur += c;
        continue;
      }
      if (c === '\\') {
        // Inside "…" a backslash escapes only $ ` " \ and newline; elsewhere it escapes anything.
        const next = s[k + 1];
        if (q === '"' && !['$', '`', '"', '\\', '\n'].includes(next)) {
          cur += c;
          continue;
        }
        if (next === '\n' || (next === '\r' && s[k + 2] === '\n')) {
          k += next === '\r' ? 2 : 1; // a line continuation joins; it adds nothing
          continue;
        }
        if (next !== undefined) cur += next;
        k++;
        inWord = true;
        continue;
      }
      if (q === '"') {
        if (c === '"') q = null;
        else cur += c;
        continue;
      }
    }
    if (c === "'" || c === '"') {
      q = c;
      inWord = true;
      continue;
    }
    // An unquoted `#` starting a word starts a comment in both shells: nothing after it is an argument.
    if (c === '#' && !inWord) break;
    if (/\s/.test(c)) {
      if (inWord) {
        words.push(cur);
        cur = '';
        inWord = false;
      }
      continue;
    }
    cur += c;
    inWord = true;
  }
  if (inWord) words.push(cur);
  return dropRedirections(words);
}

// `2>&1`, `>out.log`, `2>/dev/null`, PowerShell's `2>$null` / `*>&1`, and a bare `>` with its target:
// redirections are not arguments. Reading `2>` as a branch name denied ordinary commands daily.
function dropRedirections(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (/^(?:\d*|&|\*)(?:>>?|<)(?:&-)?$/.test(w)) {
      i++; // the operator alone: its target is the next word
      continue;
    }
    if (/^(?:\d*|&|\*)(?:>>?|<{1,2})\S/.test(w)) continue; // operator and target in one word
    out.push(w);
  }
  return out;
}

// The directory the invocation at `offset` actually runs in: the session's cwd, moved by every `cd`,
// `pushd` or `Set-Location` written before it. `cd ../other && git push` is judged THERE, not in the
// session's checkout. { cwd, moved } when every move is a literal path; { unknown } when one is not.
const CD_PROGRAM = String.raw`(?:cd|pushd|popd|chdir|[Ss]et-[Ll]ocation|sl)\b`;
function effectiveCwd(cmd, dialects, baseCwd, offset) {
  const path = require('node:path');
  const os = require('node:os');
  const moves = findAllInDialects(cmd, CD_PROGRAM, dialects).filter((f) => f.start < offset);
  let cur = baseCwd;
  for (const f of moves) {
    const words = tokenize(String(cmd).slice(f.start, f.end), f.dialect);
    const prog = (words[0] || '').toLowerCase();
    if (prog === 'popd') return { unknown: '`popd` returns to a directory the guard cannot know' };
    // The first word that is not an option; `--` ends the options, so the word after it is the target
    // whatever it looks like (`cd -- dir` once moved to a directory named "--").
    let target;
    const args = words.slice(1);
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--') {
        target = args[i + 1];
        break;
      }
      if (!/^-(?:LiteralPath|Path|L|P|e|@)$/i.test(args[i])) {
        target = args[i];
        break;
      }
    }
    if (target === undefined) {
      cur = os.homedir();
      continue;
    }
    if (target === '-' || /[$`%*?(]/.test(target)) return { unknown: `\`${prog} ${target}\` moves to a directory the guard cannot resolve` };
    cur = path.resolve(cur, target.startsWith('~') ? path.join(os.homedir(), target.slice(1)) : msysToNative(target));
  }
  return { cwd: cur, moved: moves.length > 0 };
}

// ---- Running git / gh ----------------------------------------------------------------------------

// Synchronous, quiet, bounded, and run where the SESSION is (the payload's cwd), never where the
// hook script happens to live. Throws on failure; callers turn that into "cannot verify".
function run(cmd, args, { cwd, timeout = 20000 } = {}) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    timeout,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();
}

// Asynchronous variant for checks that fan out under one deadline. Never rejects.
function runAsync(cmd, args, { cwd, timeout = 20000, env } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { cwd, encoding: 'utf8', timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: env || process.env },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? (typeof err.code === 'number' ? err.code : null) : 0,
          timedOut: Boolean(err && (err.killed || err.signal === 'SIGTERM')),
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
          error: err ? String(err.message || err) : null,
        });
      },
    );
  });
}

module.exports = {
  SHELL_TOOLS,
  CURSOR_SHELL_EVENT,
  CURSOR_MCP_EVENT,
  CLOUD_AGENT_EMAIL,
  isCloud,
  cloudAsk,
  decodeHookInput,
  readHookPayload,
  isSubagent,
  subagentId,
  handBack,
  dialectsFor,
  msysToNative,
  createEmitter,
  readStdin,
  stripHeredocs,
  scanQuotes,
  stripHereStringsPS,
  scanQuotesPS,
  findInvocation,
  findAllInvocations,
  findAllInDialects,
  tokenize,
  effectiveCwd,
  run,
  runAsync,
};
