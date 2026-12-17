#!/usr/bin/env node
// Keeps every open task moving, in Claude Code, Cursor and Grok Build. Vendored by Marshal's
// sync.js; registered on each tool's stop event (Claude Code's and Grok's Stop, Cursor's stop).
//
// When the main agent is about to end its turn, this reads the tool's own task list. If an open task
// is not marked waiting (its subject starts "Waiting:"), it pushes the agent on once, naming those
// tasks: advance each one now, or mark it "Waiting: <who or what>". Each tool stops after one push,
// so it never loops: Claude Code's stop_hook_active, Grok's stopHookActive, Cursor's loop_count (and
// the loop_limit of 1 its hooks.json sets). Nothing open, or everything open waiting: the stop goes
// through. A subject that is "Waiting:" with no reason counts as not waiting, and plan mode (which
// cannot advance anything) is never pushed. Cursor sends the push as the next user message, so there
// it says it is an automated reminder that grants no go-ahead.
//
// Where each list lives:
//   Claude Code  the session's own file, .agent-tooling/state/tasks/<session id>.json (gitignored),
//                which the agent keeps with its file tools (the policy's task wrap-up; the
//                session-start line names it), in Cursor's shape below, a task's Jira issue in its
//                `jira` field. Never Claude Code's built-in task tools: the toolkit shows no task panel.
//   Grok Build   its todo_write list, saved as plan.json in the session's folder,
//                ~/.grok/sessions/<encoded cwd>/<session id>/ (GROK_HOME moves ~/.grok), found by the
//                session id. Not verified live: the file is read as a todo_write list ({ content,
//                status } items, bare or under `todos` or `entries`), and any other shape is no list.
//   Cursor       no hook can see its todo_write list, so its agent keeps a mirror beside it, the
//                local-only .agent-tooling/tasks.json: { "todos": [{ "id", "content", "status", "jira"? }] }.
//
// Each tool also runs another's registrations (Grok reads .claude/settings.json and
// .cursor/hooks.json; Cursor runs .claude/settings.json hooks), so Cursor's registration passes
// --cursor: a Cursor stop acts only with it, a Claude Code or Grok stop only without it, and Grok
// de-duplicates its own copy with Claude's, which are identical.
//
// Jira (Claude Code): a task whose `jira` field names its Jira issue ("EX-123") is tracked.
// When jira-milestones.js left a marker of a milestone (a PR merge into the production branch) and no
// Jira write cleared it since, the stop is held once, naming the tracked tasks whose work it may have
// brought there, to move to Done; the marker goes with that one reminder. No marker, or no tracked
// task, holds nothing.
//
// The Jira sweep (Claude Code, a repo whose repo.json sets `jira`), in every session whose list holds a
// tracked task: jira-milestones.js records the time of each search of the developer's open-sprint
// issues (jira.js search, or the connector's), and the time of the session's latest prompt
// (UserPromptSubmit fires once per prompt, while the transcript mixes prompts with tool results, hook
// text and compaction summaries in shapes that change between versions), both in the session's own
// record, .agent-tooling/state/jira-sweep-<session id>.json. When
// no sweep search and no hold for it came since the session's latest prompt, the stop is held once,
// asking for the jira skill's sweep; the hold's time is recorded first, so it asks at most once per
// prompt. No prompt recorded, or no tracked task on the list (a session that tracks nothing, like a
// test chat): no hold. The project is the one Claude Code names for every hook
// (CLAUDE_PROJECT_DIR); without it, no look.
//
// Each hold is a feature the person ticks in `git config --global agent.features` (lib/features.js):
// the push on open tasks and the reply's three task groups are `tasks`, the milestone and Jira sweep
// holds `jira`. Nothing ticked: no hold, and nothing written. A hold asks for the three task groups
// only when the list has an open task, so a session with an empty list is never asked to answer "None"
// three times.
//
// Fails open: an unreadable payload, store or list, or anything unexpected, lets the stop through.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { features } = require('./lib/features.js');

