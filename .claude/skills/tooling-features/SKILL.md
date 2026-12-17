---
name: tooling-features
description: Show and change which tooling features this person has ticked (git config --global agent.features), the checklist of eight (task wrap-up, context autopilot, cloud helper, Jira tracking, hands-off shipping, parallel runs, grill before planning, lean-code rules). Use when the person says "change my tooling features", "which features do I have on", "turn off the task list", "stop merging on your own", or asks what the tooling does for them, and at a first session when the setting is unset.
---

# Tooling features

Each person picks which of the toolkit's features they want; the safety guards and the shared
conventions in AGENTS.md apply to everyone whatever is ticked. A feature left off means the agent
behaves as it normally would: with `ship` off it still opens a PR when asked, it just never starts
one on its own.

## Show

Run `node .claude/hooks/lib/features.js`. It prints the setting as written (or "unset") and the
eight rows, each with its key, what it does, and `[x]` when ticked. Show the rows to the person in
plain words, not the raw output.

## Change

1. Ask what they want on, in one message: the rows numbered, the ones ticked now marked. At a first
   session (the setting unset), suggest Context autopilot and Lean-code rules, and nothing else.
2. Save their answer as the keys, separated by commas:

   ```
   git config --global agent.features tasks,jira,autopilot
   ```

   `all` ticks every feature, and `none` ticks none (it also stops the first-session checklist). The
   setting is the person's own, in their global git config: it reaches every repo and every session
   on this machine, and nothing in the repo changes.
3. Confirm in one line what is on now. A change takes effect at once for the hooks (the stop check,
   the Jira reminders, the context autopilot) and for AGENTS.md's "Only with `<key>` ticked" sections;
   in Claude Code, the next session's start names the new set.

Never tick a feature the person did not ask for, and never change the setting on your own.

## Personal settings are separate

The features say what the agent does on its own. A person's own taste and habits (their writing
style, the models they like) go in their personal settings, not here: `~/.claude/CLAUDE.md` for
Claude Code (loaded in every session and every repo), Cursor's User Rules, or Grok's user
instructions. `node .agent-tooling/sync.js doctor` says whether Claude Code's one
exists.
