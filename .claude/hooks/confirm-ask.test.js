#!/usr/bin/env node
// Tests for Cursor's confirmation codes: lib/confirmations.js (the store a guard asks through under
// Cursor) and confirm-ask.js (the beforeSubmitPrompt hook that turns the developer's
// `confirm <code>` into a one-time approval). Vendored by Marshal's sync.js; run directly
// (CI runs it through run-tests.js):
//   node .claude/hooks/confirm-ask.test.js
//
// What must hold, because each is a way a confirmation could exist without the developer:
//   - only the developer's WHOLE message counts (Cursor also routes queued messages, stop-hook
//     follow-ups and app prompts through the same hook);
//   - a code confirms only in the conversation it was issued in, for the user it was issued to;
//   - an approval covers exactly one action, on one run; codes expire;
//   - the hook acts only on Cursor's own prompt event, and never blocks a message.
// (The git-policy suite covers the other half: an agent command that runs these scripts, touches
// the store or carries a live code is denied.)

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// A throwaway store (the hook spawned below inherits it), never the developer's own.
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-ask-'));
process.env.AGENT_TOOLING_CONFIRMATIONS_DIR = STORE;
process.on('exit', () => fs.rmSync(STORE, { recursive: true, force: true }));

const c = require('./lib/confirmations.js');
const core = require('./lib/guard-core.js');
const HOOK = path.join(__dirname, 'confirm-ask.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const CONV = 'conv-1';
const shellCall = (command, { cwd = '/w/repo', conv = CONV, email = 'dev@example.invalid' } = {}) =>
  core.readHookPayload(JSON.stringify({ hook_event_name: 'beforeShellExecution', command, cwd, conversation_id: conv, user_email: email }));
const mcpCall = (input, tool = 'execute_sql') =>
  core.readHookPayload(JSON.stringify({ hook_event_name: 'beforeMCPExecution', tool_name: tool, mcp_server_name: 'supabase', tool_input: JSON.stringify(input), cwd: '/w/repo', conversation_id: CONV }));
const CODE = /^[A-Z2-9]{6}$/;
const mine = (opts = {}) => ({ conversationId: CONV, userEmail: 'dev@example.invalid', ...opts });

// ---- 1. Only the developer's whole message is a confirmation -------------------------------------
const parses = [
  ['confirm K7Q2PX', ['K7Q2PX'], 'the plain reply'],
  ['  confirm k7q2px  ', ['K7Q2PX'], 'any case, surrounding space'],
  ['Confirm K7Q2PX.', ['K7Q2PX'], 'a trailing full stop'],
  ['`confirm K7Q2PX`', ['K7Q2PX'], 'pasted in backticks'],
  ['"confirm K7Q2PX"', ['K7Q2PX'], 'pasted in quotes'],
  // The main agent gathers its subagents' handed-back asks into one message: one reply, several codes.
  ['confirm K7Q2PX P4M8ZT', ['K7Q2PX', 'P4M8ZT'], 'two codes'],
  ['confirm K7Q2PX, P4M8ZT, AB3CDE', ['K7Q2PX', 'P4M8ZT', 'AB3CDE'], 'three codes with commas'],
  ['confirm K7Q2PX P4M8ZT AB3CDE FG4HJK', ['K7Q2PX', 'P4M8ZT', 'AB3CDE', 'FG4HJK'], 'four codes, the most one reply takes'],
  ['confirm K7Q2PX P4M8ZT AB3CDE FG4HJK LM5NPQ', null, 'five codes'],
  ['please confirm K7Q2PX', null, 'a code inside a longer message'],
  ['confirm K7Q2PX and push', null, 'a code followed by more text'],
  ['Plan:\n- run the migration\n\nconfirm K7Q2PX', null, 'a code inside a plan an app button submits'],
  ['confirm K7Q2P', null, 'five characters'],
  ['confirm K7Q2PXX', null, 'seven characters'],
  ['confirm K7Q2P0', null, 'a character outside the alphabet'],
  ['confirm', null, 'no code'],
  [42, null, 'not a string'],
];
for (const [prompt, want, label] of parses) check(JSON.stringify(c.parseConfirm(prompt)) === JSON.stringify(want), `parseConfirm: ${label}: expected ${JSON.stringify(want)}, got ${JSON.stringify(c.parseConfirm(prompt))}`);

// ---- 2. What a code is bound to -------------------------------------------------------------------
const key = (p) => (c.actionOf(p) || {}).key;
check(key(shellCall('git push -f origin x')) === key(shellCall('git push -f origin x')), 'action: the same command in the same checkout is the same action');
check(key(shellCall('git push -f origin x')) !== key(shellCall('git push -f origin y')), 'action: another command is another action');
check(key(shellCall('git push -f origin x', { cwd: '/w/a' })) !== key(shellCall('git push -f origin x', { cwd: '/w/b' })), 'action: the same command in another checkout is another action');
check(key(mcpCall({ project_id: 'p', query: 'DROP TABLE t' })) === key(mcpCall({ query: 'DROP TABLE t', project_id: 'p' })), 'action: MCP arguments in another order are the same action');
check(key(mcpCall({ project_id: 'p', query: 'DROP TABLE t' })) !== key(mcpCall({ project_id: 'p', query: 'DROP TABLE u' })), 'action: another statement is another action');
check(key(mcpCall({ project_id: 'p', query: 'x' })) !== key(mcpCall({ project_id: 'p', query: 'x' }, 'apply_migration')), 'action: another tool is another action');
check(c.actionOf(core.readHookPayload('{not json')) === null, 'action: an unreadable call binds to nothing');
check(c.actionOf(shellCall('')) === null, 'action: an empty command binds to nothing');
check(c.request(shellCall('git push -f origin x', { conv: '' }), 'git-policy') === null, 'request: no conversation, no code');
check(core.readHookPayload(JSON.stringify({ hook_event_name: 'beforeShellExecution', command: 'x', workspace_roots: ['/c:/Users/dev/repo'] })).cwd === 'c:/Users/dev/repo', "payload: Cursor's /c:/ workspace root becomes a path git can use");

// ---- 3. The lifecycle, on an injected clock -------------------------------------------------------
const T0 = Date.UTC(2026, 9, 6, 12, 0, 0);
const at = (ms) => ({ now: T0 + ms });
const FORCE = shellCall('git push --force origin wt/x');

let r = c.request(FORCE, 'git-policy', at(0));
check(r && !r.allow && CODE.test(r.code), `request: an unconfirmed action gets a code (got ${JSON.stringify(r)})`);
const code = r.code;
check(c.request(FORCE, 'git-policy', at(1000)).code === code, 'request: asking again before the reply keeps the same code');
check(c.request(FORCE, 'pr-sync', at(2000)).code === code, 'request: a second guard asking about the same command gets the same code');
check(c.request(shellCall('git push --force origin wt/x', { conv: 'conv-2' }), 'git-policy', at(2500)).code !== code, 'request: the same command in another chat gets its own code');

check(c.confirm('ZZZZZZ', mine(at(4000))).why === 'unknown', 'confirm: an unknown code is refused');
check(c.confirm(code, { ...mine(at(4000)), conversationId: 'conv-9' }).why === 'other-conversation', 'confirm: a code typed in another chat confirms nothing');
check(c.confirm(code, { ...mine(at(4000)), userEmail: 'someone@example.invalid' }).why === 'other-user', 'confirm: a code issued to another Cursor user confirms nothing');
let a = c.confirm(code.toLowerCase(), mine(at(60_000)));
check(a.ok && !a.already && a.record.action === 'git push --force origin wt/x', `confirm: the developer's reply approves it and returns the exact action (got ${JSON.stringify(a)})`);
check(c.confirm(code, mine(at(61_000))).already, 'confirm: a second reply is harmless');

r = c.request(FORCE, 'git-policy', at(70_000));
check(r.allow, 'request: the confirmed command passes');
r = c.request(FORCE, 'pr-sync', at(80_000));
check(r.allow, 'request: ...for every guard that asks about it, on the same run');
check(c.confirm(code, mine(at(85_000))).why === 'used', 'confirm: a used code says so, and is not "allowed once" again');
r = c.request(FORCE, 'git-policy', at(90_000));
check(!r.allow && CODE.test(r.code) && r.code !== code, 'request: running it again needs a new code (one approval, one run)');
check(!c.request(FORCE, 'pr-sync', at(91_000)).allow, '...for every guard');

// One run: after the window, the approval is spent even for a guard that has not used it yet.
const THIRD = shellCall('git push --force origin wt/z');
const k3 = c.request(THIRD, 'git-policy', at(200_000)).code;
c.confirm(k3, mine(at(201_000)));
check(c.request(THIRD, 'git-policy', at(202_000)).allow, 'run: the first guard passes');
check(!c.request(THIRD, 'pr-sync', at(202_000 + c.ATTEMPT_MS + 1)).allow, 'run: a later run is not the same run');

// Expiry: of a code nobody confirmed, and of an approval nobody used.
const LATE = shellCall('git push --force origin wt/late');
const k4 = c.request(LATE, 'git-policy', at(300_000)).code;
check(c.confirm(k4, mine(at(300_000 + c.TTL_MS + 1))).why === 'expired', 'expiry: a code confirmed too late is refused');
r = c.request(LATE, 'git-policy', at(300_000 + c.TTL_MS + 2));
check(!r.allow && r.code !== k4, 'expiry: the next attempt gets a fresh code');
c.confirm(r.code, mine(at(300_000 + c.TTL_MS + 3)));
check(!c.request(LATE, 'git-policy', at(300_000 + 2 * c.TTL_MS + 10)).allow, 'expiry: an approval unused for too long no longer passes');

// Several codes in one reply: all of them or none. A word that happens to fit the alphabet
// (`confirm K7Q2PX PLEASE`) parses as a code, so it must sink the whole reply, never ride along.
const ONE = shellCall('git push --force origin wt/one');
const TWO = shellCall('git push --force origin wt/two');
const k1 = c.request(ONE, 'git-policy', at(400_000)).code;
const k2 = c.request(TWO, 'git-policy', at(400_000)).code;
let all = c.confirmAll([k1, 'PLEASE'], mine(at(401_000)));
check(!all.ok && all.results[1].why === 'unknown', `confirmAll: an unknown word in the reply fails it (got ${JSON.stringify(all)})`);
check(!c.request(ONE, 'git-policy', at(402_000)).allow, 'confirmAll: ...and confirms nothing, not even the good code');
all = c.confirmAll([k1, k2], { ...mine(at(403_000)), conversationId: 'conv-9' });
check(!all.ok && !c.request(ONE, 'git-policy', at(403_500)).allow, "confirmAll: codes from another chat confirm nothing");
all = c.confirmAll([k1, k2], mine(at(404_000)));
check(all.ok && all.results.every((r) => r.ok && r.record), `confirmAll: two codes from this chat are both confirmed (got ${JSON.stringify(all)})`);
check(c.request(ONE, 'git-policy', at(405_000)).allow && c.request(TWO, 'git-policy', at(405_000)).allow, 'confirmAll: ...and each action passes once');

// Live codes: what the git-policy guard refuses to see in an agent's command.
const live = c.request(shellCall('git push --force origin wt/live-list'), 'git-policy', at(500_000)).code;
check(c.liveCodes(at(500_001)).includes(live), 'liveCodes: a pending code is live');
check(!c.liveCodes(at(500_000 + c.TTL_MS + 1)).includes(live), 'liveCodes: an expired one is not');

// The store sweeps itself: long-expired records leave no files behind.
const sweepMe = c.request(shellCall('echo sweep-me'), 'git-policy', at(600_000)).code;
const sweepFiles = () => fs.readdirSync(STORE).filter((f) => f.endsWith('.json') && JSON.parse(fs.readFileSync(path.join(STORE, f), 'utf8')).code === sweepMe);
check(sweepFiles().length === 1, 'sweep: a live record is kept');
c.request(shellCall('echo trigger-sweep'), 'git-policy', at(600_000 + c.TTL_MS + 2 * 60 * 60 * 1000));
check(sweepFiles().length === 0, 'sweep: a long-expired record leaves no files behind');

// ---- 4. The hook end to end -----------------------------------------------------------------------
const hook = (input) => {
  const res = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 30000 });
  if (res.error) throw res.error;
  check(res.status === 0, `hook: exits 0 (got ${res.status}: ${res.stderr})`);
  const out = JSON.parse(res.stdout);
  check(out.continue === true, `hook: never blocks a message (got ${res.stdout})`);
  return out;
};
const prompt = (text, extra = {}) => JSON.stringify({ hook_event_name: 'beforeSubmitPrompt', conversation_id: CONV, user_email: 'dev@example.invalid', prompt: text, attachments: [], ...extra });
const status = (cd) => {
  const r2 = c.confirm(cd, { conversationId: 'probe-nobody' });
  return r2.why;
};

