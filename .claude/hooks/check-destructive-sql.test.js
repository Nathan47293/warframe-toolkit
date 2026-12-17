#!/usr/bin/env node
// Assert-based tests for check-destructive-sql.js, driven through the real entrypoint. Vendored by
// Marshal's sync.js; run directly (CI runs it through run-tests.js):
//   node .claude/hooks/check-destructive-sql.test.js
//
// Every case spawns the hook with one runtime's REAL stdin envelope and asserts the decision AND
// its reason. The reason is load-bearing: a destructive statement, an empty query and an
// unreadable payload all produce the same decision, so the decision alone cannot tell a deliberate
// block from the fail-safe one.
//
// The runtimes disagree in ways this guard absorbs, so each gets its own cases:
//   - Claude Code names the tool `mcp__supabase__execute_sql`; Grok names it `supabase__execute_sql`
//     (no `mcp__`: the suite once used Claude's name for Grok, which is how the matcher gap that
//     left Grok unguarded went unnoticed). Both honour `ask` and read silence as allow.
//   - Cursor fires beforeMCPExecution for EVERY MCP call with the bare tool name, sends tool_input
//     as a JSON string, and ignores an `ask` on MCP calls. So the guard routes by name itself and
//     every `ask` reaches Cursor as a `deny` carrying a one-time confirmation code.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const HOOK = path.join(__dirname, 'check-destructive-sql.js');
const tools = require('./lib/supabase-tools.js');
const confirmations = require('./lib/confirmations.js');

// Cursor's confirmation codes go to a throwaway store (the hooks spawned below inherit it), never
// the developer's own.
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-guard-confirm-'));
process.env.AGENT_TOOLING_CONFIRMATIONS_DIR = STORE;
process.on('exit', () => fs.rmSync(STORE, { recursive: true, force: true }));
const CONV = 'conv-sql-test';

const envelope = {
  claude: (tool, input, server = 'supabase') => JSON.stringify({ tool_name: `mcp__${server}__${tool}`, tool_input: input }),
  // What Grok 1.0.46 really sends (captured live, 2026-10-07): an MCP call runs through its
  // `use_tool` dispatcher, whose input wraps the tool's arguments, in camelCase and snake_case keys.
  grok: (tool, input, server = 'supabase', inner = `${server}__${tool}`) => {
    const dispatched = { tool_name: inner, tool_input: input };
    return JSON.stringify({ hookEventName: 'pre_tool_use', hook_event_name: 'PreToolUse', toolName: `${server}__${tool}`, toolInput: dispatched, tool_name: `${server}__${tool}`, tool_input: dispatched });
  },
  // The arguments directly under toolInput, as Grok's docs show for built-in tools.
  grokBare: (tool, input, server = 'supabase') =>
    JSON.stringify({ hookEventName: 'pre_tool_use', hook_event_name: 'PreToolUse', toolName: `${server}__${tool}`, toolInput: input }),
  // Cursor puts the conversation on every hook; a confirmation code is bound to it.
  cursor: (tool, input, server = 'supabase', extra = {}) =>
    JSON.stringify({ hook_event_name: 'beforeMCPExecution', tool_name: tool, mcp_server_name: server, tool_input: JSON.stringify(input), conversation_id: CONV, ...extra }),
};

