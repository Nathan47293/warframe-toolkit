#!/usr/bin/env node
// The tooling features this person ticked: `git config --global agent.features`, a list of keys
// separated by commas or spaces, in any case. `all` ticks every key; `none`, an unset value or a git
// that cannot be run ticks none. A key the list does not know is ignored. The safety guards never
// read it: they run for everyone. Vendored by Marshal's sync.js.
//
// ROWS is the checklist each person answers at their first session (the session-start hook shows it
// when the setting is unset, and the tooling-features skill changes it): its key, its name, what the
// agent does on its own when it is ticked, and whether it is suggested. Run directly, it prints the
// checklist with this person's ticks:
//   node .claude/hooks/lib/features.js

'use strict';

const { execFileSync } = require('node:child_process');

const ROWS = [
  ['tasks', 'Task wrap-up', 'every reply ends with this session\'s open tasks in three groups (In progress, Waiting on you, Waiting on others); a check holds the reply when a task is neither moving nor marked "Waiting:"'],
  ['autopilot', 'Context autopilot', 'before a long conversation is compacted, saves a handoff note and picks up from it after', true],
  ['cloud', 'Cloud helper', 'the laptop hands work to one cloud session while you are away; it reports back on the PR and the laptop merges'],
  ['jira', 'Jira tracking', 'asks "Track it in Jira?" for each new task; on yes, creates the issue, and at every reply checks the session\'s tracked issues against what happened (comments, moves, Done when merged)'],
  ['ship', 'Hands-off shipping', 'commits, pushes, opens the PR, runs the review-bot loop and merges once everything is green (unticked: pushes and opens PRs only when you say so, and you merge)'],
  ['parallel', 'Parallel runs', 'several tasks at once, each in its own worktree, one approval for the run'],
  ['grill', 'Grill before planning', 'complex tasks get a one-question-at-a-time interview before the plan'],
  ['lean', 'Lean-code rules', '"minimal diff, no speculative code" style rules in every session', true],
].map(([key, name, does, suggested = false]) => ({ key, name, does, suggested }));
const KEYS = ROWS.map((r) => r.key);

// The keys a value ticks.
function parse(value) {
  const words = String(value || '').toLowerCase().split(/[\s,]+/);
  return new Set(words.includes('all') ? KEYS : KEYS.filter((k) => words.includes(k)));
}

// The setting as written ('' when it is set to nothing), or null when it is unset or git cannot be
// run. Read with the caller's environment (a test points GIT_CONFIG_GLOBAL at its own file).
function raw(env = process.env) {
  try {
    return execFileSync('git', ['config', '--global', '--get', 'agent.features'], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
  } catch {
    return null;
  }
}

// The keys the person ticked.
const features = (env = process.env) => parse(raw(env));

// The checklist, one numbered row per feature: with `on`, each row is marked ticked or not; without,
// the suggested ones say so.
function checklist(on = null) {
  return ROWS.map((r, i) => `${i + 1}. ${on ? (on.has(r.key) ? '[x] ' : '[ ] ') : ''}${r.name} (\`${r.key}\`): ${r.does}${!on && r.suggested ? ' (suggested)' : ''}`).join('\n');
}

// The names of the ticked features, in checklist order.
const names = (on) => ROWS.filter((r) => on.has(r.key)).map((r) => r.name);

module.exports = { KEYS, ROWS, parse, raw, features, checklist, names };

if (require.main === module) {
  const value = raw();
  process.stdout.write(`Tooling features (git config --global agent.features: ${value === null ? 'unset' : `"${value}"`}):\n${checklist(parse(value))}\n`);
}