// A multi-line command: the agent must get it back verbatim, not a one-line summary.
const BODY = 'gh pr create --base Dev --body "$(cat <<\'EOF\'\nline one\n  line two\nEOF\n)"';
const live2 = c.request(shellCall(BODY), 'pr-sync');
let out = hook(prompt(`please confirm ${live2.code} when you can`));
check(out.additional_context === undefined, 'hook: a code inside a longer message approves nothing');
out = hook(JSON.stringify({ prompt: `confirm ${live2.code}`, conversation_id: CONV }));
check(out.additional_context === undefined, 'hook: a hand-fed stdin without the prompt event approves nothing');
out = hook(prompt(`confirm ${live2.code}`, { conversation_id: 'conv-other' }));
check(String(out.additional_context).includes('another chat'), 'hook: a code typed in another chat is explained, not approved');
// Live QA, 2026-10-07: that chat has no blocked action, so "run the action again" sent its agent
// looking for one to run.
check(String(out.additional_context).includes('do not run anything') && !/run the blocked action/i.test(out.additional_context), `hook: ...and that chat's agent is told there is nothing to run (got ${JSON.stringify(out.additional_context)})`);
check(status(live2.code) === 'other-conversation' && c.request(shellCall(BODY), 'pr-sync').allow === false, '...and the action is still waiting');
out = hook(prompt(`confirm ${live2.code}`));
check(c.request(shellCall(BODY), 'pr-sync').allow === true, 'hook: the whole-message reply approves the code');
check(String(out.additional_context).includes(BODY) && out.additional_context.includes(live2.code), `hook: the agent gets the exact action back, verbatim (got ${JSON.stringify(out)})`);
out = hook(prompt('confirm ZZZZZZ'));
check(String(out.additional_context).includes('no blocked action'), 'hook: an unknown code is explained, not approved');
const stale = c.request(shellCall('git push --force origin wt/stale'), 'git-policy', { now: Date.now() - c.TTL_MS - 5000 });
out = hook(prompt(`confirm ${stale.code}`));
check(String(out.additional_context).includes('expired'), 'hook: an expired code is explained, not approved');
check(String(out.additional_context).includes('Run the blocked action again, unchanged'), "hook: ...and since this chat's action is still blocked, the agent is told to run it again for a new code");
// Cursor on Windows pipes the input through Windows PowerShell 5.1, which puts a byte-order mark
// before the JSON. Unhandled, no `confirm` would ever parse there.
const marked = c.request(shellCall('git push --force origin wt/marked'), 'git-policy');
out = hook(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(prompt(`confirm ${marked.code}`))]));
check(c.request(shellCall('git push --force origin wt/marked'), 'git-policy').allow === true, `hook: a confirm behind a byte-order mark approves the code (got ${JSON.stringify(out)})`);
// One reply for the asks the main agent gathered: both approved, both actions handed back verbatim.
const g1 = c.request(shellCall('git push --force origin wt/gathered-1'), 'git-policy');
const g2 = c.request(shellCall('git push --force origin wt/gathered-2'), 'git-policy');
out = hook(prompt(`confirm ${g1.code} ${g2.code}`));
check(c.request(shellCall('git push --force origin wt/gathered-1'), 'git-policy').allow === true && c.request(shellCall('git push --force origin wt/gathered-2'), 'git-policy').allow === true, `hook: a two-code reply approves both (got ${JSON.stringify(out)})`);
check(String(out.additional_context).includes('wt/gathered-1') && out.additional_context.includes('wt/gathered-2') && out.additional_context.includes('each of them'), 'hook: ...and gives the agent both actions back');
const g3 = c.request(shellCall('git push --force origin wt/gathered-3'), 'git-policy');
out = hook(prompt(`confirm ${g3.code} ZZZZZZ`));
check(c.request(shellCall('git push --force origin wt/gathered-3'), 'git-policy').allow === false, 'hook: one bad code in the reply approves none');
check(String(out.additional_context).includes('Nothing was confirmed') && out.additional_context.includes('ZZZZZZ'), `hook: ...and says which code was wrong (got ${JSON.stringify(out.additional_context)})`);
out = hook(prompt('just a normal message'));
check(out.additional_context === undefined, 'hook: an ordinary message passes untouched');
hook('{not json');
hook('');