// Returns { decision, reason }; `decision` is null for allow.
const decideRaw = (stdin, source, hook = HOOK) => {
  const r = spawnSync(process.execPath, [hook], { input: stdin, encoding: 'utf8', timeout: 30000 });
  if (r.error) throw r.error; // a spawn that never ran must not read as silence, i.e. as allow
  if (r.status !== 0) return { decision: 'hook-crashed', reason: (r.stderr || '').trim().slice(0, 200) };
  const out = (r.stdout || '').trim();
  if (source === 'cursor') {
    assert.ok(out, 'cursor: the hook must answer explicitly, never with silence');
    const parsed = JSON.parse(out);
    assert.deepStrictEqual(
      Object.keys(parsed).sort(),
      parsed.permission === 'allow' ? ['permission'] : ['agent_message', 'permission', 'user_message'],
      `cursor envelope: unexpected keys ${JSON.stringify(Object.keys(parsed))}`,
    );
    return { decision: parsed.permission === 'allow' ? null : parsed.permission, reason: parsed.user_message || '' };
  }
  if (!out) return { decision: null, reason: '' };
  const o = JSON.parse(out).hookSpecificOutput;
  // Claude Code's schema requires hookEventName: 'PreToolUse'. An answer that fails it is a
  // non-blocking error there: the call proceeds unasked. Grok reads the same envelope.
  assert.strictEqual(o.hookEventName, 'PreToolUse', `${source}: hookEventName must be PreToolUse`);
  return { decision: o.permissionDecision, reason: o.permissionDecisionReason || '' };
};

const sql = (query) => ({ project_id: 'x', query });
// Where Claude Code and Grok ask, Cursor's deny carries the code the developer confirms.
const CURSOR_CODE = 'with only: confirm ';
// A trigger statement without `EXECUTE`, so the trigger rule itself decides. A complete
// CREATE TRIGGER always carries `EXECUTE FUNCTION`, which the procedural check reaches first.
const TRIGGER = 'CREATE OR REPLACE TRIGGER audit_trg AFTER UPDATE ON accounts FOR EACH ROW';
// That rule checks each statement on its own and does not count a WHERE matching every row.
const MASS_UPDATE = 'UPDATE without an effective top-level WHERE';
const INFRA = 'changes infrastructure or spending';

