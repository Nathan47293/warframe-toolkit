'use strict';
// Reads this repo's agent-tooling configuration, `.agent-tooling/repo.json`, for the guards and the
// helper scripts. Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.
//
// The guards are byte-identical in every repo. Everything that differs between repos (branch
// names, required CI checks, EC2 targets) lives in repo.json and is read here at run time, so a
// guard never needs templating and a fourth repo is one more config file.
//
// Failure posture: a missing or broken repo.json is reported, never thrown. Callers decide what
// that means for them. A guard treats it as "cannot verify" (ask), never as "nothing to check".

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const CONFIG_REL = path.join('.agent-tooling', 'repo.json');

// Branch prefixes for short-lived work: the ones tools and workflows create, and the feature/, fix/
// and chore/ branches a developer opens one PR from. A branch WITHOUT one of these is treated as
// long-lived (somebody's working branch, the integration branch, main), which is what keeps an agent
// from deleting a branch it does not own without naming any person. A short-lived branch is deleted
// only once provably merged and yours (lib/merged.js); lib/workflow.js keeps the same list.
const DEFAULT_TEMP_PREFIXES = ['wt/', 'claude/', 'cursor/', 'worktree-', 'bugfix/', 'feature/', 'fix/', 'chore/'];

function defaults() {
  return {
    schemaVersion: 1,
    name: '',
    tools: ['claude', 'cursor', 'grok'],
    branches: { production: 'main', integration: null, tempPrefixes: DEFAULT_TEMP_PREFIXES.slice() },
    ci: { requiredChecks: [] },
    jira: null,
    mcp: { servers: [] },
    ec2: null,
    hooks: {},
    claude: {},
    skills: { exclude: [] },
    productionWorkflows: [],
  };
}

// A workflow file name in .github/workflows (lib/config.js uses the same pattern).
const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*[.]ya?ml$/;
// A Jira issue key (lib/config.js uses the same pattern).
const JIRA_ISSUE_KEY = /^[A-Z][A-Z0-9]+-[1-9]\d*$/;
// A Jira custom field id (lib/config.js uses the same pattern).
const SPRINT_FIELD = /^customfield_\d+$/;

// The checkout that contains `dir`. Asks git first, because a linked worktree has its own top
// level and its own copy of repo.json; falls back to walking up for the config file, so a
// fixture or a broken git still resolves.
function findRepoRoot(dir) {
  const start = path.resolve(dir || process.cwd());
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: start,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (top) return path.resolve(top);
  } catch {
    // not a git checkout, or git is missing: walk up instead
  }
  let cur = start;
  for (;;) {
    if (fs.existsSync(path.join(cur, CONFIG_REL))) return cur;
    const up = path.dirname(cur);
    if (up === cur) return null;
    cur = up;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Shallow-validate the parts the runtime reads. The generator validates the whole file
// (lib/config.js); this only refuses shapes that would make a guard misjudge.
function validate(cfg) {
  const problems = [];
  if (!isPlainObject(cfg)) return ['repo.json is not a JSON object'];
  if (cfg.schemaVersion !== 1) problems.push(`unsupported schemaVersion ${JSON.stringify(cfg.schemaVersion)} (expected 1)`);
  const b = cfg.branches;
  if (!isPlainObject(b)) problems.push('"branches" must be an object');
  else {
    if (typeof b.production !== 'string' || !b.production) problems.push('"branches.production" must be a branch name');
    if (b.integration != null && (typeof b.integration !== 'string' || !b.integration)) {
      problems.push('"branches.integration" must be a branch name or null');
    }
    if (b.tempPrefixes != null && (!Array.isArray(b.tempPrefixes) || b.tempPrefixes.some((p) => typeof p !== 'string' || !p))) {
      problems.push('"branches.tempPrefixes" must be a list of non-empty strings');
    }
    // A merge into production asks when this is true; a malformed value must not read as false.
    if (b.productionDeploysOnMerge !== undefined && typeof b.productionDeploysOnMerge !== 'boolean') {
      problems.push('"branches.productionDeploysOnMerge" must be true or false');
    }
  }
  if (cfg.ci != null && (!isPlainObject(cfg.ci) || (cfg.ci.requiredChecks != null && !Array.isArray(cfg.ci.requiredChecks)))) {
    problems.push('"ci.requiredChecks" must be a list');
  }
  // The Jira create guard places every task under one of these; a malformed list must not read as "none".
  const epics = cfg.jira && isPlainObject(cfg.jira) ? cfg.jira.epics : undefined;
  if (epics !== undefined && (!Array.isArray(epics) || epics.some((e) => !isPlainObject(e) || typeof e.key !== 'string' || !JIRA_ISSUE_KEY.test(e.key) || typeof e.name !== 'string'))) {
    problems.push('"jira.epics" must list { "key": "ABC-1", "name": "Platform" } entries');
  }
  const sf = cfg.jira && isPlainObject(cfg.jira) ? cfg.jira.sprintField : undefined;
  if (sf !== undefined && (typeof sf !== 'string' || !SPRINT_FIELD.test(sf))) problems.push('"jira.sprintField" must be a custom field id such as "customfield_10020"');
  // The git-policy guard asks before these start; a malformed list must not read as "none".
  const pw = cfg.productionWorkflows;
  if (pw !== undefined && (!Array.isArray(pw) || pw.some((f) => typeof f !== 'string' || !WORKFLOW_FILE.test(f)))) {
    problems.push('"productionWorkflows" must list workflow file names in .github/workflows');
  }
  return problems;
}

function withDefaults(cfg) {
  const d = defaults();
  const out = { ...d, ...cfg };
  out.branches = { ...d.branches, ...(cfg.branches || {}) };
  if (!Array.isArray(out.branches.tempPrefixes)) out.branches.tempPrefixes = d.branches.tempPrefixes;
  out.ci = { ...d.ci, ...(cfg.ci || {}) };
  if (!Array.isArray(out.ci.requiredChecks)) out.ci.requiredChecks = [];
  out.mcp = { ...d.mcp, ...(cfg.mcp || {}) };
  out.skills = { ...d.skills, ...(cfg.skills || {}) };
  return out;
}

// { root, config, ok, error, missing? }. `config` always carries defaults, so a caller that
// tolerates a missing file can still read e.g. branches.production; `ok` says whether it came from
// the repo, and `missing` tells "there is no repo.json" from "there is one, but it is broken".
function loadRepoConfig(dir) {
  const root = findRepoRoot(dir);
  if (!root) return { root: null, config: defaults(), ok: false, error: 'not inside a repository', missing: true };
  const file = path.join(root, CONFIG_REL);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    const rel = CONFIG_REL.replace(/\\/g, '/');
    if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { root, config: defaults(), ok: false, error: `${rel} not found`, missing: true };
    return { root, config: defaults(), ok: false, error: `${rel} could not be read (${(e && e.code) || 'error'})` };
  }
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    return { root, config: defaults(), ok: false, error: `${CONFIG_REL.replace(/\\/g, '/')} is not valid JSON (${e.message})` };
  }
  const problems = validate(cfg);
  if (problems.length) {
    return { root, config: defaults(), ok: false, error: `${CONFIG_REL.replace(/\\/g, '/')}: ${problems.join('; ')}` };
  }
  return { root, config: withDefaults(cfg), ok: true, error: null };
}

function isTempBranch(config, branch) {
  return typeof branch === 'string' && config.branches.tempPrefixes.some((p) => branch.startsWith(p));
}

module.exports = { loadRepoConfig, findRepoRoot, isTempBranch, defaults, validate, withDefaults, DEFAULT_TEMP_PREFIXES, WORKFLOW_FILE };
