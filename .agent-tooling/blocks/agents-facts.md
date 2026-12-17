<!-- # The "Repo facts for agents" block in each repo's AGENTS.md, rendered by lib/workflow.js; same syntax as workflow.md. -->
## Repo facts for agents

> Rendered by Marshal from `.agent-tooling/repo.json`: edit that file and run
> `node .agent-tooling/sync.js render`.

<!-- if:twoTier -->
- **Branches:** production is `{{production}}`; the integration branch is `{{integration}}`. Work opens
  its PRs into `{{integration}}` (from a run's combined branch, `wt/<run>/pr`, by default);
  `{{integration}}` is promoted to `{{production}}` by a PR, and brought back level by a back-merge.
<!-- endif -->
<!-- if:!twoTier -->
- **Branches:** production is `{{production}}`, and every PR targets it. There is no integration branch;
  the agent merges each PR once it is ready, under the merge rule above.
<!-- endif -->
- **Temp branch prefixes** (short-lived, deletable once merged): {{tempPrefixes}}.
- **Required CI** before a merge: {{requiredChecks}}.
<!-- if:hasJira -->
- **Jira:** project `{{jiraKey}}`, through the Atlassian MCP server; bugs go through the `bug-workflow`
  skill.
<!-- if:hasOnHold -->
  On-hold status `{{onHoldStatus}}`: only people move an issue there (Tasks, On hold).
<!-- endif -->
<!-- if:hasEpics -->
- **Jira epics:** every new task or story sits under one of {{jiraEpics}} and joins the active
  sprint, and every new issue is assigned (the `jira` skill; a guard on the create call checks it).
  Small work is one task with no subtasks; several pieces of work on one product are subtasks of one
  parent task for that product.
<!-- endif -->
<!-- endif -->
- **MCP servers:** {{mcpServers}}.
<!-- if:hasEc2 -->
- **EC2 targets** ({{region}}): {{ec2Aliases}}.
<!-- endif -->
<!-- if:hasSecrets -->
- **Secrets:** fetched from where they live when a task needs one, never from a `.env`:
{{secrets}}
<!-- endif -->
<!-- if:hasScripts -->
- **Ready-made scripts** (pre-approved (Cursor: steered), so no permission prompt should stop them):
{{scripts}}
<!-- endif -->
- **Checks and the delivery steps:** `.claude/workflow.md`.