// [label, runtime, stdin, expected decision (null = allow), reason must mention]
const NB = (cells) => ({ project_id: 'x', name: 'n', content: { cells } });
const cases = [
  // Cursor's routing: stay out of everything except the guarded tools, Supabase's own read-only
  // tools included (routing those to the classifier would deny them: they carry no SQL).
  ['cursor: a Supabase read-only tool is allowed', 'cursor', envelope.cursor('list_tables', { project_id: 'x', schemas: ['public'] }), null, []],
  ['cursor: list_projects likewise', 'cursor', envelope.cursor('list_projects', {}), null, []],
  ["cursor: another server's tool is allowed", 'cursor', envelope.cursor('take_screenshot', {}, 'chrome-devtools'), null, []],
  // Deliberately name-based and server-agnostic: a SQL-named tool is classified whoever exposes it.
  // Scoping this to the supabase server would leave a future SQL-capable server unguarded on the
  // day it is added. This case exists so that narrowing it fails loudly.
  ['cursor: a SQL-named tool on another server is still classified, not exempted', 'cursor', envelope.cursor('execute_sql', {}, 'some-other-server'), 'deny', ['No SQL found']],
  ['cursor: a scoped UPDATE is allowed', 'cursor', envelope.cursor('execute_sql', sql('UPDATE t SET a = 1 WHERE id = 5')), null, []],
  ['cursor: an UPDATE without a WHERE is denied as a mass update', 'cursor', envelope.cursor('execute_sql', sql('UPDATE t SET a = 1')), 'deny', [MASS_UPDATE, CURSOR_CODE]],
  ['cursor: SELECT is allowed', 'cursor', envelope.cursor('execute_sql', sql('SELECT 1')), null, []],
  ['cursor: DROP TABLE is denied with a confirmation code', 'cursor', envelope.cursor('execute_sql', sql('DROP TABLE t')), 'deny', ['DROP of a database object', CURSOR_CODE]],
  ['cursor: CREATE OR REPLACE TRIGGER is denied by the trigger rule', 'cursor', envelope.cursor('execute_sql', sql(TRIGGER)), 'deny', ['trigger definition']],
  ['cursor: a complete trigger is denied (its EXECUTE FUNCTION trips the procedural check)', 'cursor', envelope.cursor('execute_sql', sql(`${TRIGGER} EXECUTE FUNCTION audit()`)), 'deny', ['DO / EXECUTE']],
  ['cursor: apply_migration with DROP COLUMN is denied', 'cursor', envelope.cursor('apply_migration', { project_id: 'x', name: 'm', query: 'ALTER TABLE t DROP COLUMN c' }), 'deny', ['DROP']],
  ['cursor: a SQL tool call with no query is denied', 'cursor', envelope.cursor('execute_sql', { project_id: 'x' }), 'deny', ['No SQL found']],
  [
    'cursor: an unparseable tool_input is denied',
    'cursor',
    JSON.stringify({ hook_event_name: 'beforeMCPExecution', tool_name: 'execute_sql', mcp_server_name: 'supabase', tool_input: '{not json', conversation_id: CONV }),
    'deny',
    // No code: a call that cannot be read cannot be bound to one action, so it stays a plain deny.
    ['Could not parse', 'could not be read, so it cannot be tied to one action'],
  ],
  ['cursor: an edge-function deploy is denied (no SQL, still a production change)', 'cursor', envelope.cursor('deploy_edge_function', { name: 'f', files: [] }), 'deny', [INFRA, CURSOR_CODE]],
  ['cursor: deleting a branch is denied', 'cursor', envelope.cursor('delete_branch', { branch_id: 'b' }), 'deny', [INFRA]],
  // Claude Code and Grok keep `ask`: they pause for confirmation, which Cursor cannot.
  ['claude: DROP TABLE asks', 'claude', envelope.claude('execute_sql', sql('DROP TABLE t')), 'ask', ['DROP of a database object']],
  ['claude: CREATE OR REPLACE TRIGGER asks', 'claude', envelope.claude('execute_sql', sql(TRIGGER)), 'ask', ['trigger definition']],
  ['claude: CREATE CONSTRAINT TRIGGER asks', 'claude', envelope.claude('execute_sql', sql('CREATE CONSTRAINT TRIGGER ck AFTER INSERT ON t')), 'ask', ['trigger definition']],
  ['claude: an UPDATE without a WHERE asks as a mass update', 'claude', envelope.claude('execute_sql', sql('UPDATE t SET a = 1')), 'ask', [MASS_UPDATE]],
  ['claude: WHERE (TRUE) matches every row, so it still asks as a mass update', 'claude', envelope.claude('execute_sql', sql('UPDATE t SET a = 1 WHERE (TRUE)')), 'ask', [MASS_UPDATE]],
  ['claude: an unscoped UPDATE after a scoped one in the same batch asks', 'claude', envelope.claude('execute_sql', sql('UPDATE t SET a = 1 WHERE id = 5; UPDATE t SET b = 2')), 'ask', [MASS_UPDATE]],
  ['claude: SELECT is silent', 'claude', envelope.claude('execute_sql', sql('SELECT 1')), null, []],
  ['claude: an unparseable payload asks', 'claude', '{not json', 'ask', ['Could not parse']],
  ['claude: a payload with no tool name is classified as SQL, not waved through', 'claude', JSON.stringify({ tool_input: sql('DROP TABLE t') }), 'ask', ['DROP']],
  ['claude: a non-string query asks', 'claude', envelope.claude('execute_sql', { project_id: 'x', query: { a: 1 } }), 'ask', ['non-string SQL']],
  ['claude: a branch merge asks', 'claude', envelope.claude('merge_branch', { branch_id: 'b' }), 'ask', [INFRA]],
  ['claude: creating a project asks', 'claude', envelope.claude('create_project', { name: 'p' }), 'ask', [INFRA]],
  ['claude: a read-only tool that reaches the guard is silent', 'claude', envelope.claude('list_tables', { project_id: 'x' }), null, []],
  // The claude.ai connector's notebook and secret tools (mcp__Supabase__*, or mcp__<uuid>__* in a cloud session).
  ['claude: run_notebook asks (its SQL is not in the call)', 'claude', envelope.claude('run_notebook', { project_id: 'x', notebook_id: 'n', expected_updated_at: 't' }, 'Supabase'), 'ask', [INFRA]],
  ['claude: run_notebook under a connector uuid asks', 'claude', envelope.claude('run_notebook', { project_id: 'x', notebook_id: 'n', expected_updated_at: 't' }, '4e696422-f04e-4574-98a9-e6f4494d27f3'), 'ask', [INFRA]],
  ['claude: delete_notebook asks', 'claude', envelope.claude('delete_notebook', { project_id: 'x', notebook_id: 'n' }, 'Supabase'), 'ask', [INFRA]],
  ['claude: create_edge_function_secret asks', 'claude', envelope.claude('create_edge_function_secret', { project_id: 'x', name: 'API_KEY' }, 'Supabase'), 'ask', [INFRA]],
  ['claude: get_notebook is silent', 'claude', envelope.claude('get_notebook', { project_id: 'x', notebook_id: 'n' }, 'Supabase'), null, []],
  ['claude: a notebook of reads, logs and notes is silent', 'claude', envelope.claude('create_notebook', NB([{ type: 'markdown', text: 'DROP TABLE is only words here' }, { type: 'database', sql: 'SELECT count(*) FROM t', row_limit: 10 }, { type: 'log', sql: 'select * from logs', time_range: { type: 'relative', unit: 'hour', amount: 1 } }]), 'Supabase'), null, []],
  ['claude: a notebook with a destructive database cell asks, naming the cell', 'claude', envelope.claude('create_notebook', NB([{ type: 'database', sql: 'SELECT 1', row_limit: 1 }, { type: 'database', sql: 'DELETE FROM t', row_limit: 1 }]), 'Supabase'), 'ask', ['Notebook database cell 2', 'DELETE']],
  ['claude: a notebook with no readable cells asks', 'claude', envelope.claude('create_notebook', { project_id: 'x', name: 'n', content: 'cells' }, 'Supabase'), 'ask', ['no readable cells']],
  ['claude: a notebook database cell with no SQL asks', 'claude', envelope.claude('create_notebook', NB([{ type: 'database', row_limit: 1 }]), 'Supabase'), 'ask', ['no readable SQL']],
  ['cursor: run_notebook is denied with a code', 'cursor', envelope.cursor('run_notebook', { project_id: 'x', notebook_id: 'n' }, 'Supabase'), 'deny', [INFRA, CURSOR_CODE]],
  ['cursor: a destructive notebook is denied', 'cursor', envelope.cursor('create_notebook', NB([{ type: 'database', sql: 'DROP TABLE t', row_limit: 1 }]), 'Supabase'), 'deny', ['DROP']],
  ['grok: create_edge_function_secret asks', 'grok', envelope.grok('create_edge_function_secret', { project_id: 'x', name: 'K' }), 'ask', [INFRA]],
  // Found by an adversarial review: comment markers INSIDE a string literal must not hide what follows.
  ['claude: a -- inside a string does not hide a later DROP', 'claude', envelope.claude('execute_sql', sql("INSERT INTO k VALUES ('Art 4(1)--(8)', 'x'); DROP TABLE k;")), 'ask', ['DROP']],
  ['claude: a /* inside a string does not hide a later DROP', 'claude', envelope.claude('execute_sql', sql("INSERT INTO k VALUES ('a/*b'); DROP TABLE k;")), 'ask', ['DROP']],
  // PostgreSQL nests block comments. Ending one at the first `*/` read the quote after it as the start
  // of a string, which hid a DROP that Postgres runs.
  ['claude: a nested block comment cannot open a fake string that hides a DROP', 'claude', envelope.claude('execute_sql', sql("/* /* */ ' */ DROP TABLE t; -- '")), 'ask', ['DROP']],
  ['claude: a DROP after a nested block comment asks', 'claude', envelope.claude('execute_sql', sql('/* a /* b */ c */ DROP TABLE t')), 'ask', ['DROP']],
  ['claude: a nested block comment before a SELECT is silent', 'claude', envelope.claude('execute_sql', sql('/* a /* b */ DROP TABLE t */ SELECT 1')), null, []],
  ['claude: a DROP inside an unterminated nested comment is comment text (Postgres rejects the whole text)', 'claude', envelope.claude('execute_sql', sql('SELECT 1; /* a /* b */ DROP TABLE t')), null, []],
  ['claude: an escaped quote and a -- inside a string stay data', 'claude', envelope.claude('execute_sql', sql("INSERT INTO k VALUES ('it''s -- fine')")), null, []],
  ['claude: a tagged dollar-quoted body stays data', 'claude', envelope.claude('execute_sql', sql('SELECT $tag$ DROP TABLE x $tag$')), null, []],
  // `x$a$` is an identifier (Postgres allows `$` inside names), not a dollar quote; reading it as one
  // swallowed the DROP between it and a later `$a$`.
  ['claude: a $ inside an identifier cannot open a dollar quote that hides a DROP', 'claude', envelope.claude('execute_sql', sql('SELECT 1 AS x$a$; DROP TABLE t; SELECT 2 AS y$a$')), 'ask', ['DROP']],
  ['claude: a positional parameter is not a dollar quote either', 'claude', envelope.claude('execute_sql', sql('UPDATE t SET a = $1 WHERE id = $2')), null, []],
  ['claude: DROP PROCEDURE asks', 'claude', envelope.claude('execute_sql', sql('DROP PROCEDURE p')), 'ask', ['DROP']],
  ['claude: DROP OWNED asks', 'claude', envelope.claude('execute_sql', sql('DROP OWNED BY someone')), 'ask', ['DROP']],
  ['claude: ALTER ROLE asks', 'claude', envelope.claude('execute_sql', sql('ALTER ROLE app SUPERUSER')), 'ask', ['role or user change']],
  ['claude: FORCE ROW LEVEL SECURITY asks', 'claude', envelope.claude('execute_sql', sql('ALTER TABLE t FORCE ROW LEVEL SECURITY')), 'ask', ['row-level-security']],
  ['claude: COPY … PROGRAM asks', 'claude', envelope.claude('execute_sql', sql("COPY t FROM PROGRAM 'curl example.invalid'")), 'ask', ['PROGRAM']],
  // Grok's REAL names.
  ['grok: DROP TABLE asks', 'grok', envelope.grok('execute_sql', sql('DROP TABLE t')), 'ask', ['DROP of a database object']],
  ['grok: SELECT is silent', 'grok', envelope.grok('execute_sql', sql('SELECT 1')), null, []],
  ['grok: apply_migration with TRUNCATE asks', 'grok', envelope.grok('apply_migration', { project_id: 'x', name: 'm', query: 'TRUNCATE t' }), 'ask', ['TRUNCATE']],
  ['grok: an edge-function deploy asks', 'grok', envelope.grok('deploy_edge_function', { name: 'f' }), 'ask', [INFRA]],
  // Live QA, 2026-10-07: reading the dispatcher's input as the arguments found no SQL, so every
  // call asked "No SQL found", SELECT included, and no statement was ever judged.
  ['grok: a scoped UPDATE through the dispatcher is judged, and allowed', 'grok', envelope.grok('execute_sql', sql('UPDATE t SET a = 1 WHERE id = 5')), null, []],
  ['grok: a dispatcher naming another tool than the call is not read', 'grok', envelope.grok('execute_sql', sql('SELECT 1'), 'supabase', 'other__tool'), 'ask', ['Could not parse']],
  ['grok: dispatcher arguments as a JSON string are read too', 'grok', JSON.stringify({ hookEventName: 'pre_tool_use', toolName: 'supabase__execute_sql', toolInput: { tool_name: 'supabase__execute_sql', tool_input: JSON.stringify(sql('DROP TABLE t')) } }), 'ask', ['DROP of a database object']],
  ['grok: arguments directly under toolInput still work', 'grok', envelope.grokBare('execute_sql', sql('DROP TABLE t')), 'ask', ['DROP of a database object']],
  ['grok: ...and a SELECT there is silent', 'grok', envelope.grokBare('execute_sql', sql('SELECT 1')), null, []],
  ['claude: a tool whose own arguments are named tool_name and tool_input is not unwrapped', 'claude', envelope.claude('execute_sql', { tool_name: 'mcp__supabase__execute_sql', tool_input: sql('SELECT 1') }), 'ask', ['No SQL found']],
];