// ---- 5. A Claude Code cloud session asks by code too -------------------------------------------------
// Its auto mode lets no prompt reach the developer, so a guard's ask is a code bound to the session id,
// and the developer's `confirm <code>` arrives on Claude Code's UserPromptSubmit. A laptop session keeps
// its real prompt, and a subagent still hands the action back.
const SQL_GUARD = path.join(__dirname, 'check-destructive-sql.js');
const CLOUD_ENV = { ...process.env, CLAUDE_CODE_REMOTE: 'true', AGENT_TOOLING_CONFIRMATIONS_DIR: STORE };
const LAPTOP_ENV = { ...process.env, AGENT_TOOLING_CONFIRMATIONS_DIR: STORE };
delete LAPTOP_ENV.CLAUDE_CODE_REMOTE;
const sqlCall = (sid, extra = {}) => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'mcp__Supabase__execute_sql', tool_input: { project_id: 'p', query: 'DROP TABLE cloud_t' }, session_id: sid, cwd: '/w/repo', transcript_path: '/t.jsonl', ...extra });
const guardRun = (input, env) => {
  const res = spawnSync(process.execPath, [SQL_GUARD], { input, encoding: 'utf8', timeout: 30000, env });
  check(res.status === 0, `cloud: the guard exits 0 (got ${res.status}: ${res.stderr})`);
  return res.stdout ? JSON.parse(res.stdout).hookSpecificOutput : {};
};
const promptRun = (input, env) => {
  const res = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', timeout: 30000, env });
  check(res.status === 0, `cloud: the prompt hook exits 0 (got ${res.status}: ${res.stderr})`);
  return res.stdout ? JSON.parse(res.stdout) : null;
};
const userPrompt = (sid, text, extra = {}) => JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: sid, transcript_path: '/t.jsonl', cwd: '/w/repo', prompt: text, ...extra });
let ans = guardRun(sqlCall('sess-1'), LAPTOP_ENV);
check(ans.permissionDecision === 'ask' && !/confirm [A-Z2-9]{6}/.test(ans.permissionDecisionReason), `laptop: a destructive statement still prompts (got ${JSON.stringify(ans)})`);
ans = guardRun(sqlCall('sess-1'), CLOUD_ENV);
const cloudCode = (/confirm ([A-Z2-9]{6})/.exec(ans.permissionDecisionReason || '') || [])[1];
check(ans.permissionDecision === 'deny' && cloudCode && /cloud session/.test(ans.permissionDecisionReason), `cloud: the ask becomes a deny with a one-time code (got ${JSON.stringify(ans)})`);
check(guardRun(sqlCall('sess-1', { agent_id: 'agent-7', agent_type: 'lead' }), CLOUD_ENV).permissionDecisionReason.startsWith('HAND BACK:'), 'cloud: a subagent still hands the action back, with no code');
check(promptRun(userPrompt('sess-1', `confirm ${cloudCode}`), LAPTOP_ENV) === null, 'laptop: the prompt hook leaves a confirm alone (no code is ever issued there)');
check(promptRun(userPrompt('sess-1', `confirm ${cloudCode}`, { hookEventName: 'UserPromptSubmit' }), CLOUD_ENV) === null, "cloud: Grok's envelope is not Claude Code's: nothing");
let said = promptRun(userPrompt('sess-2', `confirm ${cloudCode}`), CLOUD_ENV);
check(said && /another chat/.test(said.hookSpecificOutput.additionalContext) && guardRun(sqlCall('sess-1'), CLOUD_ENV).permissionDecision === 'deny', 'cloud: a code sent in another session confirms nothing');
check(promptRun(userPrompt('sess-1', `please confirm ${cloudCode}`), CLOUD_ENV) === null, 'cloud: a code inside a longer message confirms nothing');
said = promptRun(userPrompt('sess-1', `confirm ${cloudCode}`), CLOUD_ENV);
check(said && said.hookSpecificOutput.hookEventName === 'UserPromptSubmit' && said.hookSpecificOutput.additionalContext.includes('DROP TABLE cloud_t'), `cloud: the reply confirms, and the agent gets the exact call back (got ${JSON.stringify(said)})`);
ans = guardRun(sqlCall('sess-1'), CLOUD_ENV);
check(ans.permissionDecision === 'allow', `cloud: the identical call then passes (got ${JSON.stringify(ans)})`);
ans = guardRun(sqlCall('sess-1'), CLOUD_ENV);
check(ans.permissionDecision === 'deny' && /confirm [A-Z2-9]{6}/.test(ans.permissionDecisionReason), 'cloud: ...once: running it again needs a new code');
ans = guardRun(sqlCall(''), CLOUD_ENV);
check(ans.permissionDecision === 'deny' && /no session id/.test(ans.permissionDecisionReason), 'cloud: with no session id there is no code, only a deny');

// Without its module the hook still answers, and still never blocks.
const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'confirm-ask-lone-'));
try {
  const copy = path.join(lone, 'confirm-ask.js');
  fs.copyFileSync(HOOK, copy);
  const res = spawnSync(process.execPath, [copy], { input: prompt('confirm K7Q2PX'), encoding: 'utf8' });
  check(res.status === 0 && JSON.parse(res.stdout).continue === true, 'hook: with its module missing it still lets the message through');
} finally {
  fs.rmSync(lone, { recursive: true, force: true });
}

console.log(`confirm-ask: ${pass}/${total} cases passed`);