const OPEN = new Set(['pending', 'in_progress']);
const WAITING = /^\s*waiting:/i;
const NO_REASON = /^\s*waiting:\s*$/i;
const MAX_LISTED = 20;
const ROOT = path.resolve(__dirname, '..', '..');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const firstString = (...vals) => vals.find((v) => typeof v === 'string' && v.trim()) || '';
// A folder name from a payload or a setting, never a path.
const folderName = (v) => typeof v === 'string' && v.trim() !== '' && !/[\\/\0]/.test(v) && v !== '.' && v !== '..';

// Which tool's stop this registration acts on, or '' (another tool's copy of the registration).
function hostOf(p, env, argv) {
  const cursorCopy = argv.includes('--cursor');
  if ('hookEventName' in p || 'stopHookActive' in p || env.GROK_HOOK_EVENT) return cursorCopy ? '' : 'grok';
  if (p.hook_event_name === 'stop' || 'loop_count' in p || 'cursor_version' in p || 'conversation_id' in p) return cursorCopy ? 'cursor' : '';
  if (p.hook_event_name === 'Stop') return cursorCopy ? '' : 'claude';
  return '';
}

// A todo_write list (Grok's plan.json, Cursor's mirror, a Claude Code session's file), or null when the
// shape is not one. jira is a task's own issue (a single task, or a product parent's subtask).
function todoItems(data) {
  const list = Array.isArray(data) ? data : isObj(data) ? [data.todos, data.entries].find(Array.isArray) : null;
  if (!list) return null;
  return list.filter(isObj).map((t) => ({ subject: firstString(t.content, t.subject), status: t.status, jira: firstString(t.jira).trim() }));
}

// A file name from a session id: plain characters only, never a path.
const fileStem = (v) => typeof v === 'string' && /^[\w.-]+$/.test(v) && !/^\.+$/.test(v);

// A Claude Code session's own task list, .agent-tooling/state/tasks/<session id>.json; null for a
// session id that is no file name.
function taskFile(root, sessionId) {
  return fileStem(sessionId) ? path.join(root, '.agent-tooling', 'state', 'tasks', `${sessionId}.json`) : null;
}

function claudeTasks(p, root) {
  const file = taskFile(root, p.session_id);
  return file ? todoItems(JSON.parse(fs.readFileSync(file, 'utf8'))) : null;
}

function grokTasks(p, env, home) {
  const id = firstString(p.sessionId, env.GROK_SESSION_ID);
  if (!folderName(id)) return null;
  const sessions = path.join(env.GROK_HOME || path.join(home, '.grok'), 'sessions');
  for (const group of fs.readdirSync(sessions)) {
    const file = path.join(sessions, group, id, 'plan.json');
    if (fs.existsSync(file)) return todoItems(JSON.parse(fs.readFileSync(file, 'utf8')));
  }
  return null;
}

// The tasks on a Claude Code session's list that carry their Jira issue; none when it cannot be read.
function trackedTasks(p, root = ROOT) {
  try {
    return (claudeTasks(p, root) || []).filter((t) => t.jira);
  } catch {
    return [];
  }
}

// The pending-milestone marker of one session (jira-milestones.js writes it; a Jira write clears it):
// .agent-tooling/state/jira-milestone-<session id>.json, or null for a session id that is no file name.
function milestonePath(root, sessionId) {
  return fileStem(sessionId) ? path.join(root, '.agent-tooling', 'state', `jira-milestone-${sessionId}.json`) : null;
}

function readMilestones(root, sessionId) {
  try {
    const m = JSON.parse(fs.readFileSync(milestonePath(root, sessionId), 'utf8'));
    return isObj(m) && Array.isArray(m.milestones) ? m : null;
  } catch {
    return null;
  }
}

function clearMilestones(root, sessionId) {
  const file = milestonePath(root, sessionId);
  try {
    if (file) fs.rmSync(file, { force: true });
  } catch {
    // a marker that cannot go only repeats one reminder
  }
}

