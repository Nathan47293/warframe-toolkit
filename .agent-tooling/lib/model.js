'use strict';
// The tool-neutral model every adapter renders from: which MCP servers, which guards on which
// events, and which actions are auto-approved or need a confirmation. Adapters only translate this
// into each tool's own spelling; no adapter decides policy.

const { scriptPrefix, askPrefixes } = require('./config.js');

// The Claude-style handler command. Claude Code sets CLAUDE_PROJECT_DIR for every hook, and Grok
// sets it too ("a Claude Code-compatible alias for GROK_WORKSPACE_ROOT, set for every hook"), so
// the same string serves both, which also lets Grok de-duplicate the two registrations it reads.
const projectCommand = (script) => `node "\${CLAUDE_PROJECT_DIR}/${script}"`;
// Cursor runs hooks from the project root and documents relative commands.
const relativeCommand = (script) => `node ${script}`;

function buildModel(cfg, { catalog, supabaseTools }) {
  const servers = cfg.mcp.servers.map((name) => ({ name, ...catalog.mcpServers[name] }));
  const allow = [];
  const ask = [];
  if (cfg.mcp.servers.includes('supabase')) {
    // Read-only tools, plus the tools that carry SQL (the two SQL tools, and a notebook that saves it):
    // those run unasked and every call meets the SQL guard. The infrastructure tools are never
    // pre-approved, and the guard asks on them regardless.
    for (const tool of [...supabaseTools.READ_ONLY, ...supabaseTools.SQL, ...(supabaseTools.NOTEBOOK || [])]) allow.push({ kind: 'mcp', server: 'supabase', tool, connectors: catalog.mcpServers.supabase.connectors || [] });
  }
  if (cfg.mcp.servers.includes('atlassian')) {
    // Jira's reads and its routine writes (a create, an edit, a transition, a comment) run unasked, so
    // the jira skill's moves stop at no prompt the developer has to scroll to: a "Track it in Jira?"
    // yes already covers them. The create guard still judges every
    // create, and the connector's generic executeDestructive (a delete among them) stays asked.
    // The same tools through a claude.ai connector (`connectors`: its server names in the terminal and in
    // a cloud session; the desktop app's per-install uuid cannot be listed) get the same rules in Claude
    // Code, so a cloud session's Jira calls and SQL calls stop at no prompt either.
    for (const tool of ['getJiraIssue', 'searchJiraIssuesUsingJql', 'getTransitionsForJiraIssue', 'listJiraIssueComments', 'atlassianUserInfo', 'getAccessibleAtlassianResources', 'createJiraIssue', 'editJiraIssue', 'transitionJiraIssue', 'addCommentToJiraIssue', 'addOrEditJiraIssueComment']) allow.push({ kind: 'mcp', server: 'atlassian', tool, connectors: catalog.mcpServers.atlassian.connectors || [] });
  }
  const targets = (cfg.ec2 && cfg.ec2.targets) || {};
  for (const [alias, t] of Object.entries(targets)) {
    if (t.tier !== 'prod') allow.push({ kind: 'shell', prefix: `node .claude/scripts/ssm-run.js ${alias}`, tier: t.tier });
  }
  // A read-only check on any box, production included. --read comes
  // before the target, so no prod ask rule (`ssm-run.js <prod alias>`) matches it, and the script refuses
  // anything but its fixed read-only forms before sending a thing.
  if (Object.keys(targets).length) allow.push({ kind: 'shell', prefix: 'node .claude/scripts/ssm-run.js --read', notGrok: true, why: 'it is a read-only check on any box (the script runs only its fixed list of read-only commands and refuses anything else before sending it)' }); // not under Grok: no guard there ties --read to the synced script
  // A production box, a raw SSM call, and a Jira delete (for good: Jira keeps no trash). The guards
  // ask too, for any spelling; these rules hold even where a hook's ask may not (Claude Code's
  // bypassPermissions). repo.json `scripts` may not overlap them (lib/config.js).
  for (const prefix of askPrefixes(cfg)) ask.push({ kind: 'shell', prefix });
  // jira.js's plain-text writes, the toolkit's path for every Jira write: unasked like the connector's
  // routine writes, since a "Track it in Jira?" yes covers them. The git-policy guard still judges each
  // one: a create as the Jira create guard judges an MCP create, and a subagent's handed back. Its
  // search is the path for reads (the sweep's included), which draws no connector card; the connector
  // stays for what a search cannot give.
  if (cfg.jira) {
    allow.push({ kind: 'shell', prefix: 'node .claude/scripts/jira.js search', why: "a read-only Jira search on the developer's own credentials, one plain line per issue" });
    for (const c of ['comment', 'move', 'create', 'edit']) allow.push({ kind: 'shell', prefix: `node .claude/scripts/jira.js ${c}`, why: `a routine Jira write (${c}) on the developer's own credentials, judged by the git-policy guard (a create as the Jira create guard judges one)` });
  }
  // The developer's own folder: the confirmation store and the Jira credentials, kept from the file
  // tools. Claude Code applies a Read rule to Read, Grep, Glob and @-mentions only, and an Edit rule
  // to the tools that write files (Edit, Write, NotebookEdit), so its adapter renders both.
  const deny = [{ kind: 'files', path: '~/.agent-tooling/**', why: "the developer's own folder: the confirmation store and the Jira credentials" }];
  // The PR routine runs on its own once a task is verified and ready, opening the PR and the merge
  // included (into production too, asking once where that deploys it), so no step may stop at a
  // permission prompt: the PR guard judges every `gh pr create`, the git-policy guard every push and
  // every merge, and each asks or denies where the rules say so. Committing is standing
  // authorization too (a commit stays local until it is pushed); without it, a background worker under
  // Cursor stalled on an approval nobody saw (live QA, 2026-10-09).
  allow.push(
    { kind: 'shell', prefix: 'git add', why: 'a commit stays local until it is pushed' },
    { kind: 'shell', prefix: 'git commit', why: 'a commit stays local until it is pushed' },
    { kind: 'shell', prefix: 'git push', why: 'the git-policy guard checks every push' },
    { kind: 'shell', prefix: 'gh pr create', why: 'the PR guard checks every PR it opens' },
    { kind: 'shell', prefix: 'gh pr merge', why: 'the git-policy guard checks every merge, and asks before one that deploys production' },
  );
  // The toolkit's own commands, and the PR reads the review loop makes every round, so routine work
  // stops at no prompt. The doctor writes nothing without --fix, which only adds read-only tools to
  // the developer's own Cursor allowlist (its one widening, to reads only), turns on core.longpaths on
  // Windows and sets the scout's and verifier's pinned lines (lib/doctor.js).
  allow.push(
    { kind: 'shell', prefix: 'node .agent-tooling/sync.js check', why: 'an offline drift check that writes nothing' },
    { kind: 'shell', prefix: 'node .agent-tooling/sync.js render', why: "it rewrites only the generated files, from the repo's own repo.json" },
    { kind: 'shell', prefix: 'node .agent-tooling/sync.js doctor', why: "it only reads this machine, unless --fix adds read-only tools to the Cursor allowlist, turns on git's core.longpaths on Windows or sets the scout's and verifier's pinned lines" },
    { kind: 'shell', prefix: 'node .claude/hooks/run-tests.js', why: "it runs the repo's own suites" },
    { kind: 'shell', prefix: 'node .claude/scripts/coderabbit-prompt.js', why: "the review loop's helper, which writes only its own state, the reply on a skipped finding and the resolving of review threads" },
    { kind: 'shell', prefix: 'node .claude/scripts/worktree.js', why: "an orchestrated run's worktrees: it removes only the worktrees it made and deletes only a short-lived branch whose work is provably merged, and its `land` pushes, with a lease, a run's combined branch or its task branches, each only at its verified head. The git-policy guard still denies a subagent every worktree.js command but `list` and `suite`" },
    { kind: 'shell', prefix: 'node .claude/hooks/lib/features.js', why: "it only prints the person's tooling features checklist, with what `git config --global agent.features` ticks" },
    { kind: 'shell', prefix: 'gh pr view', why: 'it only reads the PR' },
    { kind: 'shell', prefix: 'gh pr checks', why: "it only reads the PR's checks" },
    { kind: 'shell', prefix: 'gh pr list', why: 'it only reads the PRs' },
  );
  // The repo's own ready-made scripts (repo.json `scripts`), each by its command up to its first flag
  // or placeholder, which validation holds to a fixed repo file or script name: where no prompt can
  // show (the desktop app, a chat integration, auto mode), an unapproved one is refused.
  for (const s of cfg.scripts || []) allow.push({ kind: 'shell', prefix: scriptPrefix(s.command), why: `it is the repo's ready-made script "${s.name}"` });
  // Claude Code alone: the cloud's session tools (the claude-code-remote server, which no other tool
  // has), so one session can report to another (a cloud helper to the laptop's) and read where it
  // stands without the developer clicking "allow" each time. A message
  // reaches only the developer's own sessions, and the receiving session's guards still judge whatever it
  // then does. Starting, interrupting or archiving a session and the scheduled-task tools (send_later
  // included: a scheduled message could carry a live confirmation code back into the session) stay
  // asked; auto mode's classifier judges them in a cloud session.
  // The GitHub PR read, same yes: it only reads. A PR reply or a thread resolve is not pre-approved: it
  // would skip the checks coderabbit-prompt.js makes before either, which the merge guard's review gate
  // relies on.
  const claudeAllow = [
    ...['send_message', 'list_sessions', 'get_session', 'list_events', 'get_event'].map((tool) => ({ kind: 'mcp', server: 'claude-code-remote', tool })),
    { kind: 'mcp', server: 'github', tool: 'pull_request_read' },
  ];
  return {
    cfg,
    servers,
    timeout: catalog.guards.timeout,
    guards: catalog.guards.guards,
    cursorConfirm: catalog.guards.cursorConfirm,
    openTasks: catalog.guards.openTasks,
    claudeHooks: catalog.guards.claudeHooks || [],
    guardedMatcher: supabaseTools.GUARDED_MATCHER,
    permissions: { allow, ask, deny, claudeAllow },
    prodAliases: Object.entries(targets).filter(([, t]) => t.tier === 'prod').map(([a]) => a),
    extraHooks: cfg.hooks || {},
    projectCommand,
    relativeCommand,
  };
}

// The launcher for npx-packaged stdio servers, shared by every adapter.
const npxLaunch = (server) => ({ command: 'node', args: ['.claude/scripts/run-npx.js', ...server.npx] });

module.exports = { buildModel, projectCommand, relativeCommand, npxLaunch };
