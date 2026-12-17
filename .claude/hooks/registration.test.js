#!/usr/bin/env node
// The test this setup never had: does each runtime actually CALL the guards, for the tools it
// actually has? Every earlier probe checked what a guard PRINTS; the live gaps were all about which
// calls reach a guard at all (Grok's MCP names never matched, Claude's PowerShell tool was not
// `Bash`, Grok's 5 s default timeout fails open). So this reads the GENERATED registrations in this
// repo and evaluates every matcher under each runtime's own matching rules against its REAL tool
// names, positive and negative. Vendored by Marshal's sync.js.
//   node .claude/hooks/registration.test.js [<repo root>]

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(process.argv[2] || path.join(__dirname, '..', '..'));
if (!fs.existsSync(path.join(root, '.agent-tooling', 'repo.json'))) {
  console.log('registration: skipped (no .agent-tooling/repo.json here, so nothing was generated to check)');
  process.exit(0);
}
const read = (rel) => {
  const f = path.join(root, rel);
  return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
};
const cfg = read('.agent-tooling/repo.json');
const tools = require(path.join(root, '.claude', 'hooks', 'lib', 'supabase-tools.js'));

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const GUARD_IDS = { 'check-destructive-sql.js': 'sql', 'check-pr-sync.js': 'pr-sync', 'check-git-policy.js': 'git-policy', 'check-jira-create.js': 'jira-create' };
const guardOf = (command) => {
  const m = /([\w-]+\.js)"?\s*$/.exec(String(command || ''));
  return m ? GUARD_IDS[m[1]] || null : null;
};
const scriptOf = (command) => {
  const m = /(\.claude\/hooks\/[\w-]+\.js)/.exec(String(command || ''));
  return m ? m[1] : null;
};

// Claude Code: only letters, digits, `_`, `-`, spaces, `,` and `|` = an exact list; anything else
// is an unanchored JavaScript regex.
function claudeMatches(matcher, tool) {
  if (!matcher || matcher === '*') return true;
  if (/^[A-Za-z0-9_\-, |]*$/.test(matcher)) return matcher.split(/[|,]/).map((s) => s.trim()).filter(Boolean).includes(tool);
  return new RegExp(matcher).test(tool);
}
// Grok: an unanchored regex on the real tool name, and a Claude tool name in the matcher keeps
// firing on Grok's equivalent ("Bash matches both Bash and run_terminal_command"). MCP names are
// not translated.
const GROK_ALIASES = { Bash: 'run_terminal_command', Read: 'read_file', Edit: 'search_replace', Write: 'search_replace', MultiEdit: 'search_replace', Grep: 'grep', Glob: 'list_dir', ListDir: 'list_dir', WebSearch: 'web_search', Task: 'spawn_subagent' };
function grokMatches(matcher, tool) {
  if (!matcher) return true;
  const re = new RegExp(matcher);
  return re.test(tool) || Object.entries(GROK_ALIASES).some(([c, g]) => g === tool && re.test(c));
}

// The guards that fire for `tool`, given hook groups and a matching rule.
function firing(groups, tool, matches) {
  const ids = new Set();
  for (const g of groups || []) if (matches(g.matcher, tool)) for (const h of g.hooks || []) if (guardOf(h.command)) ids.add(guardOf(h.command));
  return [...ids].sort().join(',');
}

