#!/usr/bin/env node
// The session-start line (Claude Code): as a session starts, resumes, is cleared or is forked, it tells
// the agent which tooling features this person ticked, in a line or two of context. Vendored by
// Marshal's sync.js; registered on Claude Code's SessionStart (startup, resume, clear and fork) only.
//
//   - The features (lib/features.js, `git config --global agent.features`): unset, the agent is told
//     to show the person the checklist in its first reply (the eight rows, with the suggested ticks)
//     and save their answer; set, one short line names the features that are on.
//   - With `tasks` ticked, where this session keeps its task list: .agent-tooling/state/tasks/<session
//     id>.json (gitignored), which the stop check reads. With `jira` ticked and not `tasks`, the same
//     file for the Jira-tracked tasks alone, whose keys the milestone hook reads.
//   - A cloud session is a short helper the developer's laptop session starts: its line tells it so. It
//     takes the developer's git identity from the cloud environment's variables (applyIdentity) and
//     moves its clean, fresh main checkout to the integration branch (checkoutIntegration). Its rules
//     are in the brief the laptop gave it (.claude/templates/cloud-helper-brief.md). No checklist
//     there: a cloud VM keeps no person's settings.
//
// Nothing for a compaction (the context autopilot owns that start), and nothing under Cursor or Grok,
// which also run Claude Code's hooks. Never blocks: any error prints nothing.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isClaudeCode } = require('./context-autopilot.js');
const { isCloud } = require('./lib/guard-core.js');
const feat = require('./lib/features.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SOURCES = new Set(['startup', 'resume', 'clear', 'fork']);
// The hook has 30 s: the integration branch's fetch gets at most this, so the context is always written.
const FETCH_MS = 8000;
const ANTHROPIC = /@anthropic\.com$/i;
const sessionName = (v) => typeof v === 'string' && /^[\w-]+$/.test(v);

// git in `cwd`, never prompting; the repo-local variables a hook may inherit are dropped.
function makeGit(env) {
  const e = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  for (const k of Object.keys(e)) if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|COMMON_DIR|NAMESPACE|PREFIX)$/i.test(k)) delete e[k];
  return (cwd, args, timeout = 5000) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: e }).replace(/\s+$/, '');
}
const attempt = (fn) => {
  try {
    return fn();
  } catch {
    return null;
  }
};

// A cloud session has no git identity of its own (Anthropic's noreply address): it takes the developer's
// from the cloud environment's AGENT_TOOLING_GIT_NAME and AGENT_TOOLING_GIT_EMAIL. Never an Anthropic
// address. Returns the email set, or '' (also when a write failed, or git does not then report it).
function applyIdentity(root, { env = process.env, git = makeGit(env) } = {}) {
  const id = { name: env.AGENT_TOOLING_GIT_NAME, email: env.AGENT_TOOLING_GIT_EMAIL };
  if (!id.email || ANTHROPIC.test(id.email)) return '';
  let ok = true;
  const set = (scope, key, value) => {
    if (attempt(() => git(root, ['config', scope, key, value])) === null) ok = false;
  };
  if (id.name) set('--global', 'user.name', id.name);
  set('--global', 'user.email', id.email);
  // A repo-local identity outranks the global one: replace it too when there is one.
  if (attempt(() => git(root, ['config', '--local', 'user.email']))) {
    set('--local', 'user.email', id.email);
    if (id.name) set('--local', 'user.name', id.name);
  }
  if (!ok || (attempt(() => git(root, ['config', 'user.email'])) || '').toLowerCase() !== id.email.toLowerCase()) return '';
  const have = new Set((attempt(() => git(root, ['config', '--global', '--get-all', 'agent.identity'])) || '').split(/\r?\n/).map((s) => s.trim().toLowerCase()));
  if (!have.has(id.email.toLowerCase())) attempt(() => git(root, ['config', '--global', '--add', 'agent.identity', id.email]));
  return id.email;
}

// A cloud helper's clone arrives on a fresh branch cut from production (claude/<name>), while work
// starts from the integration branch. So the main checkout moves to the integration branch at origin's
// tip, but only when it is clean and its branch holds no commit of its own (nor a local integration
// branch one origin lacks): the session's own branch is never rewritten. A line of context, or ''.
function checkoutIntegration(root, env) {
  let cfg;
  try {
    cfg = JSON.parse(fs.readFileSync(path.join(root, '.agent-tooling', 'repo.json'), 'utf8'));
  } catch {
    return '';
  }
  const integration = cfg && cfg.branches && typeof cfg.branches.integration === 'string' ? cfg.branches.integration : '';
  const production = (cfg && cfg.branches && cfg.branches.production) || 'main';
  if (!integration) return '';
  const at = (args, timeout = 20000) => {
    try {
      return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...env, GIT_TERMINAL_PROMPT: '0' } }).trim();
    } catch {
      return null;
    }
  };
  const branch = at(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === integration) return '';
  if (at(['fetch', '--quiet', 'origin', `+refs/heads/${integration}:refs/remotes/origin/${integration}`], FETCH_MS) === null) return `[branch] Could not fetch ${integration} from origin, so this checkout stays on ${branch}: branch new work from origin/${integration} once it can be fetched.`;
  const clean = at(['status', '--porcelain']) === '';
  const own = at(['rev-list', '--count', `origin/${production}..HEAD`]);
  const local = at(['rev-parse', '--verify', '--quiet', `refs/heads/${integration}`]);
  const localAhead = local ? at(['rev-list', '--count', `origin/${integration}..refs/heads/${integration}`]) : '0';
  if (!clean || own !== '0' || localAhead !== '0') return `[branch] This checkout stays on ${branch} (it has changes or commits of its own): branch new work from origin/${integration}.`;
  if (at(['checkout', '--quiet', '-B', integration, `origin/${integration}`]) === null) return `[branch] Could not check out ${integration}, so this checkout stays on ${branch}: branch new work from origin/${integration}.`;
  return `[branch] This cloud helper's clone came on ${branch}; the main checkout is now on ${integration} at origin's tip, where work starts (${branch} is left as it was).`;
}