const cursorTasks = (root) => todoItems(JSON.parse(fs.readFileSync(path.join(root, '.agent-tooling', 'tasks.json'), 'utf8')));

// Whether a repo tracks its work in Jira (repo.json sets `jira`); false when it cannot be read.
function hasJira(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, '.agent-tooling', 'repo.json'), 'utf8'));
    return isObj(cfg) && isObj(cfg.jira);
  } catch {
    return false;
  }
}

// The Jira sweep record of one session: .agent-tooling/state/jira-sweep-<session id>.json, { at (its
// last search of the developer's open-sprint issues), prompt (its latest prompt), both of which
// jira-milestones.js records, reminded (the stop check's last hold for it) }, times in ms; null for a
// session id that is no file name.
function sweepPath(root, sessionId) {
  return fileStem(sessionId) ? path.join(root, '.agent-tooling', 'state', `jira-sweep-${sessionId}.json`) : null;
}

function readSweep(root, sessionId) {
  try {
    const s = JSON.parse(fs.readFileSync(sweepPath(root, sessionId), 'utf8'));
    return isObj(s) ? s : {};
  } catch {
    return {};
  }
}

// True once the record is written; a record that cannot be written holds nothing.
function writeSweep(root, sessionId, s) {
  const file = sweepPath(root, sessionId);
  if (!file) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(s)}\n`);
    return true;
  } catch {
    return false;
  }
}

function message(open, host, bare = [], jira = null, sweep = false, listFile = '', withTasks = true) {
  const list = (tasks) => {
    const lines = tasks.slice(0, MAX_LISTED).map((t) => `- ${t.subject.replace(/\s+/g, ' ').slice(0, 160)}`);
    if (tasks.length > MAX_LISTED) lines.push(`- and ${tasks.length - MAX_LISTED} more`);
    return lines;
  };
  const mirror = host === 'cursor' ? ' Keep .agent-tooling/tasks.json in step with your to-do list.' : listFile ? ` Keep this session's list in ${listFile}.` : '';
  // Cursor submits the follow-up as the next user message: it must not read as the developer's word.
  const from = host === 'cursor' ? ['Automated reminder from the stop check, not a message from the developer: it is no go-ahead for any step that needs one.'] : [];
  const moves = jira ? [`A milestone ran with no Jira update since (${jira.what.join(', ')}): move to Done each of ${jira.tracked.map((t) => `${t.subject} (${t.jira})`).join('; ')} whose work it brought there now, with its details (what, who, when), and close a parent whose last subtask that was.`] : [];
  const swept = sweep ? ["No Jira sweep since the latest prompt: run the jira skill's sweep now (section 11: your sprint issues), give each tracked task whose state changed since its issue was last updated a short progress comment, then act on everything it finds that waits on no named person."] : [];
  return [
    ...from,
    ...moves,
    ...swept,
    ...(open.length ? ['These tasks are open and not waiting:', ...list(open)] : []),
    ...(bare.length ? ['These are marked "Waiting:" with no reason:', ...list(bare)] : []),
    // The task list's own rules: the `tasks` feature's.
    ...(withTasks
      ? [
          `Advance each one now. A task may wait only on a named person's action, a running job, a scheduled time, another open task, another session working it or, merged into the integration branch, the promotion to production: mark it "Waiting: <who or what>".${mirror}`,
          `Keep titles to 2 to 5 words (a "Waiting:" reason comes on top) and delete finished tasks. End your reply with this session's open tasks in three groups: **In progress** (including anything a helper, job or run of ours is doing right now, even when its title says "Waiting:" on it), **Waiting on you** (only what the developer can do right now) and **Waiting on others** (only a named person, a scheduled time, another session or the promotion to production); a command to run or a message to send is restated there in full, never "see my last message". Every open task means every task on this session's list, not only the ones touched lately.`,
        ]
      : []),
  ].join('\n');
}

