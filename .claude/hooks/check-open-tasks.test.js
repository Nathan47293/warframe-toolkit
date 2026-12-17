#!/usr/bin/env node
// Tests for check-open-tasks.js: each tool's stop, read from its own task list (a Claude Code session's
// file in a throwaway repo, Grok's plan.json in a throwaway home, Cursor's mirror); the one push per
// stop; waiting and finished tasks left alone; another tool's copy of the registration staying silent;
// the Jira milestone and Jira sweep holds, once each (the sweep only in a session that tracks a task,
// the task groups only with an open task); failing open on anything it cannot read; and each hold only
// for the feature the person ticked (agent.features: nothing ticked, no hold and nothing written).
// Vendored by Marshal's sync.js; run directly or through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const hook = require('./check-open-tasks.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'open-tasks-'));
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
};
const reasonOf = (out) => (out && (out.reason || out.followup_message)) || '';
// The features ticked (agent.features), in a global git config of the test's own, never the developer's.
const ticked = (value) => {
  const file = path.join(tmp, `features-${value === null ? 'unset' : value.replace(/\W+/g, '-')}.gitconfig`);
  fs.writeFileSync(file, value === null ? '' : `[agent]\n\tfeatures = ${value}\n`);
  return { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' };
};
const ALL = ticked('all');
// Every case up to the features section runs with every feature ticked: the behaviour before features.
const decide = (p, opts = {}) => hook.decide(p, { ...opts, env: { ...(opts.env || process.env), ...ALL } });

try {
  // ---- Which registration acts on which tool's stop ------------------------------------------------
  const claudeStop = { session_id: 's-1', transcript_path: '/t.jsonl', cwd: tmp, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'done' };
  const grokStop = { hookEventName: 'stop', hook_event_name: 'Stop', sessionId: 'g-1', cwd: tmp, stopHookActive: false, reason: 'end_turn' };
  const cursorStop = { hook_event_name: 'stop', conversation_id: 'c-1', status: 'completed', loop_count: 0, workspace_roots: [tmp] };
  check(hook.hostOf(claudeStop, {}, []) === 'claude' && hook.hostOf(claudeStop, {}, ['--cursor']) === '', "hostOf: Claude Code's stop is acted on by its own registration, not Cursor's");
  check(hook.hostOf(grokStop, {}, []) === 'grok' && hook.hostOf(grokStop, {}, ['--cursor']) === '', "hostOf: Grok's stop is acted on once, never by the .cursor/hooks.json copy it also reads");
  check(hook.hostOf(cursorStop, {}, ['--cursor']) === 'cursor' && hook.hostOf(cursorStop, {}, []) === '', "hostOf: Cursor's stop is acted on by its own registration, never by the .claude/settings.json copy it also runs");
  check(hook.hostOf({ hook_event_name: 'Stop' }, { GROK_HOOK_EVENT: 'stop' }, []) === 'grok', 'hostOf: a Grok hook is known by its environment too');
  check(hook.hostOf({ hook_event_name: 'PreToolUse' }, {}, []) === '', 'hostOf: any other event is nobody\'s stop');

  // ---- Claude Code: the session's own task file ---------------------------------------------------
  const home = path.join(tmp, 'home');
  const project = path.join(tmp, 'project');
  // A session's list, as the agent keeps it: .agent-tooling/state/tasks/<session id>.json in the repo.
  const setList = (root, sid, ...todos) => write(hook.taskFile(root, sid), { todos });
  const todo = (id, content, status, extra = {}) => ({ id: String(id), content, status, ...extra });
  setList(project, 's-1', todo(1, 'Ship the export', 'in_progress'), todo(2, 'Waiting: CI on the export PR', 'in_progress'), todo(3, 'Fix the login bug', 'pending'), todo(4, 'Write the release notes', 'completed'), todo(10, 'waiting: the developer merges the toolkit PR', 'pending'), 'not a task', null);
  const env = { CLAUDE_PROJECT_DIR: project };
  const at = { env, home, root: project };
  let out = decide(claudeStop, at);
  check(out && out.decision === 'block', `Claude: an open task not waiting blocks the stop once (${JSON.stringify(out)})`);
  const r = reasonOf(out);
  check(r.includes('- Ship the export\n- Fix the login bug\n'), `Claude: the open tasks are listed, in list order (${r})`);
  check(!r.includes('CI on the export') && !r.includes('merges the toolkit') && !r.includes('release notes'), 'Claude: a waiting task (any case) and a completed one are left out');
  check(/Advance each one now/.test(r) && r.includes('"Waiting: <who or what>"'), 'Claude: it says what to do: advance each, or mark it waiting');
  check(r.includes("Keep this session's list in .agent-tooling/state/tasks/s-1.json."), "Claude: it names the file that holds the session's list");
  check(r.includes('**Waiting on you** (only what the developer can do right now)') && r.includes('**Waiting on others**') && r.includes('even when its title says "Waiting:" on it') && r.includes('2 to 5 words'), 'Claude: it asks for the open tasks in three groups, with short titles');
  check(r.includes("End your reply with this session's open tasks in three groups") && r.includes("Every open task means every task on this session's list"), "Claude: the reply ends with this session's open tasks");
  check(r.includes('a command to run or a message to send is restated there in full'), 'Claude: a pending command or message is restated in full, never pointed back to');
  check(decide({ ...claudeStop, stop_hook_active: true }, at) === null, 'Claude: after one push (stop_hook_active), the stop goes through');
  check(decide(claudeStop, { ...at, argv: ['--cursor'] }) === null, "Claude: Cursor's copy of the registration stays silent");

  // Each session reads its own file only: never another session's, never Claude Code's built-in task store.
  write(path.join(home, '.claude', 'tasks', 's-2', '1.json'), { id: '1', subject: 'Built-in task', status: 'pending' });
  check(decide({ ...claudeStop, session_id: 's-2' }, { ...at, env: { ...env, CLAUDE_CODE_TASK_LIST_ID: 's-2' } }) === null, "Claude: a session with no file of its own goes through: another session's list and the built-in task store are never read");
  check(decide(claudeStop, { ...at, root: path.join(tmp, 'nowhere') }) === null, 'Claude: the file is read in the repo the hook belongs to (none there: the stop goes through)');
  // A session id that is a path never reaches a file.
  write(path.join(project, '.agent-tooling', 'state', 'Outside.json'), { todos: [todo(1, 'Outside the folder', 'pending')] });
  for (const bad of ['../Outside', 'a/b', 'a\\b', '..', '', undefined]) {
    check(hook.taskFile(project, bad) === null && decide({ ...claudeStop, session_id: bad }, at) === null, `Claude: a session id that is a path (${bad}) names no file`);
  }

  // Nothing to push on: all waiting or done, an empty list, no file, a file it cannot read.
  setList(project, 'q-1', todo(1, 'Waiting: the deploy', 'in_progress'), todo(2, 'Done thing', 'completed'));
  check(decide({ ...claudeStop, session_id: 'q-1' }, at) === null, 'Claude: every open task waiting: the stop goes through');
  setList(project, 'e-1');
  check(decide({ ...claudeStop, session_id: 'e-1' }, at) === null, 'Claude: an empty list: the stop goes through');
  check(decide({ ...claudeStop, session_id: 'm-1' }, at) === null, 'Claude: no file yet (nothing kept): the stop goes through');
  write(hook.taskFile(project, 'k-1'), '{ broken');
  check(decide({ ...claudeStop, session_id: 'k-1' }, at) === null, 'Claude: an unreadable file fails open');
  write(hook.taskFile(project, 'k-1'), { something: 'else' });
  check(decide({ ...claudeStop, session_id: 'k-1' }, at) === null, 'Claude: a shape it does not know is no list (fails open)');
  write(hook.taskFile(project, 'k-1'), [todo(1, 'A bare list', 'pending')]);
  check(reasonOf(decide({ ...claudeStop, session_id: 'k-1' }, at)).includes('- A bare list'), 'Claude: a bare array reads too');

  // "Waiting:" with no reason is pushed on once too; a real reason is left alone.
  const bareStop = { ...claudeStop, session_id: 'b-1' };
  setList(project, 'b-1', todo(1, 'Waiting:', 'pending'), todo(2, 'Waiting:   ', 'in_progress'), todo(3, 'Waiting: the nightly job', 'pending'));
  out = decide(bareStop, at);
  const bareText = reasonOf(out);
  check(out && out.decision === 'block' && bareText.includes('with no reason:\n- Waiting:\n- Waiting:') && !bareText.includes('nightly') && !bareText.includes('open and not waiting'), `Claude: a "Waiting:" task with no reason is pushed on, a reasoned one is not (${bareText})`);
  setList(project, 'b-1', todo(1, 'Waiting:', 'completed'), todo(2, 'Waiting:', 'completed'), todo(3, 'Waiting: the nightly job', 'pending'));
  check(decide(bareStop, at) === null, 'Claude: a finished "Waiting:" task is left alone');
  // Plan mode cannot advance anything.
  check(decide({ ...claudeStop, permission_mode: 'plan' }, at) === null, 'Claude: no push in plan mode');
  check(decide({ ...claudeStop, permission_mode: 'acceptEdits' }, at) !== null, 'Claude: any other mode is pushed on');

  // A long list is cut short.
  setList(project, 'many', ...Array.from({ length: 25 }, (_, i) => todo(i + 1, `Task ${i + 1}`, 'pending')));
  const long = reasonOf(decide({ ...claudeStop, session_id: 'many' }, at));
  check(long.includes('- Task 20\n') && !long.includes('- Task 21\n') && long.includes('- and 5 more'), 'Claude: at most 20 tasks are named, then how many more');

  // ---- Grok Build: the session's plan.json (shape not verified live) -------------------------------
  const grokHome = path.join(tmp, 'grok');
  const plan = path.join(grokHome, 'sessions', encodeURIComponent('C:\\work\\repo'), 'g-1', 'plan.json');
  write(path.join(grokHome, 'sessions', 'other-folder', 'g-0', 'plan.json'), { todos: [{ id: '1', content: 'Another session', status: 'pending' }] });
  write(plan, { todos: [{ id: '1', content: 'Port the parser', status: 'in_progress' }, { id: '2', content: 'Waiting: review', status: 'pending' }, { id: '3', content: 'Old step', status: 'cancelled' }, { id: '4', content: 'Done step', status: 'completed' }] });
  const genv = { GROK_HOME: grokHome };
  out = decide(grokStop, { env: genv, home });
  check(out && out.decision === 'block' && reasonOf(out).includes('- Port the parser') && !/review|Old step|Done step|Another session/.test(reasonOf(out)), `Grok: its own session's open task blocks the stop, the rest left out (${JSON.stringify(out)})`);
  check(decide({ ...grokStop, stopHookActive: true }, { env: genv, home }) === null, 'Grok: after one push (stopHookActive), the stop goes through');
  check(decide({ ...grokStop, permissionMode: 'plan' }, { env: genv, home }) === null, 'Grok: no push in plan mode');
  check(decide(grokStop, { env: genv, home, argv: ['--cursor'] }) === null, "Grok: the .cursor/hooks.json copy it also reads stays silent");
  out = decide({ ...grokStop, sessionId: undefined }, { env: { ...genv, GROK_SESSION_ID: 'g-1' }, home });
  check(reasonOf(out).includes('Port the parser'), 'Grok: the session id comes from GROK_SESSION_ID when the payload has none');
  write(plan, [{ id: '1', content: 'A bare list', status: 'pending' }]);
  check(reasonOf(decide(grokStop, { env: genv, home })).includes('A bare list'), 'Grok: a bare list reads too');
  write(plan, { entries: [{ content: 'An ACP plan entry', status: 'pending', priority: 'medium' }] });
  check(reasonOf(decide(grokStop, { env: genv, home })).includes('An ACP plan entry'), 'Grok: an entries list reads too');
  write(plan, { something: 'else' });
  check(decide(grokStop, { env: genv, home }) === null, 'Grok: a shape it does not know is no list (fails open)');
  write(plan, '{ broken');
  check(decide(grokStop, { env: genv, home }) === null, 'Grok: an unreadable plan.json fails open');
  check(decide({ ...grokStop, sessionId: 'g-unknown' }, { env: genv, home }) === null, 'Grok: no plan.json for the session fails open');
  check(decide({ ...grokStop, sessionId: '../other-folder/g-0' }, { env: genv, home }) === null, "Grok: a session id that is a path is never read (here it would reach another session's open plan)");

  // ---- Cursor: the mirror its agent keeps beside todo_write ------------------------------------------
  const repo = path.join(tmp, 'repo');
  write(path.join(repo, '.agent-tooling', 'tasks.json'), { todos: [{ id: 'a', content: 'Wire the form', status: 'pending' }, { id: 'b', content: 'Waiting: QA by the developer', status: 'in_progress' }] });
  out = decide(cursorStop, { env: {}, home, root: repo, argv: ['--cursor'] });
  check(out && typeof out.followup_message === 'string' && out.followup_message.includes('- Wire the form') && !out.followup_message.includes('QA by'), `Cursor: an open task not waiting sends one follow-up (${JSON.stringify(out)})`);
  check(out.followup_message.includes('.agent-tooling/tasks.json'), 'Cursor: the follow-up reminds the agent to keep the mirror in step');
  check(/^Automated reminder from the stop check, not a message from the developer: it is no go-ahead/.test(out.followup_message), 'Cursor: the follow-up (sent as a user message) says it is automated and grants no go-ahead');
  check(!reasonOf(decide(claudeStop, at)).includes('Automated reminder'), 'Claude: hook feedback needs no such line');
  check(decide({ ...cursorStop, loop_count: 1 }, { env: {}, home, root: repo, argv: ['--cursor'] }) === null, 'Cursor: after one push (loop_count), the stop goes through');
  check(decide({ ...cursorStop, status: 'aborted' }, { env: {}, home, root: repo, argv: ['--cursor'] }) === null, 'Cursor: an aborted turn is not pushed on');
  check(decide(cursorStop, { env: {}, home, root: path.join(tmp, 'no-mirror'), argv: ['--cursor'] }) === null, 'Cursor: no mirror fails open');

  // ---- The real entrypoint: one JSON answer, or silence; exit 0 always ----------------------------
  // From a copy installed in the project, whose own task files it reads.
  const pHooks = path.join(project, '.claude', 'hooks');
  fs.mkdirSync(pHooks, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'check-open-tasks.js'), path.join(pHooks, 'check-open-tasks.js'));
  fs.cpSync(path.join(__dirname, 'lib'), path.join(pHooks, 'lib'), { recursive: true });
  const run = (input, args = [], extraEnv = {}) => spawnSync(process.execPath, [path.join(pHooks, 'check-open-tasks.js'), ...args], { input, encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: project, GROK_HOOK_EVENT: '', ...ALL, ...extraEnv } });
  let res = run(JSON.stringify(claudeStop));
  check(res.status === 0 && JSON.parse(res.stdout).decision === 'block', `entrypoint: Claude's stop is blocked once, with JSON on stdout (${res.stdout}${res.stderr})`);
  res = run(`\uFEFF${JSON.stringify(claudeStop)}`);
  check(res.status === 0 && JSON.parse(res.stdout).decision === 'block', 'entrypoint: a byte-order mark before the payload is read (Cursor on Windows)');
  for (const [label, input] of [['not JSON', '{ nope'], ['empty', ''], ['an array', '[]']]) {
    res = run(input);
    check(res.status === 0 && res.stdout === '', `entrypoint: ${label} input lets the stop through, silently`);
  }
  res = run(JSON.stringify({ ...claudeStop, stop_hook_active: true }));
  check(res.status === 0 && res.stdout === '', 'entrypoint: a second stop in the same turn goes through');

  // ---- Jira: a milestone with no Jira update since holds the stop once -------------------------------
  {
    const jHome = path.join(tmp, 'jira-home');
    const jRoot = path.join(tmp, 'jira-repo');
    const jEnv = { CLAUDE_PROJECT_DIR: jRoot };
    const jStop = { ...claudeStop, session_id: 'js-1' };
    const marker = hook.milestonePath(jRoot, 'js-1');
    const mark = () => write(marker, { at: 1, milestones: ['a PR merge into main'] });
    // Only a waiting task is open, so without a milestone nothing holds the stop.
    const untrackedDone = todo(2, 'Untracked work', 'completed');
    setList(jRoot, 'js-1', todo(1, 'Waiting: CI on the export', 'in_progress', { jira: 'EX-12' }), untrackedDone);
    check(decide(jStop, { env: jEnv, home: jHome, root: jRoot }) === null, 'Jira: no marker, nothing to hold');
    check(hook.trackedTasks(jStop, jRoot).map((t) => t.jira).join() === 'EX-12' && hook.trackedTasks({ ...jStop, session_id: 'none' }, jRoot).length === 0, 'Jira: a task whose `jira` field names its issue is tracked; a session with no file tracks none');
    mark();
    out = decide(jStop, { env: jEnv, home: jHome, root: jRoot });
    check(out && out.decision === 'block' && /A milestone ran with no Jira update since \(a PR merge into main\): move to Done each of /.test(out.reason) && out.reason.includes('Waiting: CI on the export (EX-12)'), `Jira: a pending milestone holds the stop once, naming the tracked task (${JSON.stringify(out)})`);
    check(!fs.existsSync(marker), 'Jira: the marker goes with that one reminder');
    check(decide(jStop, { env: jEnv, home: jHome, root: jRoot }) === null, 'Jira: ...so the next stop goes through (never a loop)');
    mark();
    check(decide({ ...jStop, stop_hook_active: true }, { env: jEnv, home: jHome, root: jRoot }) === null && fs.existsSync(marker), 'Jira: a stop already pushed once (stop_hook_active) goes through');
    check(decide({ ...jStop, session_id: 'other' }, { env: jEnv, home: jHome, root: jRoot }) === null, "Jira: another session's stop does not read this session's marker");
    setList(jRoot, 'js-1', untrackedDone);
    check(decide(jStop, { env: jEnv, home: jHome, root: jRoot }) === null && !fs.existsSync(marker), 'Jira: a marker with no tracked task holds nothing (and is cleared)');
    check(hook.milestonePath(jRoot, '../x') === null && hook.milestonePath(jRoot, '..') === null, 'Jira: a session id that is a path names no marker');
  }

  // ---- The Jira sweep: none since the session's latest prompt holds the stop once, in a repo with Jira
  {
    const sHome = path.join(tmp, 'sweep-home');
    const sRoot = path.join(tmp, 'sweep-repo');
    const sEnv = { CLAUDE_PROJECT_DIR: sRoot };
    // Only a waiting task is open, so nothing else holds the stop; it is tracked in Jira, so the sweep can.
    const trackedList = () => setList(sRoot, 'ss-1', todo(1, 'Waiting: CI on the export', 'in_progress', { jira: 'EX-1' }));
    trackedList();
    const sStop = { ...claudeStop, session_id: 'ss-1' };
    const T = new Date(2026, 9, 28, 15, 0).getTime();
    const MIN = 60 * 1000;
    const stopAt = (now, p = sStop, env = sEnv) => decide(p, { env, home: sHome, root: sRoot, now });
    const record = () => hook.readSweep(sRoot, 'ss-1');
    const sweepFile = hook.sweepPath(sRoot, 'ss-1');
    write(path.join(sRoot, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'S', branches: { production: 'main' }, jira: { projectKey: 'EX' } });
    check(hook.hasJira(sRoot) && !hook.hasJira(path.join(tmp, 'project')), 'sweep: a repo.json with `jira` is a Jira repo, a folder without one is not');

    // A sweep a minute before the prompt (the last reply's) does not count for this one.
    write(sweepFile, { at: T - 2 * MIN, prompt: T - MIN });
    out = stopAt(T);
    check(out && out.decision === 'block' && out.reason.startsWith("No Jira sweep since the latest prompt: run the jira skill's sweep now") && /short progress comment/.test(out.reason) && !/open and not waiting/.test(out.reason), `sweep: none since the latest prompt holds the stop once, on its own (${JSON.stringify(out)})`);
    check(record().reminded === T && record().at === T - 2 * MIN && record().prompt === T - MIN && path.basename(sweepFile) === 'jira-sweep-ss-1.json', "sweep: the hold records its time in the session's own record, keeping the last sweep and the prompt");
    check(stopAt(T + MIN) === null && stopAt(T + 3 * 60 * MIN) === null, 'sweep: ...so the later stops of that prompt go through, however late (once per prompt, never a loop)');
    write(sweepFile, { ...record(), prompt: T + 4 * 60 * MIN });
    check(stopAt(T + 4 * 60 * MIN + MIN) !== null, 'sweep: the next prompt with still no sweep: it holds once more');

    write(sweepFile, { at: T - 30 * 1000, prompt: T - MIN });
    check(stopAt(T) === null && record().reminded === undefined, 'sweep: a sweep since the latest prompt lets the stop through, recording nothing');
    write(sweepFile, { prompt: T - MIN });
    check(stopAt(T) !== null, 'sweep: no sweep recorded at all holds once too');
    fs.rmSync(sweepFile);
    write(hook.sweepPath(sRoot, 'ss-other'), { at: T - 2 * MIN, prompt: T - MIN });
    check(stopAt(T) === null && !fs.existsSync(sweepFile) && hook.readSweep(sRoot, 'ss-other').reminded === undefined, "sweep: another session's prompt holds nothing here, and its record is left alone");
    fs.rmSync(hook.sweepPath(sRoot, 'ss-other'));
    check(hook.sweepPath(sRoot, '../x') === null && hook.writeSweep(sRoot, '..', { prompt: T }) === false, 'sweep: a session id that is a path names no record, and nothing is written');
    write(sweepFile, { at: T - 2 * MIN });
    check(stopAt(T) === null, 'sweep: no prompt recorded (the prompt hook never ran): no hold');
    write(sweepFile, '{ garbled');
    check(stopAt(T) === null, 'sweep: a garbled record names no prompt: no hold');

    write(sweepFile, { prompt: T - MIN });
    check(stopAt(T, { ...sStop, stop_hook_active: true }) === null && record().reminded === undefined, 'sweep: a stop already pushed once (stop_hook_active) goes through');
    check(stopAt(T, { ...sStop, permission_mode: 'plan' }) === null, 'sweep: quiet in plan mode');
    check(decide(sStop, { env: sEnv, home: sHome, root: sRoot, now: T, argv: ['--cursor'] }) === null, "sweep: Cursor's copy of the registration stays silent (only Claude Code records sweeps)");
    check(stopAt(T, sStop, {}) === null, 'sweep: no project named for the hook, no look');
    fs.rmSync(sweepFile);
    fs.mkdirSync(sweepFile, { recursive: true });
    check(stopAt(T) === null, 'sweep: an unreadable record holds nothing');
    fs.rmSync(sweepFile, { recursive: true });

    // Only a session that tracks a task is asked for the sweep: one that tracks nothing (a test chat)
    // gets no hold, and nothing is recorded.
    write(sweepFile, { prompt: T - MIN });
    setList(sRoot, 'ss-1');
    check(stopAt(T) === null && record().reminded === undefined, 'sweep: an empty list tracks nothing: no hold, and no hold recorded');
    fs.rmSync(hook.taskFile(sRoot, 'ss-1'));
    check(stopAt(T) === null && record().reminded === undefined, 'sweep: a session with no list at all: no hold');
    setList(sRoot, 'ss-1', todo(1, 'Waiting: CI on the export', 'in_progress'), todo(2, 'Write the notes', 'completed'));
    check(stopAt(T) === null && record().reminded === undefined, 'sweep: a list whose tasks carry no Jira issue tracks nothing: no hold');
    // A tracked task holds even once finished (its issue may still need its move), with no task groups:
    // nothing is open to report.
    setList(sRoot, 'ss-1', todo(1, 'PDF reports', 'completed', { jira: 'EX-1' }));
    out = stopAt(T);
    check(out && out.reason.startsWith('No Jira sweep since the latest prompt') && !/Advance each one now|End your reply|three groups/.test(out.reason), `sweep: a finished tracked task still holds, without the task groups (${JSON.stringify(out)})`);
    trackedList();
    fs.rmSync(sweepFile);

    // A repo without Jira: nothing happens, even with a prompt recorded.
    write(sweepFile, { prompt: T - MIN });
    write(path.join(sRoot, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'S', branches: { production: 'main' }, jira: null });
    check(stopAt(T) === null && record().reminded === undefined, 'sweep: a repo whose repo.json has no Jira: silent, and no hold recorded');
    fs.rmSync(path.join(sRoot, '.agent-tooling', 'repo.json'));
    check(stopAt(T) === null, 'sweep: a repo with no repo.json: silent');
    fs.rmSync(sweepFile);
  }

  // ---- Every session on its own: its list and its sweep ----------------------------------------------
  {
    const fRoot = path.join(tmp, 'multi-repo');
    write(path.join(fRoot, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'F', branches: { production: 'main' }, jira: { projectKey: 'EX' } });
    setList(fRoot, 'one-1', todo(1, 'First session task', 'in_progress'));
    setList(fRoot, 'two-1', todo(1, 'Second session task', 'in_progress', { jira: 'EX-2' }));
    const T = new Date(2026, 10, 4, 15, 0).getTime();
    const stopAs = (sid, extra = {}) => decide({ ...claudeStop, session_id: sid, ...extra }, { env: { CLAUDE_PROJECT_DIR: fRoot }, home, root: fRoot, now: T });

    write(hook.sweepPath(fRoot, 'two-1'), { prompt: T - 60000 });
    let text = reasonOf(stopAs('one-1'));
    check(text.includes('- First session task') && !text.includes('Second session task') && !text.includes('No Jira sweep') && !fs.existsSync(hook.sweepPath(fRoot, 'one-1')), `each session: the push names its own list's tasks, and another session's prompt holds no sweep here (${text})`);
    text = reasonOf(stopAs('two-1'));
    check(text.startsWith('No Jira sweep since the latest prompt') && text.includes('- Second session task') && !text.includes('First session task'), `each session: its own prompt with no sweep since holds its own stop (${text})`);
  }

  // ---- A session with nothing open: whatever holds its stop, it is never asked for the task groups ----
  {
    const eRoot = path.join(tmp, 'empty-repo');
    const T = new Date(2026, 10, 24, 10, 0).getTime();
    const stopEmpty = () => decide({ ...claudeStop, session_id: 'e-1' }, { env: { CLAUDE_PROJECT_DIR: eRoot }, home, root: eRoot, now: T });
    // A finished tracked task with a pending milestone: the milestone hold alone.
    setList(eRoot, 'e-1', todo(1, 'Ship the export', 'completed', { jira: 'EX-5' }));
    write(hook.milestonePath(eRoot, 'e-1'), { at: 1, milestones: ['a PR merge into main'] });
    const text = reasonOf(stopEmpty());
    check(text.startsWith('A milestone ran with no Jira update since') && !/Advance each one now|End your reply|three groups/.test(text), `a list of finished tasks: the milestone hold alone, with no task groups (${text})`);
  }

  // ---- Features: each hold only for the feature the person ticked (agent.features) -----------------
  {
    const xHome = home;
    const xRoot = path.join(tmp, 'feat-repo');
    write(path.join(xRoot, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'X', branches: { production: 'main' }, jira: { projectKey: 'EX' } });
    setList(xRoot, 'x-1', todo(1, 'Ship the export', 'in_progress', { jira: 'EX-7' }));
    const T = new Date(2026, 10, 19, 15, 0).getTime();
    const xStop = { ...claudeStop, session_id: 'x-1' };
    const files = [hook.milestonePath(xRoot, 'x-1'), hook.sweepPath(xRoot, 'x-1')];
    // Every hold due at once: an open task, a milestone with a tracked task and no sweep since the
    // prompt.
    const arm = () => {
      write(files[0], { at: 1, milestones: ['a PR merge into main'] });
      write(files[1], { prompt: T - 60000 });
    };
    const state = () => files.map((f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '')).join('|');
    const stopWith = (value, p = xStop) => hook.decide(p, { env: { CLAUDE_PROJECT_DIR: xRoot, ...ticked(value) }, home: xHome, root: xRoot, now: T });
    const holdWith = (value) => {
      arm();
      return reasonOf(stopWith(value));
    };

    arm();
    const before = state();
    for (const value of [null, 'none', 'bogus, nothing']) {
      check(stopWith(value) === null && state() === before, `features ${JSON.stringify(value)}: every hold is due, yet the stop goes through and nothing is written`);
    }
    const all = holdWith('all');
    check(all.startsWith('A milestone ran with no Jira update since') && all.includes('No Jira sweep since the latest prompt') && all.includes('These tasks are open and not waiting:\n- Ship the export\n') && all.includes('Advance each one now') && all.includes("End your reply with this session's open tasks"), `all: every hold, as before features (${all})`);
    check(holdWith('Tasks, JIRA') === all, 'the two keys named (any case, commas or spaces) hold exactly as all does');

    const jira = holdWith('jira');
    check(jira.startsWith('A milestone ran with no Jira update since') && jira.includes('No Jira sweep since the latest prompt') && !/open and not waiting|Advance each one now|End your reply/.test(jira), `jira alone: the milestone and sweep holds, with no task push and no task rules (${jira})`);
    check(!fs.existsSync(files[0]) && hook.readSweep(xRoot, 'x-1').reminded === T, 'jira alone: its marker goes and its hold is recorded');
    const tasks = holdWith('tasks');
    check(tasks.startsWith('These tasks are open and not waiting:\n- Ship the export\n') && tasks.includes('Advance each one now') && tasks.includes("End your reply with this session's open tasks") && !/milestone|Jira sweep/.test(tasks), `tasks alone: the push and the task rules only (${tasks})`);
    check(fs.existsSync(files[0]) && hook.readSweep(xRoot, 'x-1').reminded === undefined, 'tasks alone: the marker and the sweep record are left as they were');
    // Cursor and Grok: their push is the tasks feature's.
    const cRepo = path.join(tmp, 'feat-cursor');
    write(path.join(cRepo, '.agent-tooling', 'tasks.json'), { todos: [{ id: 'a', content: 'Wire the form', status: 'pending' }] });
    const cursorWith = (value) => hook.decide(cursorStop, { env: ticked(value), home: xHome, root: cRepo, argv: ['--cursor'] });
    check(cursorWith(null) === null && cursorWith('jira ship') === null && reasonOf(cursorWith('tasks')).includes('- Wire the form'), 'Cursor: the push only with tasks');
    const gHome = path.join(tmp, 'feat-grok');
    write(path.join(gHome, 'sessions', 'any', 'g-1', 'plan.json'), { todos: [{ id: '1', content: 'Port the parser', status: 'pending' }] });
    const grokWith = (value) => hook.decide(grokStop, { env: { GROK_HOME: gHome, ...ticked(value) }, home: xHome });
    check(grokWith(null) === null && grokWith('jira ship') === null && reasonOf(grokWith('tasks')).includes('- Port the parser'), 'Grok: the push only with tasks');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`check-open-tasks: ${pass}/${total} cases passed`);
