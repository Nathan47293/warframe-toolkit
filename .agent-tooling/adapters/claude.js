'use strict';
// Claude Code: .claude/settings.json (permissions, hooks, env) and .mcp.json.
//
// Matchers follow Claude Code's rule: a matcher of only letters, digits, `_`, `-`, spaces, `,`
// and `|` is an exact list; anything else is an unanchored regex. So `Bash|PowerShell` is the exact
// pair (the PowerShell tool is NOT matched by `Bash`, which left both shell guards blind to it),
// and the SQL guard's matcher is a regex that also fits Grok's `server__tool` naming, because Grok
// reads this file too and does not translate MCP matchers.

const { json } = require('../lib/fsutil.js');
const { npxLaunch } = require('../lib/model.js');

const SHELL_MATCHER = 'Bash|PowerShell';
// The context autopilot's default range on a 1M-window model (repo.json claude.compaction overrides);
// the hook itself reads the same values.
const COMPACTION = { start: 550000, deadline: 650000 };

function rule(r) {
  // A claude.ai connector carries the server's tools under its own names (catalog `connectors`).
  if (r.kind === 'mcp') return [r.server, ...(r.connectors || [])].map((s) => `mcp__${s}__${r.tool}`);
  // Claude Code's PowerShell rules take the same shape as Bash rules.
  return [`Bash(${r.prefix}:*)`, `PowerShell(${r.prefix}:*)`];
}

function handler(model, guard) {
  return { type: 'command', command: model.projectCommand(guard.script), timeout: model.timeout };
}

function render(model) {
  const { cfg } = model;
  const pre = [];
  for (const g of model.guards) {
    if (g.on === 'mcp') pre.push({ matcher: g.matcher || model.guardedMatcher, hooks: [handler(model, g)] });
  }
  const shell = model.guards.filter((g) => g.on === 'shell');
  if (shell.length) pre.push({ matcher: SHELL_MATCHER, hooks: shell.map((g) => handler(model, g)) });
  const byTool = new Map();
  for (const g of model.guards) for (const t of g.claudeTools || []) byTool.set(t, (byTool.get(t) || []).concat(handler(model, g)));
  for (const [t, hooks] of byTool) pre.push({ matcher: t, hooks });

  const hooks = { PreToolUse: pre };
  // Claude-only hooks (the context autopilot) on their own events; Cursor and Grok, which also run
  // this file's hooks, get nothing from them.
  for (const h of model.claudeHooks || []) {
    for (const [event, matcher] of Object.entries(h.events)) {
      hooks[event] = (hooks[event] || []).concat({ ...(matcher ? { matcher } : {}), hooks: [handler(model, h)] });
    }
  }
  // The open-tasks check on Stop (Grok reads this file too, and de-duplicates its identical copy).
  hooks.Stop = (hooks.Stop || []).concat({ hooks: [handler(model, model.openTasks)] });
  for (const [event, list] of Object.entries((model.extraHooks && model.extraHooks.claude) || {})) {
    hooks[event] = (hooks[event] || []).concat(list.map((h) => ({ ...(h.matcher ? { matcher: h.matcher } : {}), hooks: [{ type: 'command', command: h.command, timeout: h.timeout || model.timeout }] })));
  }

  const passthrough = (cfg.claude && cfg.claude.settings) || {};
  const compaction = (cfg.claude && cfg.claude.compaction) || COMPACTION;
  const settings = {
    $schema: 'https://json.schemastore.org/claude-code-settings.json',
    // Subagent models come from the agent files: the helpers pin theirs by type (the scout and verifier `sonnet`,
    // the lead and reviewer `opus`, aliases that move up with each release; render gives Cursor and Grok
    // their own copies), and every other agent runs on the session
    // model. So no CLAUDE_CODE_SUBAGENT_MODEL: it would force a model on every file that names none.
    // Spawn depth 2: a lead (spawned by the main agent, or by a workflow at depth 1) may spawn its
    // helpers, and a helper spawns nothing. The stall timeout is 15 minutes: no shell call runs past
    // 10 and the longest silent gap seen was about 5, so a long check run is not taken for a stalled
    // agent, and a hung lead is restarted in 15 minutes, not 30. A developer's own env (repo.json)
    // still wins. No CLAUDE_CODE_ENABLE_TODO_TOOLS and no CLAUDE_CODE_TASK_LIST_ID: Claude Code's own
    // task tools stay as each model ships them; with the `tasks` feature the agent keeps each session's
    // list in .agent-tooling/state/tasks/<session id>.json, which the open-tasks check reads.
    env: {
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '2',
      CLAUDE_ASYNC_AGENT_STALL_TIMEOUT_MS: '900000',
      ...(passthrough.env || {}),
    },
    permissions: {
      // The autopilot's handoff notes: the agent writes them without a prompt in every mode. (They
      // live outside .claude/, which Claude Code protects from writes whatever the rules say.)
      allow: [...model.permissions.allow.flatMap(rule), ...(model.permissions.claudeAllow || []).flatMap(rule), 'Edit(/.agent-tooling/handoff/**)'],
      ask: model.permissions.ask.flatMap(rule),
      // The built-in /init writes a CLAUDE.md, which would switch off AGENTS.md for everyone. The Read
      // and Edit denies keep the file tools out of the developer's own folder (no Grep() or Glob()
      // rule: Claude Code never consults those, and the Read rule covers both; the Edit rule covers
      // Write too).
      deny: ['Skill(init)', ...model.permissions.deny.filter((r) => r.kind === 'files').flatMap((r) => [`Read(${r.path})`, `Edit(${r.path})`])],
    },
    // No AI attribution, ever: without these, Claude Code itself tells the agent to end every commit
    // with a Co-Authored-By trailer and every PR with a "Generated with" line (measured 2026-10-09:
    // either key removes that instruction). `attribution` is the current key; the other is older.
    // `sessionUrl: false` drops the `Claude-Session:` trailer and the session link a cloud session adds
    // to its commits and PRs (a key Claude Code reads since at least 2.1.296).
    attribution: { commit: '', pr: '', sessionUrl: false },
    includeCoAuthoredBy: false,
    // Claude Code compacts 33k below its window, so this starts its attempts where the autopilot's
    // range opens. A developer's own /autocompact, --autocompact or env variable still wins.
    autoCompactWindow: compaction.start + 33000,
    hooks,
  };
  for (const [k, v] of Object.entries(passthrough)) if (k !== 'env') settings[k] = v;

  const mcpServers = {};
  for (const s of model.servers) {
    mcpServers[s.name] = s.transport === 'http' ? { type: 'http', url: s.url } : { type: 'stdio', ...npxLaunch(s) };
  }
  return [
    { path: '.claude/settings.json', content: json(settings) },
    { path: '.mcp.json', content: json({ mcpServers }) },
  ];
}

module.exports = { name: 'claude', render, SHELL_MATCHER, readsClaudeRules: true };
