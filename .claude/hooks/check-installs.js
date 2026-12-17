#!/usr/bin/env node
// Tells Claude Code, as a session starts or resumes, that the repo's dependencies are not installed,
// so it installs them before any other work instead of failing on the first check. Vendored by
// Marshal's sync.js; registered on Claude Code's SessionStart (startup and resume) only.
//
// The marker: a root package-lock.json with no root node_modules. Nothing in a linked worktree (its .git
// is a file: a run's worktree under agent-worktrees/ or .claude/worktrees/, which its setup installs, or
// whose Node resolves the parent checkout's packages), nor when a folder above the root holds a
// node_modules that Node resolves. Nothing for a compaction (the
// context autopilot owns that start) or a cleared session, and nothing under Cursor or Grok, which
// also run Claude Code's hooks: their agents follow the policy's setup rule instead.
//
// ponytail: npm only. A Python environment has no marker this hook can check without spawning a
// tool (pipenv and uv keep theirs outside the repo); the doctor and the policy cover it.
//
// Fast (two file checks, no process) and harmless: any error, or nothing to say, prints nothing and
// exits 0, so it never blocks or fails a session.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isClaudeCode } = require('./context-autopilot.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SOURCES = new Set(['startup', 'resume']);

// A linked worktree's .git is a file pointing at the main checkout's git folder.
function linkedWorktree(root) {
  try {
    return fs.statSync(path.join(root, '.git')).isFile();
  } catch {
    return false;
  }
}

// A node_modules in a folder above the root, which Node's module resolution walks up to.
function parentModules(root) {
  for (let dir = path.dirname(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules'))) return true;
  }
  return false;
}

// The notice for one payload, or null.
function decide(p, { env = process.env, root = ROOT } = {}) {
  if (!isClaudeCode(p, env) || p.hook_event_name !== 'SessionStart' || !SOURCES.has(p.source)) return null;
  if (!fs.existsSync(path.join(root, 'package-lock.json')) || fs.existsSync(path.join(root, 'node_modules'))) return null;
  if (linkedWorktree(root) || parentModules(root)) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: 'Dependencies are not installed here (package-lock.json, but no node_modules): run `npm ci` from the repo root before any other work. Setup is your job: do not ask the developer to install anything.',
    },
  };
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

module.exports = { decide };