const SHELL = 'git-policy,pr-sync';
const claudeCases = [
  ['Bash', SHELL],
  ['PowerShell', SHELL],
  ['ExitWorktree', 'git-policy'],
  ['Agent', 'git-policy'], // which helpers a lead may spawn
  ['Workflow', 'git-policy'], // which workflows may run, and an orchestrated build only once approved
  ['mcp__claude-code-remote__send_message', 'git-policy'], // no live confirmation code in a session message
  ['mcp__claude-code-remote__send_later', 'git-policy'], // no live confirmation code in a session message
  ['mcp__claude-code-remote__create_trigger', 'git-policy'], // no live confirmation code in a session message
  ['mcp__claude-code-remote__update_trigger', 'git-policy'], // no live confirmation code in a session message
  ['mcp__claude-code-remote__fire_trigger', 'git-policy'], // no live confirmation code in a session message
  ['Read', ''],
  ['Edit', ''],
  ['Write', ''],
  ['WebFetch', ''],
  ...[...tools.SQL, ...tools.NOTEBOOK, ...tools.RISKY].map((t) => [`mcp__supabase__${t}`, 'sql']),
  ...tools.SQL.map((t) => [`mcp__some-other-server__${t}`, 'sql']), // server-agnostic, deliberately
  ...tools.READ_ONLY.map((t) => [`mcp__supabase__${t}`, '']),
  ['mcp__chrome-devtools__take_screenshot', ''],
  // Every Jira create meets the epic, assignee and title rules, whatever the server is named.
  ['mcp__atlassian__createJiraIssue', 'jira-create'],
  ['mcp__claude_ai_Atlassian__createJiraIssue', 'jira-create'],
  ['mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__createJiraIssue', 'jira-create'], // the desktop app's connector: a uuid server name
  ['mcp__Atlassian_MCP__createJiraIssue', 'jira-create'], // the connector in a cloud session
  // The connector's generic delete: it asks, and stays on the laptop.
  ['mcp__Atlassian_MCP__executeDestructive', 'jira-create'],
  ['mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__executeDestructive', 'jira-create'],
  // Its generic write: a Jira operation through it is a Jira write, handed back from a subagent.
  ['mcp__Atlassian_MCP__executeWrite', 'jira-create'],
  ['mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__executeWrite', 'jira-create'],
  ['mcp__atlassian__executeRead', ''],
  // The Supabase connector, under the names it may carry (the terminal's claude.ai one, the cloud's).
  ...tools.SQL.map((t) => [`mcp__claude_ai_Supabase__${t}`, 'sql']),
  ...tools.SQL.map((t) => [`mcp__Supabase__${t}`, 'sql']),
  // Its notebook and secret tools, under the cloud's name and a uuid (seen in a cloud session, 2026-11-10).
  ...['run_notebook', 'create_notebook', 'delete_notebook', 'create_edge_function_secret'].flatMap((t) => [[`mcp__Supabase__${t}`, 'sql'], [`mcp__4e696422-f04e-4574-98a9-e6f4494d27f3__${t}`, 'sql']]),
  ['mcp__Supabase__get_notebook', ''],
  ['mcp__Supabase__submit_feedback', ''],
  // Jira's other writes reach the guard too, which hands a subagent's back.
  ['mcp__atlassian__editJiraIssue', 'jira-create'],
  ['mcp__Atlassian_MCP__transitionJiraIssue', 'jira-create'],
  ['mcp__Atlassian_MCP__addOrEditJiraIssueComment', 'jira-create'],
  ['mcp__atlassian__addCommentToJiraIssue', 'jira-create'],
  ['mcp__atlassian__getJiraIssue', ''],
  ['mcp__atlassian__createJiraIssueLink', ''],
];
const grokCases = [
  ['run_terminal_command', SHELL],
  // Its file tools reach git-policy, which keeps them out of the developer's ~/.agent-tooling folder
  // (the native deny matches only a literal ~ path).
  ...['read_file', 'list_dir', 'grep', 'search_replace', 'write'].map((t) => [t, 'git-policy']),
  ['web_fetch', ''],
  ['spawn_subagent', ''], // the spawn rule is Claude Code's alone
  ...[...tools.SQL, ...tools.NOTEBOOK, ...tools.RISKY].map((t) => [`supabase__${t}`, 'sql']),
  ...tools.READ_ONLY.map((t) => [`supabase__${t}`, '']),
  ['chrome-devtools__take_screenshot', ''],
  ['atlassian__createJiraIssue', 'jira-create'],
  ['atlassian__executeDestructive', 'jira-create'],
  ['atlassian__executeWrite', 'jira-create'],
  ['atlassian__editJiraIssue', 'jira-create'],
  ['atlassian__transitionJiraIssue', 'jira-create'],
  ['atlassian__addCommentToJiraIssue', 'jira-create'],
  ['atlassian__addOrEditJiraIssueComment', 'jira-create'],
  ['atlassian__getJiraIssue', ''],
];