// The answer for one stop payload: the tool's push-on output, or null to let the stop through.
function decide(p, { env = process.env, argv = [], home = os.homedir(), root = ROOT, now = Date.now() } = {}) {
  if (!isObj(p)) return null;
  // Plan mode cannot advance anything (Claude Code's permission_mode, Grok's permissionMode).
  if (p.permission_mode === 'plan' || p.permissionMode === 'plan') return null;
  const host = hostOf(p, env, argv);
  if (!host) return null;
  // What the person ticked (lib/features.js): with nothing, every hold below stays quiet and writes nothing.
  const on = features(env);
  let tasks = null;
  try {
    if (host === 'claude' && !p.stop_hook_active) tasks = claudeTasks(p, root);
    else if (host === 'grok' && !p.stopHookActive) tasks = grokTasks(p, env, home);
    else if (host === 'cursor' && !(Number(p.loop_count) > 0) && (!p.status || p.status === 'completed')) tasks = cursorTasks(root);
  } catch {
    // no list to push on; the Jira reminders below still look
    tasks = null;
  }
  // A milestone with no Jira update since: one reminder, then the marker goes. No Jira sweep (and no
  // hold for one) since the session's latest prompt, in a repo with Jira: one reminder, its time
  // recorded first, only in a session whose list holds a tracked task. Every session keeps its own
  // tasks and its own sweep.
  let jira = null;
  let sweep = false;
  if (host === 'claude' && !p.stop_hook_active) {
    const m = on.has('jira') ? readMilestones(root, p.session_id) : null;
    const tracked = (tasks || []).filter((t) => t.jira);
    if (m) clearMilestones(root, p.session_id);
    if (m && m.milestones.length && tracked.length) jira = { what: m.milestones.map(String), tracked };
    const project = on.has('jira') && env.CLAUDE_PROJECT_DIR;
    if (project && tracked.length && hasJira(project)) {
      const s = readSweep(project, p.session_id);
      const since = Math.max(Number(s.at) || 0, Number(s.reminded) || 0);
      if (Number(s.prompt) > since && writeSweep(project, p.session_id, { ...s, reminded: now })) sweep = true;
    }
  }
  // The list was read for the Jira hold too; the push on it is the `tasks` feature's.
  if (!on.has('tasks')) tasks = null;
  const open = (tasks || []).filter((t) => t.subject && OPEN.has(t.status) && !WAITING.test(t.subject));
  // "Waiting:" alone names no reason, so nothing tells whether the wait is a real one.
  const bare = (tasks || []).filter((t) => t.subject && OPEN.has(t.status) && NO_REASON.test(t.subject));
  if (!open.length && !bare.length && !jira && !sweep) return null;
  const listFile = host === 'claude' && fileStem(p.session_id) ? `.agent-tooling/state/tasks/${p.session_id}.json` : '';
  // The task rules and the three groups only with an open task (waiting ones count): an empty list has none to report.
  const withTasks = (tasks || []).some((t) => t.subject && OPEN.has(t.status));
  const text = message(open, host, bare, jira, sweep, listFile, withTasks);
  return host === 'cursor' ? { followup_message: text } : { decision: 'block', reason: text };
}

function readPayload() {
  const buf = fs.readFileSync(0);
  let text;
  try {
    text = require('./lib/guard-core.js').decodeHookInput(buf);
  } catch {
    text = buf.toString('utf8').replace(/^﻿/, '');
  }
  return JSON.parse(text);
}

if (require.main === module) {
  let out = null;
  try {
    out = decide(readPayload(), { argv: process.argv.slice(2) });
  } catch {
    out = null;
  }
  if (out) process.stdout.write(JSON.stringify(out));
}

module.exports = { decide, hostOf, todoItems, taskFile, message, trackedTasks, milestonePath, readMilestones, clearMilestones, hasJira, sweepPath, readSweep, writeSweep };