let pass = 0;
let total = 0;
for (const [label, source, stdin, want, mustSay] of cases) {
  const got = decideRaw(stdin, source);
  total++;
  assert.strictEqual(got.decision, want, `${label}: expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
  for (const s of mustSay) assert.ok(got.reason.includes(s), `${label}: reason should mention ${JSON.stringify(s)}, got ${JSON.stringify(got.reason)}`);
  pass++;
}

// The whole Cursor path for a destructive statement: a code, the developer's `confirm`, one allowed
// retry, then a new code. The code is bound to the exact statement: another one is not covered.
{
  const check = (cond, msg) => {
    total++;
    assert.ok(cond, msg);
    pass++;
  };
  const codeOf = (r) => (/confirm ([A-Z2-9]{6})/.exec(r.reason) || [])[1];
  const drop = envelope.cursor('execute_sql', sql('DROP TABLE confirm_path'));
  const first = decideRaw(drop, 'cursor');
  const code = codeOf(first);
  check(first.decision === 'deny' && code, `cursor: a DROP is denied with a code (got ${JSON.stringify(first)})`);
  const other = decideRaw(envelope.cursor('execute_sql', sql('DROP TABLE something_else')), 'cursor');
  check(other.decision === 'deny' && codeOf(other) && codeOf(other) !== code, 'cursor: another statement gets its own code');
  check(!confirmations.confirm(code, { conversationId: 'another-chat' }).ok, 'cursor: a confirm typed in another chat confirms nothing');
  check(confirmations.confirm(code, { conversationId: CONV }).ok, 'cursor: the developer confirms the code in this chat');
  check(decideRaw(envelope.cursor('execute_sql', sql('DROP TABLE something_else')), 'cursor').decision === 'deny', 'cursor: confirming one statement does not cover another');
  // The same call, its arguments in another order: still the same action.
  const reordered = JSON.stringify({ hook_event_name: 'beforeMCPExecution', tool_name: 'execute_sql', mcp_server_name: 'supabase', tool_input: JSON.stringify({ query: 'DROP TABLE confirm_path', project_id: 'x' }), conversation_id: CONV });
  check(decideRaw(reordered, 'cursor').decision === null, 'cursor: the confirmed statement runs once (argument order does not matter)');
  const again = decideRaw(drop, 'cursor');
  check(again.decision === 'deny' && codeOf(again) && codeOf(again) !== code, `cursor: running it again needs a new code (got ${JSON.stringify(again)})`);
  check(decideRaw(envelope.claude('execute_sql', sql('DROP TABLE confirm_path')), 'claude').decision === 'ask', 'claude: the same statement still asks');
  // No code where nobody can answer it in this chat: a subagent's call, or one with no conversation.
  const sub = decideRaw(envelope.cursor('execute_sql', sql('DROP TABLE t'), 'supabase', { parent_tool_call_id: 'tool-1' }), 'cursor');
  check(sub.decision === 'deny' && sub.reason.includes('subagent') && !codeOf(sub), `cursor: a subagent's DROP is a plain deny, no code (got ${JSON.stringify(sub)})`);
  const lost = decideRaw(envelope.cursor('execute_sql', sql('DROP TABLE t'), 'supabase', { conversation_id: '' }), 'cursor');
  check(lost.decision === 'deny' && lost.reason.includes('no conversation id') && !codeOf(lost), `cursor: no conversation, no code (got ${JSON.stringify(lost)})`);
  // Cursor on Windows pipes the input through Windows PowerShell 5.1: a byte-order mark first, and
  // non-ASCII text read in the ANSI code page (live QA, 2026-10-07).
  const BOM8 = Buffer.from([0xef, 0xbb, 0xbf]);
  const marked = decideRaw(Buffer.concat([BOM8, Buffer.from(envelope.cursor('execute_sql', sql('DROP TABLE marked_t')))]), 'cursor');
  check(marked.decision === 'deny' && codeOf(marked), `cursor on Windows: behind a byte-order mark a DROP is still denied with a code (got ${JSON.stringify(marked)})`);
  const ansiMisread = (s) => Buffer.from(new TextDecoder('windows-1252').decode(Buffer.from(s, 'utf8')), 'utf8');
  const pena = decideRaw(Buffer.concat([BOM8, ansiMisread(envelope.cursor('execute_sql', sql("DELETE FROM clients WHERE name = 'Peña'")))]), 'cursor');
  const penaCode = codeOf(pena);
  const penaOk = penaCode ? confirmations.confirm(penaCode, { conversationId: CONV }) : null;
  check(
    penaOk && penaOk.ok && String(penaOk.record.action).includes("'Peña'"),
    `cursor on Windows: text read in the ANSI code page is restored, so the developer confirms what the agent sent (got ${JSON.stringify(penaOk && penaOk.record && penaOk.record.action)})`,
  );
}

// The registration matcher both Claude Code and Grok use must reach every guarded tool under BOTH
// namings, and nothing read-only. (The registration test checks the generated files; this pins the
// matcher's own definition against the real names.)
const matcher = new RegExp(tools.GUARDED_MATCHER);
for (const name of [...tools.SQL, ...tools.NOTEBOOK, ...tools.RISKY]) {
  // The .mcp.json server, Grok's naming, any other server, and the claude.ai Supabase connector in the
  // terminal and in a cloud session (named by the connector's uuid there, as seen on 2026-11-10).
  for (const full of [`mcp__supabase__${name}`, `supabase__${name}`, `mcp__other__${name}`, `mcp__claude_ai_Supabase__${name}`, `mcp__Supabase__${name}`, `mcp__4e696422-f04e-4574-98a9-e6f4494d27f3__${name}`]) {
    total++;
    assert.ok(matcher.test(full), `matcher must reach ${full}`);
    pass++;
  }
}
for (const name of tools.READ_ONLY) {
  for (const full of [`mcp__supabase__${name}`, `supabase__${name}`]) {
    total++;
    assert.ok(!matcher.test(full), `matcher must NOT reach read-only ${full}`);
    pass++;
  }
}
total++;
assert.ok(!matcher.test('mcp__supabase__execute_sql_preview'), 'matcher is anchored at the end');
pass++;

// The shared core missing: writes still ask (Cursor: deny), Cursor's other calls still get an answer.
const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'sql-guard-lone-'));
try {
  const copy = path.join(lone, 'check-destructive-sql.js');
  fs.copyFileSync(HOOK, copy);
  for (const [label, source, stdin, want] of [
    ['no core: claude execute_sql asks', 'claude', envelope.claude('execute_sql', sql('SELECT 1')), 'ask'],
    ['no core: cursor execute_sql denies', 'cursor', envelope.cursor('execute_sql', sql('SELECT 1')), 'deny'],
    ['no core: cursor read-only tool is allowed explicitly', 'cursor', envelope.cursor('list_tables', {}), null],
  ]) {
    const got = decideRaw(stdin, source, copy);
    total++;
    assert.strictEqual(got.decision, want, `${label}: got ${JSON.stringify(got)}`);
    pass++;
  }
} finally {
  fs.rmSync(lone, { recursive: true, force: true });
}

console.log(`check-destructive-sql: ${pass}/${total} cases passed`);