const claude = read('.claude/settings.json');
const grokNative = read('.grok/hooks/agent-tooling.json');
const cursor = read('.cursor/hooks.json');

if (cfg.tools.includes('claude')) {
  check(claude && claude.hooks, '.claude/settings.json has hooks');
  // No AI attribution: no Co-Authored-By or "Generated with" line, and no Claude-Session trailer or
  // session link from a cloud session either.
  check(claude.attribution && claude.attribution.commit === '' && claude.attribution.pr === '' && claude.attribution.sessionUrl === false && claude.includeCoAuthoredBy === false, `Claude Code: no attribution of any kind (${JSON.stringify(claude.attribution)})`);
  for (const [tool, want] of claudeCases) {
    const got = firing(claude.hooks.PreToolUse, tool, claudeMatches);
    check(got === want, `Claude Code: ${tool} should reach [${want}], reaches [${got}]`);
  }
  // Subagent models come from the agent files: the helpers pin theirs, and a blanket model would also
  // move every agent that names none (the lead, the reviewer) off the session model.
  check(!('CLAUDE_CODE_SUBAGENT_MODEL' in (claude.env || {})), 'Claude Code: no blanket subagent model (the helpers pin theirs; every other agent runs on the session model)');
  check(!('CLAUDE_CODE_SUBAGENT_MODEL_FORCE' in (claude.env || {})), 'Claude Code: built-in Plan/Explore keep the session model (no FORCE)');
  check(claude.env && claude.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH === '2', 'Claude Code: spawn depth 2 (a lead spawns its helpers; a helper spawns nothing)');
  check(claude.env && claude.env.CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS === '900000', 'Claude Code: a 15-minute stall timeout (a long check run is not restarted as stalled; a hung lead is, in 15 minutes)');
}

// The pinned helpers' per-tool copies. Cursor reads .cursor/agents/ first and runs an id it does not
// know on the parent's model without a word; Grok misreads Claude's aliases, so its copy names none.
const agentModels = (dir) => (fs.existsSync(path.join(root, dir)) ? fs.readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.md')) : []).map((f) => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(root, dir, f), 'utf8'));
  const line = m && /^model:\s*(.*)$/m.exec(m[1]);
  return [f, line ? line[1].trim() : null];
});
if (cfg.tools.includes('cursor')) {
  // An `opus` file's copy names none (no verified Cursor id): Cursor runs it on the session model.
  const pins = new Map(agentModels('.claude/agents'));
  for (const [f, model] of agentModels('.cursor/agents')) check(pins.get(f) === 'opus' ? model === null : /^(claude-sonnet-5\[effort=(low|medium|high|xhigh|max)\]|claude-haiku-4-5)$/.test(model || ''), `Cursor: .cursor/agents/${f} names a model id Cursor resolves, or none for an opus pin (got ${JSON.stringify(model)})`);
}
if (cfg.tools.includes('grok')) {
  for (const [f, model] of agentModels('.grok/agents')) check(model === null, `Grok: .grok/agents/${f} names no model (got ${JSON.stringify(model)})`);
}

if (cfg.tools.includes('grok')) {
  check(grokNative && grokNative.hooks, '.grok/hooks/agent-tooling.json has hooks');
  for (const [tool, want] of grokCases) {
    // With the import marker set, Grok reads ONLY its native file; without it, both.
    const nativeOnly = firing(grokNative.hooks.PreToolUse, tool, grokMatches);
    check(nativeOnly === want, `Grok (native file alone): ${tool} should reach [${want}], reaches [${nativeOnly}]`);
    if (claude) {
      const both = [...new Set([firing(grokNative.hooks.PreToolUse, tool, grokMatches), firing(claude.hooks.PreToolUse, tool, grokMatches)].join(',').split(',').filter(Boolean))].sort().join(',');
      check(both === want, `Grok (native + .claude/settings.json): ${tool} should reach [${want}], reaches [${both}]`);
    }
  }
  // Grok de-duplicates IDENTICAL handlers across sources, so the two must not differ by a byte.
  if (claude) {
    const handlers = (groups) => new Map((groups || []).flatMap((g) => g.hooks || []).filter((h) => guardOf(h.command)).map((h) => [guardOf(h.command), JSON.stringify(h)]));
    const a = handlers(claude.hooks.PreToolUse);
    const b = handlers(grokNative.hooks.PreToolUse);
    for (const [id, h] of b) check(a.get(id) === h, `Grok: the ${id} handler is byte-identical in both files, so Grok runs it once`);
  }
}