// A cloud helper's start: a line saying what it is, its identity and its branch.
function decideCloud(p, { env, root }) {
  let email = '';
  try {
    email = applyIdentity(root, { env });
  } catch {
    email = '';
  }
  const extra = [
    "[session] This is a cloud helper session: the developer's laptop session started it while the developer is away. Work only on the brief the laptop gave you (its shape is .claude/templates/cloud-helper-brief.md), on this session's own tasks, with no work picked up from memory notes or another session. Never touch Jira, chat, email or the servers (EC2), and never merge. Say so in one line of your first reply.",
    email
      ? `[identity] Commits in this cloud session are authored as the developer (${email}), from the cloud environment's AGENT_TOOLING_GIT_NAME and AGENT_TOOLING_GIT_EMAIL: never as Anthropic.`
      : env.AGENT_TOOLING_GIT_EMAIL && !ANTHROPIC.test(env.AGENT_TOOLING_GIT_EMAIL)
      ? `[identity] The developer identity (${env.AGENT_TOOLING_GIT_EMAIL}, from AGENT_TOOLING_GIT_EMAIL) could not be set in git config, so git may still commit as Anthropic's noreply address, which the merge guard refuses. Commit nothing until \`git config user.email\` shows the developer's address: \`git config --show-origin --get user.email\` names the file that sets it now; fix it there (a repo-local value outranks the global one, so replace or remove a repo-local override, after clearing whatever blocked the write, such as a stale config.lock), then check again.`
      : "[identity] No developer identity could be set (no AGENT_TOOLING_GIT_NAME / AGENT_TOOLING_GIT_EMAIL in the cloud environment), so git would commit as Anthropic's noreply address, which the merge guard refuses. Commit nothing until it is fixed: give the developer the one step, add AGENT_TOOLING_GIT_NAME and AGENT_TOOLING_GIT_EMAIL to this cloud environment's variables (claude.ai/code, the environment's settings), then start a new session.",
  ];
  // Only as the session starts or resumes: a /clear or a fork mid-session may sit on a pushed work
  // branch that the checks would take for a fresh clone.
  if (p.source === 'startup' || p.source === 'resume') {
    try {
      const moved = checkoutIntegration(root, env);
      if (moved) extra.push(moved);
    } catch {
      // the checkout stays as it is
    }
  }
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: extra.join('\n\n') } };
}

// The features line for the setting's value (null: unset): the checklist to show, else the features on.
function featuresLine(value) {
  if (value === null) {
    return `[features] This person has not picked their tooling features yet (\`git config --global agent.features\` is unset), so none is on. In your first reply, before anything else, show them this checklist in plain words, with the suggested ticks, and ask which they want:\n${feat.checklist()}\nSave their answer with \`git config --global agent.features <keys, comma-separated>\` (\`all\` for every one, \`none\` for none), tell them "change my tooling features" changes it any time, then carry on with what they asked.`;
  }
  const on = feat.names(feat.parse(value));
  return on.length
    ? `[features] Tooling features on (\`git config --global agent.features\`): ${on.join(', ')}. AGENTS.md's sections for the features left off do not apply; "change my tooling features" changes them.`
    : '[features] No tooling features are on (`git config --global agent.features`): only the parts of AGENTS.md for everyone apply; "change my tooling features" changes that.';
}

function decide(p, { env = process.env, root = ROOT } = {}) {
  if (!isClaudeCode(p, env) || p.hook_event_name !== 'SessionStart' || !SOURCES.has(p.source) || !sessionName(p.session_id)) return null;
  if (isCloud(env)) return decideCloud(p, { env, root });
  // One git read (about 90 ms) for both lines.
  const value = feat.raw(env);
  const lines = [featuresLine(value)];
  const on = value === null ? new Set() : feat.parse(value);
  const file = `\`.agent-tooling/state/tasks/${p.session_id}.json\``;
  if (on.has('tasks')) lines.push(`[tasks] This session's task list is ${file} (AGENTS.md, task wrap-up): keep it there with your file tools, never Claude Code's built-in task tools.`);
  // Jira without the task list: the same file holds the tracked tasks alone, where the milestone hook reads their keys.
  else if (on.has('jira')) lines.push(`[jira] Keep this session's Jira-tracked tasks in ${file} (\`{ "todos": [{ "id", "content", "status", "jira" }] }\`) with your file tools: the milestone hook reads their issue keys there.`);
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n\n') } };
}

function main() {
  try {
    const text = fs.readFileSync(0, 'utf8');
    const out = decide(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // never block or fail a session
  }
}

if (require.main === module) main();

module.exports = { decide, featuresLine, applyIdentity, checkoutIntegration, FETCH_MS };
