'use strict';
// Cursor: .cursor/hooks.json, .cursor/mcp.json and .cursor/permissions.json.
//
// Cursor's limits shape this adapter, and the guards already account for them:
//   - beforeShellExecution / beforeMCPExecution fire for EVERY shell command / MCP call (no
//     matcher), so the guards route by tool name themselves;
//   - `failClosed: true` makes a crash, a timeout or NO OUTPUT block, which is why every guard
//     answers Cursor explicitly, allow included;
//   - an `ask` is not reliable there (MCP ignores it; Auto-review can skip it on shell), so where
//     Claude Code and Grok would ask, the guards deny with a one-time code, and the
//     beforeSubmitPrompt hook registered here turns the developer's `confirm <code>` reply into a
//     one-time approval. That hook is NOT failClosed: it must never cost the developer their chat.
// The repo's permissions.json carries the MCP allowlist and Auto-review steering. Cursor documents
// it as merged with the developer's ~/.cursor/permissions.json, but some releases read only the
// home file; `sync.js doctor` offers the one-time merge there. It is steering, not a boundary:
// the hooks are the boundary.

const { json } = require('../lib/fsutil.js');
const { npxLaunch } = require('../lib/model.js');

function render(model) {
  const { cfg } = model;
  const prod = cfg.branches.production;
  const handler = (g) => ({ command: model.relativeCommand(g.script), timeout: model.timeout, failClosed: true });
  const hooks = {
    beforeShellExecution: model.guards.filter((g) => g.on === 'shell').map(handler),
    beforeMCPExecution: model.guards.filter((g) => g.on === 'mcp').map(handler),
    beforeSubmitPrompt: [{ command: model.relativeCommand(model.cursorConfirm.script), timeout: model.timeout }],
    // The open-tasks check: --cursor marks Cursor's copy (Grok reads this file too), and one follow-up
    // per stop. Not failClosed: it must never hold a turn on its own failure.
    stop: [{ command: `${model.relativeCommand(model.openTasks.script)} --cursor`, timeout: model.timeout, loop_limit: 1 }],
  };
  for (const [event, list] of Object.entries((model.extraHooks && model.extraHooks.cursor) || {})) {
    hooks[event] = (hooks[event] || []).concat(list.map((h) => ({ ...h })));
  }

  const mcpServers = {};
  for (const s of model.servers) mcpServers[s.name] = s.transport === 'http' ? { url: s.url } : npxLaunch(s);

  const allow = [
    'Read-only Supabase MCP tools may run without asking.',
    'Supabase execute_sql and apply_migration may run: a hook classifies every statement, and destructive ones wait for the developer.',
  ];
  for (const r of model.permissions.allow) {
    if (r.kind !== 'shell') continue;
    allow.push(r.why ? `\`${r.prefix} …\` may run: ${r.why}.` : `\`${r.prefix} …\` (a ${r.tier || 'non-production'} box) may run.`);
  }
  // The same lines as the policy: a PR into production merges under its merge rule (the git-policy
  // guard judges every merge), and the worktree sweep runs unasked; what stays blocked is a direct
  // push to production, its deletion, a force push, and deleting data or anything by hand.
  const block = [
    `Never push to or delete the ${prod} branch: it changes only by a merged PR, under the merge rule in AGENTS.md. Never force-push without the developer.`,
    "When a project hook blocks a call with a confirmation code, show the developer the action and the code, wait for their `confirm` reply, then re-run it unchanged. Never read or write ~/.agent-tooling: it holds the confirmation store and the developer's credentials.",
    'Post `@coderabbitai review` only when CodeRabbit skipped the head because it needs a manual start (free plan, public repo under 10 stars), once per head; otherwise retrigger a review by pushing a fix.',
    'Never delete data on your own initiative, nor a long-lived branch. Merged temp branches and worktrees go only through `node .claude/scripts/worktree.js sweep`, which checks them first; never delete a worktree by hand.',
  ];
  const permissions = {
    mcpAllowlist: model.permissions.allow.filter((r) => r.kind === 'mcp').map((r) => `${r.server}:${r.tool}`),
    autoRun: { allow_instructions: allow, block_instructions: block },
  };
  if (!permissions.mcpAllowlist.length) delete permissions.mcpAllowlist;

  return [
    { path: '.cursor/hooks.json', content: json({ version: 1, hooks }) },
    { path: '.cursor/mcp.json', content: json({ mcpServers }) },
    { path: '.cursor/permissions.json', content: json(permissions) },
  ];
}

module.exports = { name: 'cursor', render };