if (cfg.tools.includes('cursor')) {
  check(cursor && cursor.hooks, '.cursor/hooks.json has hooks');
  const ids = (list) => [...new Set((list || []).map((h) => guardOf(h.command)).filter(Boolean))].sort().join(',');
  check(ids(cursor.hooks.beforeShellExecution) === SHELL, `Cursor: every shell command reaches [${SHELL}], got [${ids(cursor.hooks.beforeShellExecution)}]`);
  check(ids(cursor.hooks.beforeMCPExecution) === 'jira-create,sql', `Cursor: every MCP call reaches the SQL and Jira create guards (each routes by name itself), got [${ids(cursor.hooks.beforeMCPExecution)}]`);
  for (const h of [...(cursor.hooks.beforeShellExecution || []), ...(cursor.hooks.beforeMCPExecution || [])].filter((x) => guardOf(x.command))) {
    check(h.failClosed === true, `Cursor: ${guardOf(h.command)} is failClosed (a crash or silence blocks)`);
  }
  // Where the others ask, Cursor's guards deny with a code; this hook reads the developer's
  // `confirm <code>`. Without it no code could ever be confirmed, and every ask would be a dead end.
  const confirm = (cursor.hooks.beforeSubmitPrompt || []).filter((h) => /confirm-ask\.js/.test(h.command || ''));
  check(confirm.length === 1, `Cursor: the confirmation hook is registered once on beforeSubmitPrompt (found ${confirm.length})`);
  for (const h of confirm) {
    check(h.failClosed !== true, 'Cursor: the confirmation hook is NOT failClosed (a crash there must never block the developer\'s message)');
    check(Number(h.timeout) >= 30, `Cursor: the confirmation hook has a ${h.timeout} s timeout`);
    check(fs.existsSync(path.join(root, '.claude/hooks/confirm-ask.js')), '.claude/hooks/confirm-ask.js exists');
  }
}

// Every guard handler, in every file: a timeout of at least 30 s (Grok's default of 5 s FAILS OPEN),
// and a script that exists.
const all = [
  ...(claude ? Object.values(claude.hooks).flat().flatMap((g) => g.hooks || []) : []),
  ...(grokNative ? Object.values(grokNative.hooks).flat().flatMap((g) => g.hooks || []) : []),
  ...(cursor ? Object.values(cursor.hooks).flat() : []),
].filter((h) => guardOf(h.command));
for (const h of all) {
  check(Number(h.timeout) >= 30, `${guardOf(h.command)}: timeout ${h.timeout} is at least 30 s`);
  check(fs.existsSync(path.join(root, scriptOf(h.command))), `${scriptOf(h.command)} exists`);
}

