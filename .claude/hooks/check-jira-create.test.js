#!/usr/bin/env node
// Tests for check-jira-create.js: the epic, assignee and title rules, then the real entrypoint under
// each tool's envelope in a throwaway repo. Vendored by Marshal's sync.js; run directly or
// through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const guard = require('./check-jira-create.js');
const repoConfig = require('./lib/repo-config.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const EPICS = [{ key: 'EX-1', name: 'Platform' }, { key: 'EX-2', name: 'Payments' }, { key: 'EX-3', name: 'Onboarding' }];
const cfgWith = (jira) => repoConfig.withDefaults({ schemaVersion: 1, branches: { production: 'main' }, jira });
const SPRINT = 'customfield_10020';
const OK = { ok: true, config: cfgWith({ projectKey: 'EX', epics: EPICS, sprintField: SPRINT }) };
const DEV = 'Alex Example';
// Jira Cloud accountIds: the developer's (known to the hook through agent.identity) and a teammate's.
const DEV_ACC = '557058:11111111-2222-3333-4444-555555555555';
const OTHER_ACC = '557058:99999999-8888-7777-6666-555555555555';
const base = { cloudId: 'x', projectKey: 'EX', issueTypeName: 'Task', summary: 'UI mock for Thursday dev meeting', parent: 'EX-1', assignee_account_id: DEV_ACC, additional_fields: { [SPRINT]: 42 } };
const judge = (over, ctx = {}) => guard.judgeCreate({ ...base, ...over }, { loaded: OK, devName: DEV, devIds: [DEV_ACC], ...ctx });

// ---- Epics, assignees and titles ------------------------------------------------------------------
for (const [label, over, ctx, want, mustSay] of [
  ['a task under a listed epic, assigned, with a plain title', {}, {}, 'allow', ''],
  ['a story under another listed epic', { issueTypeName: 'Story', parent: 'ex-3' }, {}, 'allow', ''],
  ['the parent in additional_fields', { parent: undefined, additional_fields: { parent: { key: 'EX-2' }, [SPRINT]: 42 } }, {}, 'allow', ''],
  ['a task with no epic is refused, naming the epics', { parent: undefined }, {}, 'deny', 'EX-1 (Platform), EX-2 (Payments), EX-3 (Onboarding)'],
  ['a task under an issue that is not an epic is refused', { parent: 'EX-12' }, {}, 'deny', 'EX-12 is not one of'],
  ['a bug is a task: it needs its epic too', { issueTypeName: 'Bug', parent: undefined }, {}, 'deny', 'no epic'],
  ['a subtask sits under its task, not an epic', { issueTypeName: 'Subtask', parent: 'EX-12' }, {}, 'allow', ''],
  ['...spelled Sub-task too', { issueTypeName: 'Sub-task', parent: 'EX-12' }, {}, 'allow', ''],
  // An epic asks: agents rarely create one (2026-10-20 review), and it needs no parent or sprint.
  ['an epic asks', { issueTypeName: 'Epic', parent: undefined }, {}, 'ask', 'creates an epic'],
  // The hook reads no project metadata: localized subtask names pass, an unknown type asks.
  ['a subtask spelled Subtarea', { issueTypeName: 'Subtarea', parent: 'EX-12', additional_fields: {} }, {}, 'allow', ''],
  ['a Spanish task needs its epic', { issueTypeName: 'Tarea', parent: undefined }, {}, 'deny', 'no epic'],
  ['an unknown type asks, never denies, even with no epic or sprint', { issueTypeName: 'Sottotask', parent: undefined, additional_fields: {} }, {}, 'ask', 'not one the guard knows'],
  ['...and asks when all is in order', { issueTypeName: 'Sottotask' }, {}, 'ask', 'Sottotask'],
  ['...but still denies a missing assignee', { issueTypeName: 'Sottotask', assignee_account_id: undefined }, {}, 'deny', 'no assignee'],
  // A parent given by its numeric id cannot be matched to an epic's key: it asks.
  ['a numeric parent id asks', { parent: undefined, additional_fields: { parent: { id: 10023 }, [SPRINT]: 42 } }, {}, 'ask', 'by id (10023)'],
  ['...as text too', { parent: undefined, additional_fields: { parent: { id: '10023' }, [SPRINT]: 42 } }, {}, 'ask', 'by id (10023)'],
  ['no assignee is refused', { assignee_account_id: undefined }, {}, 'deny', 'no assignee'],
  ['...an empty one too', { assignee_account_id: ' ' }, {}, 'deny', 'no assignee'],
  ['...even for a subtask', { issueTypeName: 'Subtask', assignee_account_id: undefined }, {}, 'deny', 'no assignee'],
  ['the assignee in additional_fields', { assignee_account_id: undefined, additional_fields: { assignee: { accountId: 'acc-2' }, [SPRINT]: 42 } }, {}, 'allow', ''],
  ["the developer's name in brackets at the end is refused", { summary: 'UI mock for Thursday dev meeting (Alex)' }, {}, 'deny', '"Alex"'],
  ["the developer's full name anywhere is refused", { summary: 'Alex Example: UI mock' }, {}, 'deny', 'Alex Example'],
  ["the first name after the start is refused", { summary: 'UI mock for Alex' }, {}, 'deny', '"Alex"'],
  // A first name alone denies only as a separate mention, in brackets or at the end; elsewhere it may
  // be an ordinary word, so it asks (2026-10-20 review).
  ['...and at the start with a possessive asks', { summary: "Alex's UI mock" }, {}, 'ask', '"Alex"'],
  ['...after a comma at the end', { summary: 'Fix the login, Alex' }, {}, 'deny', '"Alex"'],
  ['...bracketed after "for"', { summary: 'Fix the login (for Alex) today' }, {}, 'deny', '"Alex"'],
  ['...bracketed alone mid-title', { summary: 'Fix the login (Alex) today' }, {}, 'deny', '"Alex"'],
  // Brackets deny only when they hold the name alone or the full name: a first name that opens a
  // bracketed phrase may be an ordinary word (2026-10-21 review).
  ['a common word opening a bracketed phrase asks', { summary: 'Check the export (Will it scale?)' }, { devName: 'Will Example' }, 'ask', 'ordinary word'],
  ['...and a first name beside others in brackets asks', { summary: 'Fix the login (Alex and Maria)' }, {}, 'ask', '"Alex"'],
  ['...but the first name alone in brackets denies', { summary: 'Check the export (Will)' }, { devName: 'Will Example' }, 'deny', '"Will"'],
  ['...and so does the full name', { summary: 'Check the export (Will Example)' }, { devName: 'Will Example' }, 'deny', '"Will Example"'],
  ['a first name that is a common word, mid-title, asks', { summary: 'Ask Will about the export' }, { devName: 'Will Example' }, 'ask', 'ordinary word'],
  ['...at the end with no separator, asks', { summary: 'Pay the Bill' }, { devName: 'Bill Example' }, 'ask', 'ordinary word'],
  ['...as a trailing mention, denies', { summary: 'Export the PDF for Will' }, { devName: 'Will Example' }, 'deny', '"Will"'],
  ['a login-style git name still names its letters', { summary: 'UI mock - Alex' }, { devName: 'Alex123' }, 'deny', '"Alex"'],
  // Only the assignee's name, as the hook can know it, is refused; another bracketed name asks.
  ["a name in brackets at the end that is not known to be the assignee's asks", { summary: 'Fix the export (Maria Lopez)' }, {}, 'ask', 'Maria Lopez'],
  ['...in square brackets too', { summary: 'Fix the export [Maria]' }, {}, 'ask', 'Maria'],
  ['a client in brackets asks, never denies', { summary: 'Reports PDF export (Acme)' }, {}, 'ask', 'may name a person'],
  ["the assignee's own name, given in the call, is refused", { assignee_account_id: undefined, summary: 'Fix the export (Maria Lopez)', additional_fields: { assignee: { accountId: OTHER_ACC, displayName: 'Maria Lopez' }, [SPRINT]: 42 } }, {}, 'deny', 'Maria Lopez'],
  ["the developer's name, assigned to someone else, is fine", { summary: 'UI mock for Alex', assignee_account_id: OTHER_ACC }, {}, 'allow', ''],
  ["the developer's name, with an assignee the hook cannot place, asks", { summary: 'UI mock for Alex', assignee_account_id: OTHER_ACC }, { devIds: [] }, 'ask', 'cannot tell whether'],
  ["the developer known by git user.email is the developer", { summary: 'UI mock for Alex', assignee_account_id: undefined, additional_fields: { assignee: { emailAddress: 'alex@example.invalid' }, [SPRINT]: 42 } }, { devIds: ['alex@example.invalid'] }, 'deny', '"Alex"'],
  // Precision: ordinary words are no names.
  ['a common word in brackets is no name', { summary: 'Reports PDF export (Backend)' }, {}, 'allow', ''],
  ['an acronym in brackets is no name', { summary: 'Reports PDF export (API)' }, {}, 'allow', ''],
  ['a version in brackets is no name', { summary: 'Reports PDF export (v2)' }, {}, 'allow', ''],
  ["an epic's name in brackets is no name", { summary: 'Invite flow (Onboarding)' }, {}, 'allow', ''],
  ['a follow-up in brackets is no name', { summary: 'Reports PDF export (Follow-up)' }, {}, 'allow', ''],
  ['a weekday in brackets is no name', { summary: 'UI mock for the dev meeting (Thursday)' }, {}, 'allow', ''],
  ["a word that is the developer's first name, lowercase, is no name", { summary: 'Grant access to the reports' }, { devName: 'Grant Example' }, 'allow', ''],
  ['...nor in title case at the very start', { summary: 'Grant access to the reports' }, { devName: 'Grant Example' }, 'allow', ''],
  ['...nor inside another word', { summary: 'Granted access for the reports' }, { devName: 'Grant Example' }, 'allow', ''],
  ['a bracket in the middle is not the end', { summary: 'Fix (Maria) export flow' }, {}, 'allow', ''],
  // Every task or story joins the active sprint: the guard sees that a sprint is set.
  ['a task in no sprint is refused, naming the field', { additional_fields: {} }, {}, 'deny', 'in no sprint'],
  ['...an empty sprint too', { additional_fields: { [SPRINT]: '' } }, {}, 'deny', SPRINT],
  ['...or an empty list', { additional_fields: { [SPRINT]: [] } }, {}, 'deny', 'openSprints()'],
  ['the sprint as an object', { additional_fields: { [SPRINT]: { id: 42 } } }, {}, 'allow', ''],
  // P4: the claude.ai connector (and the desktop app's uuid-named one) sends issueType, assignee and assignToSprint.
  ['connector shape: a complete task allows', { issueTypeName: undefined, issueType: 'Task', assignee_account_id: undefined, assignee: DEV_ACC, additional_fields: undefined, assignToSprint: 'active' }, {}, 'allow', ''],
  ['connector shape: no epic is refused', { issueTypeName: undefined, issueType: 'Task', assignee_account_id: undefined, assignee: DEV_ACC, parent: undefined, assignToSprint: '42' }, {}, 'deny', 'no epic'],
  ['connector shape: no sprint is refused', { issueTypeName: undefined, issueType: 'Story', assignee_account_id: undefined, assignee: DEV_ACC, additional_fields: {} }, {}, 'deny', 'in no sprint'],
  ['connector shape: no assignee is refused', { issueTypeName: undefined, issueType: 'Task', assignee_account_id: undefined, assignToSprint: '42' }, {}, 'deny', 'no assignee'],
  ['connector shape: a subtask under its task allows', { issueTypeName: undefined, issueType: 'Sub-task', assignee_account_id: undefined, assignee: DEV_ACC, parent: 'EX-12', additional_fields: {} }, {}, 'allow', ''],
  ['the sprint at the top level of the call', { additional_fields: undefined, [SPRINT]: '42' }, {}, 'allow', ''],
  ['a subtask needs no sprint (it follows its task)', { issueTypeName: 'Subtask', parent: 'EX-12', additional_fields: {} }, {}, 'allow', ''],
  ['an epic needs no sprint: it asks only as an epic', { issueTypeName: 'Epic', parent: undefined, additional_fields: {} }, {}, 'ask', 'rarely'],
  ['no sprint field in repo.json asks', {}, { loaded: { ok: true, config: cfgWith({ projectKey: 'EX', epics: EPICS }) } }, 'ask', 'jira.sprintField'],
  // What it cannot check asks.
  ['no issue type asks', { issueTypeName: '' }, {}, 'ask', 'issue type'],
  ['no title asks', { summary: '' }, {}, 'ask', 'no title'],
  ['Jira set but no epics listed asks', { parent: undefined }, { loaded: { ok: true, config: cfgWith({ projectKey: 'EX', sprintField: SPRINT }) } }, 'ask', 'no jira.epics'],
  ['a broken repo.json asks', {}, { loaded: { ok: false, missing: false, error: 'not valid JSON', config: repoConfig.defaults() } }, 'ask', 'cannot be read'],
  // Creates run without a prompt, so a repo with no Jira setup asks instead of skipping the epic rule.
  ['no Jira in repo.json, Atlassian configured: asks, since the epic and sprint cannot be checked', { parent: undefined }, { loaded: { ok: true, config: { ...cfgWith(null), mcp: { servers: ['atlassian'] } } } }, 'ask', 'sets up no Jira project'],
  ['no repo.json at all: asks the same', { parent: undefined }, { loaded: { ok: false, missing: true } }, 'ask', 'sets up no Jira project'],
  ['no Jira and no Atlassian server in repo.json: creates are not pre-approved there, so no extra ask', { parent: undefined }, { loaded: { ok: true, config: cfgWith(null) } }, 'allow', ''],
  ['no Jira and no Atlassian server, in a cloud session (creates run unasked there): asks', { parent: undefined }, { loaded: { ok: true, config: cfgWith(null) }, unasked: true }, 'ask', 'sets up no Jira project'],
  ['a good create with the Atlassian server listed and Jira set up: runs', {}, { loaded: { ok: true, config: { ...OK.config, mcp: { servers: ['atlassian'] } } } }, 'allow', ''],
  ['a good create in a cloud session with Jira set up: runs', {}, { loaded: OK, unasked: true }, 'allow', ''],
  ['...but still an assignee', { parent: undefined, assignee_account_id: undefined }, { loaded: { ok: true, config: cfgWith(null) } }, 'deny', 'no assignee'],
  ['every problem is named at once', { parent: undefined, assignee_account_id: undefined, summary: 'UI mock (Alex)' }, {}, 'deny', 'someone else; and its title names "Alex", the assignee, but'],
  ['...the epic last', { parent: undefined, assignee_account_id: undefined, summary: 'UI mock (Alex)' }, {}, 'deny', '(Name)"); and it has no epic'],
]) {
  const v = judge(over, ctx);
  check(v.decision === want && v.reason.includes(mustSay), `${label}: expected ${want} mentioning ${JSON.stringify(mustSay)}, got ${JSON.stringify(v)}`);
}
check(repoConfig.validate({ schemaVersion: 1, branches: { production: 'main' }, jira: { projectKey: 'EX', epics: EPICS } }).length === 0, 'repo-config: a list of epics validates');
for (const bad of ['EX-1', [{ key: 'ex-1', name: 'Platform' }], [{ key: 'EX-1' }], [{ name: 'Platform' }], ['EX-1']]) {
  check(repoConfig.validate({ schemaVersion: 1, branches: { production: 'main' }, jira: { projectKey: 'EX', epics: bad } }).some((p) => p.includes('jira.epics')), `repo-config: jira.epics ${JSON.stringify(bad)} is refused`);
}

// ---- The real entrypoint, under each tool's envelope ------------------------------------------------
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jira-create-'));
// A throwaway confirmation store (the hooks spawned below inherit it), never the developer's own.
process.env.AGENT_TOOLING_CONFIRMATIONS_DIR = path.join(tmp, 'confirmations');
try {
  spawnSync('git', ['init', '-q', tmp]);
  spawnSync('git', ['-C', tmp, 'config', 'user.name', DEV]);
  spawnSync('git', ['-C', tmp, 'config', '--add', 'agent.identity', 'Alex-Login']);
  spawnSync('git', ['-C', tmp, 'config', '--add', 'agent.identity', DEV_ACC]);
  fs.mkdirSync(path.join(tmp, '.agent-tooling'));
  fs.writeFileSync(path.join(tmp, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, branches: { production: 'main' }, jira: { projectKey: 'EX', epics: EPICS, sprintField: SPRINT } }));
  const run = (payload) => {
    const r = spawnSync(process.execPath, [path.join(__dirname, 'check-jira-create.js')], { input: JSON.stringify(payload), encoding: 'utf8', cwd: tmp });
    return { status: r.status, out: r.stdout ? JSON.parse(r.stdout) : null };
  };
  const bad = { ...base, parent: undefined, summary: 'UI mock (Alex)' };
  let r = run({ tool_name: 'mcp__atlassian__createJiraIssue', tool_input: bad, cwd: tmp, hook_event_name: 'PreToolUse' });
  check(r.status === 0 && r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /no epic/.test(r.out.hookSpecificOutput.permissionDecisionReason) && /"Alex"/.test(r.out.hookSpecificOutput.permissionDecisionReason), `entrypoint (Claude): a create with no epic and a named title is denied, with git's user.name (${JSON.stringify(r.out)})`);
  r = run({ tool_name: 'mcp__atlassian__createJiraIssue', tool_input: base, cwd: tmp, hook_event_name: 'PreToolUse' });
  check(r.status === 0 && r.out === null, 'entrypoint (Claude): a good create runs (silence)');
  r = run({ hookEventName: 'pre_tool_use', toolName: 'atlassian__createJiraIssue', toolInput: { tool_name: 'atlassian__createJiraIssue', tool_input: { ...base, assignee_account_id: undefined } }, cwd: tmp });
  check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /no assignee/.test(r.out.hookSpecificOutput.permissionDecisionReason), `entrypoint (Grok): its use_tool envelope is read, and a create with no assignee is denied (${JSON.stringify(r.out)})`);
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'createJiraIssue', tool_input: JSON.stringify({ ...base, parent: 'EX-99' }), conversation_id: 'c', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'deny' && /EX-99 is not one of/.test(r.out.agent_message), `entrypoint (Cursor): a create under a non-epic is denied (${JSON.stringify(r.out)})`);
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'getJiraIssue', tool_input: JSON.stringify({ issueIdOrKey: 'EX-1' }), conversation_id: 'c', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'allow', 'entrypoint (Cursor): any other MCP call is allowed explicitly');
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'createJiraIssue', tool_input: JSON.stringify(base), conversation_id: 'c', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'allow', 'entrypoint (Cursor): a good create is allowed explicitly');
  // Every connector naming: the .mcp.json server, the claude.ai connector in the terminal, the cloud's
  // own and the desktop app's uuid.
  for (const server of ['atlassian', 'claude_ai_Atlassian_MCP', 'Atlassian_MCP', '8b0cf684-cf74-4d9e-9a66-b8369ea3711a']) {
    r = run({ tool_name: `mcp__${server}__createJiraIssue`, tool_input: { ...base, assignee_account_id: undefined }, cwd: tmp, hook_event_name: 'PreToolUse' });
    check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /no assignee/.test(r.out.hookSpecificOutput.permissionDecisionReason), `naming mcp__${server}__: a create with no assignee is judged (${JSON.stringify(r.out)})`);
  }
  // Jira writes run without a prompt, so a subagent's is handed back; the main agent's edit runs.
  r = run({ tool_name: 'mcp__Atlassian_MCP__editJiraIssue', tool_input: { issueIdOrKey: 'EX-1', fields: { assignee: null } }, cwd: tmp, hook_event_name: 'PreToolUse', agent_id: 'sub-1', agent_type: 'general-purpose' });
  check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /^HAND BACK: Jira is the main agent's job/.test(r.out.hookSpecificOutput.permissionDecisionReason) && /editJiraIssue/.test(r.out.hookSpecificOutput.permissionDecisionReason) && /EX-1/.test(r.out.hookSpecificOutput.permissionDecisionReason), `a subagent's Jira edit is handed back, naming the call and its arguments (${JSON.stringify(r.out)})`);
  // The arguments are cut at 300 characters, so the issue (or a create's summary) is named apart: a long
  // description ahead of the key must not leave the main agent nothing to match the hand-back by.
  r = run({ tool_name: 'mcp__Atlassian_MCP__editJiraIssue', tool_input: { fields: { description: 'x'.repeat(400) }, issueIdOrKey: 'EX-7' }, cwd: tmp, hook_event_name: 'PreToolUse', agent_id: 'sub-1', agent_type: 'general-purpose' });
  check(r.out && /editJiraIssue on EX-7\)/.test(r.out.hookSpecificOutput.permissionDecisionReason) && !/issueIdOrKey/.test(r.out.hookSpecificOutput.permissionDecisionReason), `a hand-back whose arguments are cut before the key still names the issue (${JSON.stringify(r.out)})`);
  r = run({ tool_name: 'mcp__Atlassian_MCP__createJiraIssue', tool_input: { description: 'y'.repeat(400), summary: 'Fix the importer' }, cwd: tmp, hook_event_name: 'PreToolUse', agent_id: 'sub-1', agent_type: 'general-purpose' });
  check(r.out && /createJiraIssue titled "Fix the importer"\)/.test(r.out.hookSpecificOutput.permissionDecisionReason) && !/"summary"/.test(r.out.hookSpecificOutput.permissionDecisionReason), `a create's hand-back names its summary, which has no issue key to match by (${JSON.stringify(r.out)})`);
  for (const tool of ['createJiraIssue', 'transitionJiraIssue', 'addCommentToJiraIssue', 'addOrEditJiraIssueComment']) {
    r = run({ tool_name: `mcp__atlassian__${tool}`, tool_input: base, cwd: tmp, hook_event_name: 'PreToolUse', agent_id: 'sub-1' });
    check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /HAND BACK/.test(r.out.hookSpecificOutput.permissionDecisionReason), `a subagent's ${tool} is handed back (${JSON.stringify(r.out)})`);
  }
  r = run({ tool_name: 'mcp__Atlassian_MCP__editJiraIssue', tool_input: { issueIdOrKey: 'EX-1', fields: { summary: 'x' } }, cwd: tmp, hook_event_name: 'PreToolUse' });
  check(r.status === 0 && r.out === null, "the main agent's Jira edit runs (silence)");
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'transitionJiraIssue', tool_input: JSON.stringify({ issueIdOrKey: 'EX-1' }), conversation_id: 'c2', parent_tool_call_id: 't1', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'deny' && /^HAND BACK/.test(r.out.agent_message), `Cursor: a subagent's Jira transition is handed back (${JSON.stringify(r.out)})`);
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'transitionJiraIssue', tool_input: JSON.stringify({ issueIdOrKey: 'EX-1' }), conversation_id: 'c', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'allow', `Cursor: the main agent's Jira transition is allowed (${JSON.stringify(r.out)})`);
  r = run({ hookEventName: 'pre_tool_use', toolName: 'atlassian__editJiraIssue', subagentType: 'general', toolInput: { tool_name: 'atlassian__editJiraIssue', tool_input: { issueIdOrKey: 'EX-1' } }, cwd: tmp });
  check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /^HAND BACK/.test(r.out.hookSpecificOutput.permissionDecisionReason), `Grok: a child's Jira edit is handed back (${JSON.stringify(r.out)})`);
  // Atlassian MCP v2's generic write runs an operation by name: a Jira one is a Jira write, handed back
  // from a subagent under every connector naming; another product's runs as before (silence).
  const generic = (server, name, inputs, extra = {}) => run({ tool_name: `mcp__${server}__executeWrite`, tool_input: { cloudId: 'x', ...(name === undefined ? {} : { name }), inputs }, cwd: tmp, hook_event_name: 'PreToolUse', ...extra });
  const SUB = { agent_id: 'sub-1', agent_type: 'general-purpose' };
  for (const server of ['atlassian', 'claude_ai_Atlassian_MCP', 'Atlassian_MCP', '8b0cf684-cf74-4d9e-9a66-b8369ea3711a']) {
    r = generic(server, 'transitionJiraIssue', { issueIdOrKey: 'EX-3', transition: { id: '31' } }, SUB);
    check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /^HAND BACK: Jira is the main agent's job/.test(r.out.hookSpecificOutput.permissionDecisionReason) && /\(executeWrite transitionJiraIssue on EX-3\)/.test(r.out.hookSpecificOutput.permissionDecisionReason), `naming mcp__${server}__: a subagent's Jira transition through executeWrite is handed back, naming the operation and the issue (${JSON.stringify(r.out)})`);
  }
  for (const [label, name, inputs] of [
    ['a Jira operation that is not one of the Jira tools (a worklog)', 'addWorklogToJiraIssue', { issueIdOrKey: 'EX-4', timeSpent: '1h' }],
    ['an operation that names no product (a sprint move)', 'moveIssuesToSprint', { sprintId: 7, issues: ['EX-4'] }],
    ['a create', 'createJiraIssue', { ...base, description: 'z'.repeat(400) }],
    ['an operation that names Confluence and a Jira issue', 'linkConfluencePageToJiraIssue', { issueIdOrKey: 'EX-4' }],
    ['a call that names no operation', undefined, { issueIdOrKey: 'EX-4' }],
  ]) {
    r = generic('Atlassian_MCP', name, inputs, SUB);
    check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /^HAND BACK/.test(r.out.hookSpecificOutput.permissionDecisionReason), `a subagent's executeWrite of ${label} is handed back as a Jira write (${JSON.stringify(r.out)})`);
  }
  check(/\(executeWrite createJiraIssue titled "UI mock for Thursday dev meeting"\)/.test(generic('atlassian', 'createJiraIssue', { ...base, description: 'z'.repeat(400) }, SUB).out.hookSpecificOutput.permissionDecisionReason), "a create's hand-back through executeWrite names its summary");
  check(/\(executeWrite \(no operation named\) on EX-4\)/.test(generic('atlassian', undefined, { issueIdOrKey: 'EX-4' }, SUB).out.hookSpecificOutput.permissionDecisionReason), 'a hand-back of an executeWrite with no operation says so');
  for (const name of ['createConfluencePage', 'updateConfluencePage', 'createCompassComponent', 'createBitbucketPullRequest', 'createTrelloCard']) {
    r = generic('Atlassian_MCP', name, { spaceId: '1', title: 'Notes' }, SUB);
    check(r.status === 0 && r.out === null, `a subagent's executeWrite ${name}, another product's write, is left alone (${JSON.stringify(r.out)})`);
  }
  r = generic('Atlassian_MCP', 'transitionJiraIssue', { issueIdOrKey: 'EX-3', transition: { id: '31' } });
  check(r.status === 0 && r.out === null, `the main agent's Jira transition through executeWrite is left to its permission prompt (silence) (${JSON.stringify(r.out)})`);
  r = generic('8b0cf684-cf74-4d9e-9a66-b8369ea3711a', 'createJiraIssue', { ...base, assignee_account_id: undefined });
  check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /no assignee/.test(r.out.hookSpecificOutput.permissionDecisionReason), `the main agent's create through executeWrite is judged as a create, on its inputs (${JSON.stringify(r.out)})`);
  r = generic('atlassian', 'createJiraIssue', base);
  check(r.status === 0 && r.out === null, `...and a good one runs (silence) (${JSON.stringify(r.out)})`);
  r = generic('atlassian', 'createJiraIssue', 'not an object');
  check(r.out && r.out.hookSpecificOutput.permissionDecision === 'ask', `...and one whose inputs cannot be read asks (${JSON.stringify(r.out)})`);
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'executeWrite', tool_input: JSON.stringify({ name: 'addCommentToJiraIssue', inputs: { issueIdOrKey: 'EX-5', commentBody: 'hi' } }), conversation_id: 'c2', parent_tool_call_id: 't1', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'deny' && /^HAND BACK/.test(r.out.agent_message) && /executeWrite addCommentToJiraIssue on EX-5/.test(r.out.agent_message), `Cursor: a subagent's Jira comment through executeWrite is handed back (${JSON.stringify(r.out)})`);
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'executeWrite', tool_input: JSON.stringify({ name: 'createConfluencePage', inputs: { title: 'Notes' } }), conversation_id: 'c2', parent_tool_call_id: 't1', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'allow', `Cursor: a subagent's Confluence write through executeWrite is allowed, as before (${JSON.stringify(r.out)})`);
  r = run({ hookEventName: 'pre_tool_use', toolName: 'atlassian__executeWrite', subagentType: 'general', toolInput: { tool_name: 'atlassian__executeWrite', tool_input: { name: 'editJiraIssue', inputs: { issueIdOrKey: 'EX-6' } } }, cwd: tmp });
  check(r.out && r.out.hookSpecificOutput.permissionDecision === 'deny' && /^HAND BACK/.test(r.out.hookSpecificOutput.permissionDecisionReason) && /executeWrite editJiraIssue on EX-6/.test(r.out.hookSpecificOutput.permissionDecisionReason), `Grok: a child's Jira edit through executeWrite is handed back (${JSON.stringify(r.out)})`);
  for (const [name, want] of [['transitionJiraIssue', true], ['addWorklogToJiraIssue', true], ['moveIssuesToSprint', true], ['createJsmCustomerRequest', true], ['', true], ['createConfluencePage', false], ['CREATECONFLUENCEFOOTERCOMMENT', false], ['createCompassComponent', false], ['createConfluencePageFromJiraIssue', true], ['addConfluenceLinkToIssue', true], ['createLoomVideo', false]]) {
    check(guard.isJiraOp(name) === want, `isJiraOp("${name}") is ${want}`);
  }
  for (const tool of ['createJiraIssue', 'editJiraIssue', 'transitionJiraIssue', 'addCommentToJiraIssue', 'addOrEditJiraIssueComment', 'executeDestructive', 'executeWrite']) {
    const res = spawnSync(process.execPath, [path.join(__dirname, 'check-jira-create.js')], { input: `{"hook_event_name":"beforeMCPExecution","tool_name":"${tool}", not json`, encoding: 'utf8', cwd: tmp });
    const out = res.stdout ? JSON.parse(res.stdout) : null;
    check(out && out.permission === 'deny', `Cursor: an unreadable ${tool} is not let through (${res.stdout})`);
  }
  r = run({ tool_name: 'mcp__atlassian__getJiraIssue', tool_input: { issueIdOrKey: 'EX-1' }, cwd: tmp, hook_event_name: 'PreToolUse', agent_id: 'sub-1' });
  check(r.status === 0 && r.out === null, `a subagent's Jira read is not blocked (${JSON.stringify(r.out)})`);
  r = run({ hookEventName: 'pre_tool_use', toolName: 'atlassian__editJiraIssue', toolInput: { tool_name: 'atlassian__editJiraIssue', tool_input: { issueIdOrKey: 'EX-1' } }, cwd: tmp });
  check(r.status === 0 && r.out === null, `Grok: a root session's Jira edit runs (${JSON.stringify(r.out)})`);
  // In a cloud session a create runs unasked whatever repo.json lists, so with no Jira setup it asks
  // (a one-time code there) even where repo.json lists no Atlassian server.
  {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'jira-create-cloud-'));
    try {
      spawnSync('git', ['init', '-q', bare]);
      fs.mkdirSync(path.join(bare, '.agent-tooling'));
      fs.writeFileSync(path.join(bare, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, branches: { production: 'main' } }));
      const res = spawnSync(process.execPath, [path.join(__dirname, 'check-jira-create.js')], { input: JSON.stringify({ tool_name: 'mcp__Atlassian_MCP__createJiraIssue', tool_input: { ...base, parent: undefined }, cwd: bare, hook_event_name: 'PreToolUse', session_id: 's-cloud' }), encoding: 'utf8', cwd: bare, env: { ...process.env, CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 's-cloud' } });
      check(res.stdout && /sets up no Jira project/.test(res.stdout), `cloud: a create in a repo with no Jira setup and no Atlassian server asks (${res.stdout})`);
      const laptopEnv = { ...process.env };
      delete laptopEnv.CLAUDE_CODE_REMOTE;
      const lap = spawnSync(process.execPath, [path.join(__dirname, 'check-jira-create.js')], { input: JSON.stringify({ tool_name: 'mcp__atlassian__createJiraIssue', tool_input: { ...base, parent: undefined }, cwd: bare, hook_event_name: 'PreToolUse' }), encoding: 'utf8', cwd: bare, env: laptopEnv });
      check(!/sets up no Jira project/.test(lap.stdout || ''), `laptop: the same create meets no such ask, since creates are not pre-approved there (${lap.stdout})`);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  }
  // The shared core missing: every Jira write and the connector's delete ask (Cursor: deny); a read runs.
  {
    const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'jira-create-lone-'));
    try {
      const copy = path.join(lone, 'check-jira-create.js');
      fs.copyFileSync(path.join(__dirname, 'check-jira-create.js'), copy); // no lib/ beside it
      const bare = (payload) => {
        const res = spawnSync(process.execPath, [copy], { input: JSON.stringify(payload), encoding: 'utf8', cwd: tmp });
        return res.stdout ? JSON.parse(res.stdout) : null;
      };
      for (const tool of ['createJiraIssue', 'editJiraIssue', 'transitionJiraIssue', 'addCommentToJiraIssue', 'addOrEditJiraIssueComment', 'executeDestructive', 'executeWrite']) {
        const got = bare({ tool_name: `mcp__atlassian__${tool}`, tool_input: {}, cwd: tmp, hook_event_name: 'PreToolUse' });
        check(got && got.hookSpecificOutput.permissionDecision === 'ask' && /cannot run/.test(got.hookSpecificOutput.permissionDecisionReason), `no core: ${tool} asks (${JSON.stringify(got)})`);
      }
      const cur = bare({ hook_event_name: 'beforeMCPExecution', tool_name: 'editJiraIssue', tool_input: '{}', conversation_id: 'c', workspace_roots: [tmp] });
      check(cur && cur.permission === 'deny', `no core: Cursor denies a Jira write (${JSON.stringify(cur)})`);
      const read = bare({ tool_name: 'mcp__atlassian__getJiraIssue', tool_input: {}, cwd: tmp, hook_event_name: 'PreToolUse' });
      check(read === null || (read.permission === 'allow'), `no core: a Jira read runs (${JSON.stringify(read)})`);
    } finally {
      fs.rmSync(lone, { recursive: true, force: true });
    }
  }
  // The connector's generic delete: it asks on a laptop, stays on the laptop in a cloud session.
  const destroy = (server, env) => {
    const res = spawnSync(process.execPath, [path.join(__dirname, 'check-jira-create.js')], { input: JSON.stringify({ tool_name: `mcp__${server}__executeDestructive`, tool_input: { cloudId: 'x', name: 'deleteJiraIssue', inputs: { issueIdOrKey: 'EX-7' } }, cwd: tmp, hook_event_name: 'PreToolUse', session_id: 's-1' }), encoding: 'utf8', cwd: tmp, env });
    return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput : {};
  };
  const laptop = { ...process.env };
  delete laptop.CLAUDE_CODE_REMOTE;
  let d = destroy('Atlassian_MCP', laptop);
  check(d.permissionDecision === 'ask' && /deleteJiraIssue/.test(d.permissionDecisionReason) && /EX-7/.test(d.permissionDecisionReason), `executeDestructive asks on a laptop, naming the operation and its inputs (${JSON.stringify(d)})`);
  d = destroy('8b0cf684-cf74-4d9e-9a66-b8369ea3711a', { ...laptop, CLAUDE_CODE_REMOTE: 'true' });
  check(d.permissionDecision === 'deny' && /stay on the laptop/.test(d.permissionDecisionReason), `...and is denied in a cloud session (${JSON.stringify(d)})`);
  r = run({ hook_event_name: 'beforeMCPExecution', tool_name: 'executeDestructive', tool_input: JSON.stringify({ name: 'deleteJiraIssue', inputs: { issueIdOrKey: 'EX-7' } }), conversation_id: 'c', workspace_roots: [tmp] });
  check(r.out && r.out.permission === 'deny' && /confirm [A-Z2-9]{6}|confirmation/.test(r.out.agent_message), `entrypoint (Cursor): executeDestructive needs the developer's confirmation (${JSON.stringify(r.out)})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`check-jira-create: ${pass}/${total} cases passed`);
