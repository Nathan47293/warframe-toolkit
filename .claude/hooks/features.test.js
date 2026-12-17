#!/usr/bin/env node
// Tests for lib/features.js: the keys `git config --global agent.features` ticks, read from a global
// git config of the test's own: unset, all, none, any case and separator, and unknown keys ignored;
// the raw setting, the checklist of eight rows and the script run directly.
// Vendored by Marshal's sync.js; run directly or through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { KEYS, ROWS, features, raw, parse, checklist, names } = require('./lib/features.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'features-'));
// The keys a global config holding `value` ticks (null: no agent.features at all), sorted.
const ticked = (value) => {
  const file = path.join(tmp, `${total}.gitconfig`);
  fs.writeFileSync(file, value === null ? '' : `[agent]\n\tfeatures = ${value}\n`);
  return [...features({ ...process.env, GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' })].sort().join(',');
};
try {
  check(KEYS.join() === 'tasks,autopilot,cloud,jira,ship,parallel,grill,lean', 'the keys are the full set, so the setting never changes meaning');
  check(ticked(null) === '', 'unset: no feature');
  check(ticked('all') === [...KEYS].sort().join() && ticked('ALL') === [...KEYS].sort().join(), 'all, in any case: every key');
  check(ticked('none') === '', 'none: no feature');
  check(ticked('Jira, SHIP  tasks') === 'jira,ship,tasks', 'any case, commas and spaces');
  check(ticked('jira,,bogus parallels') === 'jira', 'an unknown key (or a near miss) is ignored');

  // The raw setting, the checklist and its rows, and the script run directly.
  const gc = (value) => {
    const file = path.join(tmp, `raw-${total}.gitconfig`);
    fs.writeFileSync(file, value === null ? '' : `[agent]\n\tfeatures = ${value}\n`);
    return { ...process.env, GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' };
  };
  check(raw(gc(null)) === null && raw(gc('none')) === 'none' && raw(gc('Tasks, jira')) === 'Tasks, jira', 'raw: unset is null, a value comes back as written');
  check(ROWS.map((r) => r.key).join() === KEYS.join() && ROWS.filter((r) => r.suggested).map((r) => r.key).join() === 'autopilot,lean', 'the checklist rows follow the keys, and only autopilot and lean are suggested');
  check(checklist().split('\n').length === 8 && checklist().startsWith('1. Task wrap-up (`tasks`): ') && checklist().includes('(suggested)'), 'checklist: eight numbered rows, the suggested ones marked');
  check(checklist(parse('tasks')).startsWith('1. [x] Task wrap-up') && checklist(parse('tasks')).includes('2. [ ] Context autopilot') && !checklist(parse('tasks')).includes('suggested'), 'checklist with ticks: each row marked, no suggestion');
  check(names(parse('lean jira')).join() === 'Jira tracking,Lean-code rules', 'names: the ticked features, in checklist order');
  const printed = spawnSync(process.execPath, [path.join(__dirname, 'lib', 'features.js')], { encoding: 'utf8', env: gc('lean') });
  check(printed.status === 0 && printed.stdout.includes('git config --global agent.features: "lean"') && printed.stdout.includes('8. [x] Lean-code rules') && printed.stdout.includes('1. [ ] Task wrap-up'), `run directly, it prints the checklist with the ticks (${printed.stdout.slice(0, 120)})`);
  check(spawnSync(process.execPath, [path.join(__dirname, 'lib', 'features.js')], { encoding: 'utf8', env: gc(null) }).stdout.includes('agent.features: unset'), 'run directly with nothing set, it says unset');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`features: ${pass}/${total} cases passed`);