// The context autopilot: Claude Code only, on exactly the events it needs. PostToolUse must fire for
// every tool (any tool output grows the context), and the window must open the range where the
// autopilot expects it; the note it asks for must be writable without a prompt.
if (cfg.tools.includes('claude')) {
  const AUTOPILOT = /context-autopilot\.js/;
  const groupsWith = (groups) => (groups || []).filter((g) => (g.hooks || []).some((h) => AUTOPILOT.test(h.command || '')));
  const want = { PostToolUse: '*', UserPromptSubmit: undefined, PreCompact: undefined, PostCompact: undefined, SessionStart: undefined };
  for (const [event, matcher] of Object.entries(want)) {
    const groups = groupsWith(claude.hooks[event]);
    check(groups.length === 1, `Claude: the context autopilot is registered once on ${event} (found ${groups.length})`);
    if (groups.length) check(groups[0].matcher === matcher, `Claude: its ${event} matcher is ${matcher === undefined ? 'absent (every source)' : `"${matcher}"`}, got ${JSON.stringify(groups[0].matcher)}`);
    for (const g of groups) for (const h of g.hooks) check(Number(h.timeout) >= 30, `Claude: the autopilot's ${event} timeout ${h.timeout} is at least 30 s`);
  }
  check(!Object.keys(claude.hooks).filter((e) => !(e in want)).some((e) => groupsWith(claude.hooks[e]).length), 'Claude: the autopilot is on no other event');
  check(fs.existsSync(path.join(root, '.claude/hooks/context-autopilot.js')), '.claude/hooks/context-autopilot.js exists');
  const start = (cfg.claude && cfg.claude.compaction && cfg.claude.compaction.start) || 550000;
  check(claude.autoCompactWindow === start + 33000, `Claude: autoCompactWindow is the range start + 33k (${start + 33000}), got ${claude.autoCompactWindow}`);
  check((claude.permissions.allow || []).includes('Edit(/.agent-tooling/handoff/**)'), 'Claude: the handoff note is writable without a prompt');
  check(claude.attribution && claude.attribution.commit === '' && claude.attribution.pr === '' && claude.includeCoAuthoredBy === false, 'Claude: the harness adds no AI attribution to commits or PRs');
  check((claude.permissions.deny || []).includes('Skill(init)'), 'Claude: the built-in /init, which writes a CLAUDE.md, is denied');
  const elsewhere = [...(grokNative ? Object.values(grokNative.hooks).flat().flatMap((g) => g.hooks || []) : []), ...(cursor ? Object.values(cursor.hooks).flat() : [])];
  check(!elsewhere.some((h) => AUTOPILOT.test(h.command || '')), 'the autopilot is in no Grok or Cursor hook file (Claude Code only)');
  // The install notice: once, on SessionStart's startup and resume only (a compaction's start is the
  // autopilot's), and in no Grok or Cursor file.
  const INSTALLS = /check-installs\.js/;
  const installs = Object.entries(claude.hooks).flatMap(([event, groups]) => (groups || []).filter((g) => (g.hooks || []).some((h) => INSTALLS.test(h.command || ''))).map((g) => ({ event, g })));
  check(installs.length === 1 && installs[0].event === 'SessionStart' && installs[0].g.matcher === 'startup|resume', `Claude: the install notice is registered once, on SessionStart with matcher "startup|resume" (${JSON.stringify(installs)})`);
  for (const { g } of installs) for (const h of g.hooks) check(Number(h.timeout) >= 30, `Claude: the install notice's timeout ${h.timeout} is at least 30 s`);
  check(fs.existsSync(path.join(root, '.claude/hooks/check-installs.js')), '.claude/hooks/check-installs.js exists');
  check(!elsewhere.some((h) => INSTALLS.test(h.command || '')), 'the install notice is in no Grok or Cursor hook file (Claude Code only)');
  // The session's start line (the features checklist, the cloud helper): once, on SessionStart's startup,
  // resume, clear and fork only, and in no Grok or Cursor file.
  const ROLE = /session-role\.js/;
  const roles = Object.entries(claude.hooks).flatMap(([event, groups]) => (groups || []).filter((g) => (g.hooks || []).some((h) => ROLE.test(h.command || ''))).map((g) => ({ event, g })));
  check(roles.length === 1 && roles[0].event === 'SessionStart' && roles[0].g.matcher === 'startup|resume|clear|fork', `Claude: the session-role hook is registered once, on SessionStart with matcher "startup|resume|clear|fork" (${JSON.stringify(roles)})`);
  for (const { g } of roles) for (const h of g.hooks) check(Number(h.timeout) >= 30, `Claude: the session-role hook's timeout ${h.timeout} is at least 30 s`);
  check(fs.existsSync(path.join(root, '.claude/hooks/session-role.js')) && fs.existsSync(path.join(root, '.claude/hooks/lib/features.js')), '.claude/hooks/session-role.js and its lib/features.js exist');
  check(!elsewhere.some((h) => ROLE.test(h.command || '')), 'the session-role hook is in no Grok or Cursor hook file (Claude Code only)');
  // The Jira milestone hook: once on PostToolUse, for the shell tools and the Jira MCP tools it reads
  // (a Jira search records the sweep), and once on every UserPromptSubmit (no matcher: the prompt's
  // sweep record), and in no Grok or Cursor file.
  const MILESTONES = /jira-milestones\.js/;
  const milestones = Object.entries(claude.hooks).flatMap(([event, groups]) => (groups || []).filter((g) => (g.hooks || []).some((h) => MILESTONES.test(h.command || ''))).map((g) => ({ event, g })));
  const onTool = milestones.filter((m) => m.event === 'PostToolUse');
  const onPrompt = milestones.filter((m) => m.event === 'UserPromptSubmit');
  const mm = onTool.length === 1 ? new RegExp(`^(?:${onTool[0].g.matcher})$`) : null;
  check(milestones.length === 2 && onTool.length === 1 && onPrompt.length === 1 && onPrompt[0].g.matcher === undefined, `Claude: the Jira milestone hook is registered once on PostToolUse and once on UserPromptSubmit with no matcher (${JSON.stringify(milestones)})`);
  for (const tool of ['Bash', 'PowerShell', 'mcp__atlassian__transitionJiraIssue', 'mcp__atlassian__addCommentToJiraIssue', 'mcp__atlassian__editJiraIssue', 'mcp__atlassian__createJiraIssue', 'mcp__Atlassian_MCP__executeWrite', 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__executeWrite', 'mcp__claude_ai_Atlassian_MCP__addOrEditJiraIssueComment', 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__addOrEditJiraIssueComment', 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__transitionJiraIssue', 'mcp__atlassian__searchJiraIssuesUsingJql', 'mcp__claude_ai_Atlassian_MCP__searchJiraIssuesUsingJql']) {
    check(Boolean(mm && mm.test(tool)), `Claude: the Jira milestone hook hears ${tool}`);
  }
  check(Boolean(mm) && !mm.test('Read') && !mm.test('mcp__atlassian__getJiraIssue') && !mm.test('ExitPlanMode') && !mm.test('mcp__supabase__execute_sql'), 'Claude: ...and not a read, a plan or a database call');
  for (const { g } of milestones) for (const h of g.hooks) check(Number(h.timeout) >= 30, `Claude: the Jira milestone hook's timeout ${h.timeout} is at least 30 s`);
  check(fs.existsSync(path.join(root, '.claude/hooks/jira-milestones.js')), '.claude/hooks/jira-milestones.js exists');
  check(!elsewhere.some((h) => MILESTONES.test(h.command || '')), 'the Jira milestone hook is in no Grok or Cursor hook file (Claude Code only)');
}

// The open-tasks check: on every tool's stop, once each, and on no other event. Grok reads Claude's
// file and its own and runs identical handlers once, so the two copies match byte for byte; Cursor's
// copy is marked --cursor (Grok reads .cursor/hooks.json too, and that copy must stay silent there),
// sends one follow-up per stop (loop_limit 1) and is not failClosed. Claude Code's own task tools stay
// as each model ships them: the check reads the session's own file the agent keeps.
const OPEN_TASKS = /check-open-tasks\.js/;
const openTaskHandlers = (groups) => (groups || []).flatMap((g) => (g.hooks || []).filter((h) => OPEN_TASKS.test(h.command || '')).map((h) => ({ group: g, h })));
const elsewhereThanStop = (hooks, stop) => Object.entries(hooks || {}).filter(([e]) => e !== stop).some(([, list]) => (list || []).some((x) => OPEN_TASKS.test(x.command || '') || (x.hooks || []).some((h) => OPEN_TASKS.test(h.command || ''))));
if (cfg.tools.includes('claude')) {
  const found = openTaskHandlers(claude.hooks.Stop);
  check(found.length === 1, `Claude: the open-tasks check is registered once on Stop (found ${found.length})`);
  for (const { group, h } of found) {
    check(group.matcher === undefined && Number(h.timeout) >= 30 && !/--cursor/.test(h.command), `Claude: its Stop handler has no matcher, a timeout of at least 30 s and no --cursor (${JSON.stringify(group)})`);
  }
  check(!elsewhereThanStop(claude.hooks, 'Stop'), 'Claude: the open-tasks check is on no other event');
  check(!(claude.env && 'CLAUDE_CODE_ENABLE_TODO_TOOLS' in claude.env), "Claude Code: the settings leave the built-in task tools as each model ships them (no CLAUDE_CODE_ENABLE_TODO_TOOLS)");
  check(!(claude.env && 'CLAUDE_CODE_TASK_LIST_ID' in claude.env), `Claude Code: no shared task list in the settings (CLAUDE_CODE_TASK_LIST_ID ${JSON.stringify(claude.env && claude.env.CLAUDE_CODE_TASK_LIST_ID)})`);
}
if (cfg.tools.includes('grok')) {
  const found = openTaskHandlers(grokNative.hooks.Stop);
  check(found.length === 1, `Grok: the open-tasks check is registered once on Stop in its native file (found ${found.length})`);
  if (claude && found.length) {
    const theirs = openTaskHandlers(claude.hooks.Stop);
    check(theirs.length === 1 && JSON.stringify(theirs[0].h) === JSON.stringify(found[0].h), 'Grok: the open-tasks handler is byte-identical in both files, so Grok runs it once');
  }
  check(!elsewhereThanStop(grokNative.hooks, 'Stop'), 'Grok: the open-tasks check is on no other event');
}
if (cfg.tools.includes('cursor')) {
  const found = (cursor.hooks.stop || []).filter((h) => OPEN_TASKS.test(h.command || ''));
  check(found.length === 1, `Cursor: the open-tasks check is registered once on stop (found ${found.length})`);
  for (const h of found) {
    check(/ --cursor$/.test(h.command), `Cursor: its stop command carries --cursor (${h.command})`);
    check(h.loop_limit === 1, `Cursor: one follow-up per stop (loop_limit ${h.loop_limit})`);
    check(h.failClosed !== true && Number(h.timeout) >= 30, 'Cursor: the open-tasks check is not failClosed, with a timeout of at least 30 s');
  }
  check(!elsewhereThanStop(cursor.hooks, 'stop'), 'Cursor: the open-tasks check is on no other event');
}
check(fs.existsSync(path.join(root, '.claude/hooks/check-open-tasks.js')), '.claude/hooks/check-open-tasks.js exists');

// The developer's ~/.agent-tooling folder (the confirmation store, the Jira credentials) is out of
// reach of Claude Code's file tools, and where the repo uses Jira, a jira.js delete always asks.
if (cfg.tools.includes('claude')) {
  check((claude.permissions.deny || []).includes('Read(~/.agent-tooling/**)'), "Claude: the file tools are denied the developer's ~/.agent-tooling folder");
  // A Read rule does not cover the tools that write files: an Edit rule does (Edit, Write, NotebookEdit).
  check((claude.permissions.deny || []).includes('Edit(~/.agent-tooling/**)'), "Claude: Edit and Write are denied the developer's ~/.agent-tooling folder");
}
if (cfg.jira) {
  const JIRA_ASK = 'node .claude/scripts/jira.js delete:*';
  check(fs.existsSync(path.join(root, '.claude', 'scripts', 'jira.js')), '.claude/scripts/jira.js exists (repo.json sets jira)');
  if (cfg.tools.includes('claude')) {
    for (const r of [`Bash(${JIRA_ASK})`, `PowerShell(${JIRA_ASK})`]) check((claude.permissions.ask || []).includes(r), `Claude: ${r} asks`);
  }
  if (cfg.tools.includes('grok')) {
    const toml = fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8').replace(/\r\n/g, '\n');
    const ask = (/^ask = \[\n([\s\S]*?)^\]/m.exec(toml) || [])[1] || '';
    check(ask.includes(`"Bash(${JIRA_ASK})"`), 'Grok: a jira.js delete asks ([permission] ask)');
  }
}
if (cfg.tools.includes('grok')) {
  const toml = fs.readFileSync(path.join(root, '.grok', 'config.toml'), 'utf8').replace(/\r\n/g, '\n');
  const deny = (/^deny = \[\n([\s\S]*?)^\]/m.exec(toml) || [])[1] || '';
  for (const r of ['Read(~/.agent-tooling/**)', 'Edit(~/.agent-tooling/**)']) check(deny.includes(`"${r}"`), `Grok: ${r} is denied ([permission] deny), so its file tools and shell commands stay out of the developer's folder`);
}

console.log(`registration: ${pass}/${total} cases passed`);
