#!/usr/bin/env node
// Marshal: one tool-neutral source for the agent setup of every repo, rendered into each
// tool's own files (Claude Code, Cursor, Grok Build) and checked in CI.
//
// From a Marshal checkout (upstream):
//   node sync.js install --repo <path> [--adopt]              install or update in one step (docs/INSTALL-AND-USE.md)
//   node sync.js init --repo <path> [--yes]                   a new repo's repo.json and starter agents
//   node sync.js update --repo <path> [--adopt] [--dry-run]   vendor + install + render + lock
// From a repo (vendored copy in .agent-tooling/):
//   node .agent-tooling/sync.js render        re-render after editing .agent-tooling/repo.json
//   node .agent-tooling/sync.js check         offline drift check (CI); exit 1 on any finding
//   node .agent-tooling/sync.js doctor [--fix] what this machine still needs (Grok trust, ...)
//
// Node builtins only, so it runs before any dependency install. See docs/REFERENCE.md.

'use strict';

const path = require('node:path');
const render = require('./lib/render.js');
const { check } = require('./lib/check.js');
const { doctor } = require('./lib/doctor.js');

const [cmd, ...args] = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f) => {
  const i = args.indexOf(f);
  return i === -1 ? null : args[i + 1];
};

const ctx = render.toolContext(__dirname);
// Vendored: the repo is the directory holding .agent-tooling/. Upstream: --repo is required.
function repoRoot() {
  const given = opt('--repo');
  if (given) return path.resolve(given);
  if (!ctx.upstream && path.basename(__dirname) === render.VENDOR_DIR) return path.dirname(__dirname);
  throw new Error('name the repo: --repo <path>');
}

function main() {
  switch (cmd) {
    case 'install': {
      const r = require('./lib/install.js').install(ctx, repoRoot(), { adopt: has('--adopt') });
      console.log(r.text);
      return r.ok ? 0 : 1;
    }
    case 'init': {
      const r = require('./lib/init.js').init(ctx, repoRoot(), { yes: has('--yes') });
      console.log(r.text);
      return r.ok ? 0 : 1;
    }
    case 'update': {
      const r = render.update(ctx, repoRoot(), { adopt: has('--adopt'), dryRun: has('--dry-run') });
      console.log(JSON.stringify(r, null, 2));
      return 0;
    }
    case 'render': {
      console.log(JSON.stringify(render.renderInPlace(ctx, repoRoot()), null, 2));
      return 0;
    }
    case 'check': {
      const root = repoRoot();
      const findings = check(ctx, root);
      if (!findings.length) {
        console.log(`marshal check: clean (${path.basename(root)})`);
        return 0;
      }
      console.error(`marshal check: ${findings.length} finding(s)\n  - ${findings.join('\n  - ')}`);
      return 1;
    }
    case 'doctor': {
      const root = repoRoot();
      console.log(`marshal doctor (${root})\n${doctor(ctx, root, { fix: has('--fix') }).join('\n')}`);
      return 0;
    }
    default:
      console.error('Usage: sync.js install --repo <path> [--adopt] | init --repo <path> [--yes] | update --repo <path> [--adopt] [--dry-run] | render | check | doctor [--fix]');
      return 2;
  }
}

try {
  process.exitCode = main();
} catch (e) {
  console.error(`marshal: ${e.message}`);
  process.exitCode = 1;
}
