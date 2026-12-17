#!/usr/bin/env node
// Cursor beforeSubmitPrompt hook: turns the developer's `confirm <code>` reply into a one-time
// approval of the action a guard blocked under Cursor (see lib/confirmations.js). Also registered on
// Claude Code's UserPromptSubmit, where it acts only in a cloud session (CLAUDE_CODE_REMOTE=true),
// whose guards ask by code too; there a code confirms only in the session it was issued in.
//
// Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.
//
// It never blocks a message: any failure, and any message that is not exactly `confirm <code>` (up
// to four codes, all confirmed or none), answers { continue: true }. It is registered without failClosed for the same reason: a broken
// confirmation must never cost the developer their chat. A code confirms only in the conversation
// it was issued in (Cursor puts conversation_id on every hook), and the git-policy guard stops an
// agent from feeding this script its own `confirm`.

'use strict';

const chunks = [];
process.stdin.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c), 'utf8')));
process.stdin.on('error', () => finish());
process.stdin.on('end', () => finish());

// Cursor on Windows pipes the input through Windows PowerShell, which puts a byte-order mark before
// the JSON (lib/guard-core.js decodeHookInput). Unhandled, no `confirm` would ever parse there.
function decode(buf) {
  try {
    return require('./lib/guard-core.js').decodeHookInput(buf);
  } catch {
    return buf.toString('utf8').replace(/^﻿/, '');
  }
}

// What the agent is told after the developer's reply. On success it gets each exact action back, so
// it re-runs that rather than a paraphrase (any difference is a different action, and a new code).
function message(codes, all) {
  const fence = '````';
  if (all.ok) {
    const actions = all.results.map((r) => {
      const rec = r.record || {};
      const cut = rec.cut ? ' (shown cut short: re-run the identical command you ran before)' : '';
      return `The developer confirmed code ${r.code} for this exact action${cut}:\n${fence}\n${rec.action || rec.summary || ''}\n${fence}`;
    });
    const each = all.results.length > 1 ? 'Run each of them again now, exactly as written: each is allowed once' : 'Run it again now, exactly as written: it is allowed once';
    return `${actions.join('\n')}\n${each}, within 10 minutes.`;
  }
  // Expired or used: this chat's own action is still blocked, and running it again gets a new code.
  // Anything else: no action in this chat waits on the code, so there is nothing to run again.
  const retry = 'Run the blocked action again, unchanged, to get a new code, and show it to the developer.';
  const nothing = 'nothing in this chat waits on it, so do not run anything because of it.';
  const reasons = {
    'other-conversation': ['belongs to another chat', nothing],
    'other-user': ['was issued to another Cursor user', nothing],
    expired: ['has expired', retry],
    used: ['was already used', retry],
  };
  const bad = all.results
    .filter((r) => !r.ok)
    .map((r) => {
      const [why, next] = reasons[r.why] || ['matches no blocked action in this chat', nothing];
      return `${r.code} ${why}: ${next}`;
    });
  const none = codes.length > 1 ? ' Nothing was confirmed, not even the other codes in that reply: ask the developer to send the reply again with only the codes they mean.' : ' Nothing was confirmed.';
  return `The developer sent "confirm ${codes.join(' ')}", but ${bad.join(' ')}${none}`;
}

// A Claude Code cloud session (CLAUDE_CODE_REMOTE=true) asks by code too, since its auto mode lets no
// prompt reach the developer (lib/guard-core.js cloudAsk). Its codes are bound to the session id, and
// the developer's reply arrives on UserPromptSubmit, Claude Code's own envelope only: a laptop session,
// Grok or Cursor running this file gets nothing from this path. Prints nothing unless it confirmed.
function claudeCloud(payload, env = process.env) {
  if (!payload || env.CLAUDE_CODE_REMOTE !== 'true' || payload.hook_event_name !== 'UserPromptSubmit') return null;
  if (['hookEventName', 'conversation_id', 'cursor_version'].some((k) => k in payload) || env.GROK_HOOK_EVENT || env.CURSOR_VERSION) return null;
  if (typeof payload.session_id !== 'string' || !payload.session_id) return null;
  const confirmations = require('./lib/confirmations.js');
  const codes = confirmations.parseConfirm(payload.prompt);
  if (!codes) return null;
  const all = confirmations.confirmAll(codes, { conversationId: payload.session_id, userEmail: '' });
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: message(codes, all) } };
}

let done = false;
function finish() {
  if (done) return;
  done = true;
  const out = { continue: true };
  let payload;
  try {
    payload = JSON.parse(decode(Buffer.concat(chunks)));
  } catch {
    payload = null;
  }
  if (payload && payload.hook_event_name === 'UserPromptSubmit') {
    try {
      const cloud = claudeCloud(payload);
      if (cloud) process.stdout.write(JSON.stringify(cloud));
    } catch {
      // never block the developer's message
    }
    process.exitCode = 0;
    return;
  }
  try {
    // Only Cursor's own prompt event: a hand-fed stdin is not the developer typing.
    if (payload && payload.hook_event_name === 'beforeSubmitPrompt') {
      const confirmations = require('./lib/confirmations.js');
      const codes = confirmations.parseConfirm(payload.prompt);
      if (codes) {
        const all = confirmations.confirmAll(codes, {
          conversationId: typeof payload.conversation_id === 'string' ? payload.conversation_id : '',
          userEmail: typeof payload.user_email === 'string' ? payload.user_email : '',
        });
        out.additional_context = message(codes, all);
      }
    }
  } catch {
    // never block the developer's message
  }
  process.stdout.write(JSON.stringify(out));
  process.exitCode = 0;
}
