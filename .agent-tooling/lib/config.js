'use strict';
// Loads and validates a repo's hand-owned `.agent-tooling/repo.json`. Strict on purpose: an
// unknown key is almost always a typo, and a typo in this file silently changes what a guard
// allows. The runtime reader the guards use (assets/.claude/hooks/lib/repo-config.js) applies the
// same defaults; this one also checks everything the generator consumes.

const path = require('node:path');
const { readText } = require('./fsutil.js');

const TOP = ['$schema', 'schemaVersion', 'name', 'tools', 'branches', 'ci', 'jira', 'mcp', 'ec2', 'hooks', 'claude', 'worktrees', 'skills', 'checks', 'workflow', 'productionWorkflows', 'secrets', 'scripts'];
// A workflow file name in .github/workflows (the guards' repo-config.js uses the same pattern).
const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*[.]ya?ml$/;
// jira.js sends the developer's token to this site only: an Atlassian one, no user, port or path.
const JIRA_SITE = /^https:\/\/[a-z0-9][a-z0-9-]*\.atlassian\.net\/?$/i;
// A Jira issue key (the guards' repo-config.js uses the same pattern).
const JIRA_ISSUE_KEY = /^[A-Z][A-Z0-9]+-[1-9]\d*$/;
// A Jira custom field id (the guards' repo-config.js uses the same pattern).
const SPRINT_FIELD = /^customfield_\d+$/;
const TIERS = ['prod', 'staging', 'dev'];
// What ssm-run.js reads from `ec2` and from each of its targets.
const EC2_KEYS = ['region', 'localTargetsFile', 'targets'];
const TARGET_KEYS = ['tier', 'name', 'filters', 'local', 'instanceId', 'region'];
const ALIAS = /^[a-z][a-z0-9-]{0,30}$/;
// An AWS region name (eu-west-1, us-gov-west-1): the doctor's login check puts it on a shell line.
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const BRANCH = /^[A-Za-z0-9._/-]+$/;
const PACKAGE_KEYS = ['label', 'paths', 'cwd', 'quick', 'verify', 'prePush', 'needs', 'note'];
// Windows PowerShell 5.1 rejects `&&` and `||`, and `;` chains hide a failing step's exit code, so a
// command is one command; a working directory goes in `cwd`.
const CHAINED = /&&|\|\||;/;
// A ready-made script becomes a pre-approved command prefix in every tool, so it is one plain command:
// no pipe, redirect, substitution, variable or line break that could carry a second one.
const SHELL_META = /[|&;<>`$\r\n]/;
const PLACEHOLDER = /<[A-Za-z][\w.:-]*>/g;
// Each word of a script's pre-approved prefix: no wildcard, quote, bracket or backslash, which would
// widen the rule or break its syntax.
const PREFIX_WORD = /^[\w./:@=+,-]+$/;
// A prefix may not end on one of these: each runs whatever follows it, so the rule would pre-approve
// any code.
const LAUNCHERS = [
  'run', 'exec', 'x', 'dlx', '/c', 'tsx', 'ts-node', 'node', 'npx', 'bunx', 'npm', 'pnpm', 'yarn', 'bun', 'deno',
  'bash', 'sh', 'zsh', 'python', 'python3', 'py', 'perl', 'ruby', 'env', 'timeout', 'xargs', 'nohup', 'sudo', 'eval', 'source',
  'cmd', 'call', 'pwsh', 'powershell', 'uv', 'uvx', 'pipenv', 'poetry', 'conda', 'wsl',
];

// Read and written relative to the repo root, so it must stay inside the repo.
const relInRepo = (f) => typeof f === 'string' && f.trim() !== '' && !path.isAbsolute(f) && !path.win32.isAbsolute(f) && !/^[A-Za-z]:/.test(f) && !f.split(/[\\/]/).includes('..');

// A check command: "a string run from the repo root", or { "run": "...", "cwd": "repo/relative" }.
function commandProblems(at, list, { required = false } = {}) {
  if (list === undefined && !required) return [];
  if (!Array.isArray(list) || (required && !list.length)) return [`${at} must be a${required ? ' non-empty' : ''} list of commands`];
  const p = [];
  list.forEach((c, i) => {
    const run = typeof c === 'string' ? c : c && typeof c === 'object' && !Array.isArray(c) ? c.run : undefined;
    if (typeof run !== 'string' || !run.trim()) return p.push(`${at}[${i}] must be a command string or { "run", "cwd" }`);
    if (CHAINED.test(run)) p.push(`${at}[${i}] chains commands ("${run.slice(0, 50)}"): list each one separately and put a directory in "cwd" (Windows PowerShell 5.1 rejects && and ||)`);
    if (typeof c === 'object') {
      for (const k of Object.keys(c)) if (!['run', 'cwd'].includes(k)) p.push(`${at}[${i}]: unknown key "${k}"`);
      if (c.cwd !== undefined && !relInRepo(c.cwd)) p.push(`${at}[${i}].cwd must be a repo-relative directory`);
    }
  });
  return p;
}

function checksProblems(checks) {
  const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!obj(checks)) return ['"checks" must be an object: { "packages": {...}, "always", "full", "run" }'];
  const p = [];
  for (const k of Object.keys(checks)) if (!['packages', 'always', 'full', 'run'].includes(k)) p.push(`"checks": unknown key "${k}"`);
  if (!obj(checks.packages) || !Object.keys(checks.packages).length) p.push('"checks.packages" must map each package id to its checks');
  else {
    const ids = Object.keys(checks.packages);
    for (const [id, pk] of Object.entries(checks.packages)) {
      const at = `"checks.packages.${id}"`;
      if (!obj(pk)) {
        p.push(`${at} must be an object`);
        continue;
      }
      for (const k of Object.keys(pk)) if (!PACKAGE_KEYS.includes(k)) p.push(`${at}: unknown key "${k}" (allowed: ${PACKAGE_KEYS.join(', ')})`);
      for (const k of ['label', 'note']) if (pk[k] !== undefined && (typeof pk[k] !== 'string' || !pk[k].trim())) p.push(`${at}.${k} must be a string`);
      if (pk.paths !== undefined && (!Array.isArray(pk.paths) || !pk.paths.length || !pk.paths.every(relInRepo))) p.push(`${at}.paths must list repo-relative paths`);
      if (pk.cwd !== undefined && !relInRepo(pk.cwd)) p.push(`${at}.cwd must be a repo-relative directory`);
      p.push(...commandProblems(`${at}.verify`, pk.verify, { required: true }), ...commandProblems(`${at}.quick`, pk.quick), ...commandProblems(`${at}.prePush`, pk.prePush));
      if (pk.needs !== undefined) {
        if (!Array.isArray(pk.needs)) p.push(`${at}.needs must list package ids`);
        else for (const n of pk.needs) if (n === id || !ids.includes(n)) p.push(`${at}.needs: "${n}" is not another package in "checks.packages"`);
      }
    }
  }
  p.push(...commandProblems('"checks.always"', checks.always), ...commandProblems('"checks.full"', checks.full));
  if (checks.run !== undefined) {
    const r = checks.run;
    if (!obj(r) || typeof r.command !== 'string' || !r.command.trim()) p.push('"checks.run" must be { "command", "cwd"?, "note"? }');
    else {
      for (const k of Object.keys(r)) if (!['command', 'cwd', 'note'].includes(k)) p.push(`"checks.run": unknown key "${k}"`);
      if (CHAINED.test(r.command)) p.push('"checks.run.command" must be one command (put a directory in "cwd")');
      if (r.cwd !== undefined && !relInRepo(r.cwd)) p.push('"checks.run.cwd" must be a repo-relative directory');
    }
  }
  return p;
}

function load(repoRoot, { knownTools, knownServers }) {
  const file = path.join(repoRoot, '.agent-tooling', 'repo.json');
  const text = readText(file);
  if (text === null) throw new Error(`${file} not found. Create it first: node <path-to>/marshal/sync.js init --repo <path> (docs/ADD-A-REPO.md in Marshal).`);
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (e) {
    throw new Error(`.agent-tooling/repo.json is not valid JSON: ${e.message}`);
  }
  const problems = validate(cfg, { knownTools, knownServers });
  if (problems.length) throw new Error(`.agent-tooling/repo.json:\n  - ${problems.join('\n  - ')}`);
  return withDefaults(cfg);
}

// What a repo.json may leave out, filled in as the guards' runtime reader (repo-config.js) fills it, so
// the smallest valid file is { schemaVersion, name, branches: { production } }.
const DEFAULT_TOOLS = ['claude', 'cursor', 'grok'];
function withDefaults(cfg) {
  const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (!obj(cfg)) return cfg;
  const out = { ...cfg };
  if (out.tools === undefined) out.tools = DEFAULT_TOOLS.slice();
  if (obj(out.branches) && out.branches.integration === undefined) out.branches = { ...out.branches, integration: null };
  if (out.ci === undefined) out.ci = {};
  if (obj(out.ci) && out.ci.requiredChecks === undefined) out.ci = { ...out.ci, requiredChecks: [] };
  if (out.mcp === undefined) out.mcp = {};
  if (obj(out.mcp) && out.mcp.servers === undefined) out.mcp = { ...out.mcp, servers: [] };
  return out;
}

// The context autopilot's range on a 1M-window model, in tokens: the agent is told at `start` and
// compaction runs by `deadline`. Claude Code's own window is generated as start + 33k (it compacts
// 33k below its window), so start can be at most 967k.
function compactionProblems(c) {
  if (c === null || typeof c !== 'object' || Array.isArray(c)) return ['"claude.compaction" must be an object: { "start": 550000, "deadline": 650000 }'];
  const p = [];
  for (const k of Object.keys(c)) if (!['start', 'deadline'].includes(k)) p.push(`unknown key "claude.compaction.${k}" (allowed: start, deadline)`);
  const whole = (n) => Number.isInteger(n) && n > 0;
  if (!whole(c.start) || !whole(c.deadline)) return p.concat('"claude.compaction.start" and ".deadline" must both be whole numbers of tokens');
  if (c.start < 100000) p.push('"claude.compaction.start" must be at least 100000 (Claude Code takes no window below 100k)');
  if (c.start + 33000 > 1000000) p.push('"claude.compaction.start" must be at most 967000: Claude Code compacts 33k below its window, which tops out at 1M');
  if (c.deadline <= c.start) p.push('"claude.compaction.deadline" must be above "start"');
  if (c.deadline > 990000) p.push('"claude.compaction.deadline" must leave room below the 1M limit (at most 990000)');
  return p;
}

// The part of a ready-made script's command that is pre-approved: everything before its first flag
// or placeholder (lib/model.js renders it as an allow rule).
function scriptPrefix(command) {
  const words = String(command).trim().split(/\s+/);
  const at = words.findIndex((w) => w.startsWith('-') || w.startsWith('<'));
  return words.slice(0, at === -1 ? words.length : at).join(' ');
}

// The commands every tool asks before, whatever else is allowed: a production box, a raw SSM call
// and a Jira delete (lib/model.js renders them as ask rules).
function askPrefixes(cfg) {
  const targets = (cfg && cfg.ec2 && cfg.ec2.targets) || {};
  const asks = Object.entries(targets)
    .filter(([, t]) => t && t.tier === 'prod')
    .map(([alias]) => `node .claude/scripts/ssm-run.js ${alias}`);
  if (Object.keys(targets).length) asks.push('aws ssm send-command', 'aws ssm start-session');
  if (cfg && cfg.jira) asks.push('node .claude/scripts/jira.js delete');
  return asks;
}

// A command as the shell resolves it, so another spelling of the same thing compares equal: each path
// in posix form (backslashes to slashes, ./ and duplicate slashes dropped), the program without .exe
// or .cmd, and all of it in lower case (Windows matches file and program names in any case).
const canonical = (command) =>
  command
    .split(' ')
    .map((w, i) => {
      let c = w.toLowerCase().replace(/\\/g, '/');
      if (c.includes('/')) c = path.posix.normalize(c);
      return i === 0 ? c.replace(/\.(exe|cmd)$/, '') : c;
    })
    .join(' ');

// The command a wrapper runs, so a wrapped asked command is judged as the bare one: `env` (with -i,
// -u NAME, NAME=value), `command`, `nice` (-n N), `timeout` (its options and duration), `sudo` (its
// options), `npx` (--yes), `nohup`, `time` and leading NAME=value words come off, and `bash -c "..."`
// (sh, zsh) is read as what it runs.
const WRAPPER_VALUE_OPTS = { env: ['-u', '--unset', '-C', '--chdir', '-S', '--split-string'], nice: ['-n', '--adjustment'], timeout: ['-s', '--signal', '-k', '--kill-after'], sudo: ['-u', '--user', '-g', '--group', '-C', '-D', '-h', '-p', '-r', '-t', '-U'], npx: ['-p', '--package', '-c', '--call'] };
function unwrapped(command) {
  let words = String(command).trim().split(/\s+/);
  for (let guard = 0; guard < 20 && words.length; guard++) {
    const w = words[0].toLowerCase().replace(/\.(exe|cmd)$/, '');
    if (/^[A-Za-z_]\w*=/.test(words[0])) words = words.slice(1);
    else if (['env', 'command', 'nice', 'timeout', 'sudo', 'npx', 'nohup', 'time'].includes(w)) {
      let i = 1;
      while (i < words.length && (words[i].startsWith('-') || (w === 'env' && /^[A-Za-z_]\w*=/.test(words[i])))) i += (WRAPPER_VALUE_OPTS[w] || []).includes(words[i]) ? 2 : 1;
      if (w === 'timeout' && i < words.length) i++; // its duration
      words = words.slice(i);
    } else if (['bash', 'sh', 'zsh'].includes(w) && /^-[a-z]*c[a-z]*$/.test(words[1] || '')) {
      words = words.slice(2).join(' ').replace(/^(["'])([\s\S]*)\1$/, '$2').trim().split(/\s+/);
    } else break;
  }
  return words.join(' ');
}

// Why a ready-made script's command may not become a pre-approved prefix, or null when it may. The
// rule must name the fixed thing that runs (a repo-relative file or a fixed script name), so nothing
// the agent fills in later can widen it.
function scriptCommandProblem(command, cfg) {
  // A placeholder such as <address> is for the agent to fill in, not a redirect.
  if (SHELL_META.test(command.replace(PLACEHOLDER, ''))) return 'must be one plain command, with no |, &, ;, <, >, backtick, $ or line break (a <placeholder> is fine): its prefix is pre-approved';
  const words = command.trim().split(/\s+/);
  const pw = scriptPrefix(command).split(' ');
  if (pw.length < 2) return 'needs at least two words before its first flag (for example "npm run email:preview"): a bare program would pre-approve everything it runs';
  if ((words[pw.length] || '').startsWith('<')) return 'must name the fixed file or script it runs before any <placeholder> (for example "node scripts/preview.js --to <address>"): a placeholder there would pre-approve any file or script';
  const odd = pw.find((w) => !PREFIX_WORD.test(w));
  if (odd) return `has "${odd}" before its first flag: only letters, digits and . / : @ = + , - _ may appear there (no wildcard, quote or bracket), since that part is pre-approved`;
  const away = pw.find((w) => w.includes('..') || (w.includes('/') && !relInRepo(w)));
  if (away) return `has "${away}" before its first flag: a path there must stay inside the repo (relative, no ".."), since that part is pre-approved`;
  const last = pw[pw.length - 1];
  if (LAUNCHERS.includes(last.toLowerCase().replace(/\.(exe|cmd)$/, ''))) return `ends its pre-approved part on "${last}", which runs whatever follows: name the file or script it runs before the first flag or placeholder`;
  const prefix = canonical(pw.join(' '));
  // A wrapper in front (`env aws ssm send-command`) still runs the asked command.
  const inner = canonical(scriptPrefix(unwrapped(command)));
  const asked = askPrefixes(cfg).map(canonical).find((a) => [prefix, inner].some((p) => p === a || p.startsWith(`${a} `) || a.startsWith(`${p} `)));
  if (asked) return `would pre-approve "${asked}", which every tool asks before`;
  // ssm-run.js however it is reached (through another launcher, or as `ssm-run`, which node resolves
  // to the same file) only on a box the repo marks as non-production: in Claude Code and Grok the
  // permission ask is the only gate before a production box (check-git-policy.js judgeSsmRun).
  const targets = (cfg.ec2 && cfg.ec2.targets) || {};
  const nonProd = (alias) => Object.prototype.hasOwnProperty.call(targets, alias) && Boolean(targets[alias]) && TIERS.includes(targets[alias].tier) && targets[alias].tier !== 'prod';
  const ssm = prefix.split(' ').findIndex((w, i) => /^ssm-run(\.js)?$/.test(path.posix.basename(w)) && !nonProd(pw[i + 1]));
  if (ssm !== -1) return `runs ssm-run.js on "${pw[ssm + 1] || 'any target'}", which "ec2.targets" does not mark as non-production: a production box asks every time`;
  const prod = (Array.isArray(cfg.productionWorkflows) ? cfg.productionWorkflows : []).map((f) => String(f).toLowerCase());
  const deploy = pw.find((w) => prod.includes(w.toLowerCase()));
  if (deploy) return `would pre-approve starting "${deploy}", a production workflow the git-policy guard asks before`;
  return null;
}

// An optional list of objects, each with exactly these fields, every one a non-empty string.
function listProblems(list, at, keys) {
  if (list === undefined) return [];
  const ok = (x) => x !== null && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).every((k) => keys.includes(k)) && keys.every((k) => typeof x[k] === 'string' && x[k].trim());
  if (!Array.isArray(list) || !list.every(ok)) return [`${at} must list { ${keys.map((k) => `"${k}"`).join(', ')} } objects, each field a non-empty string`];
  const names = list.map((x) => x.name.trim().toLowerCase());
  const dupes = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
  return dupes.length ? [`${at} names ${dupes.join(', ')} more than once`] : [];
}

function validate(raw, { knownTools = [], knownServers = [] } = {}) {
  const p = [];
  const obj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const strings = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && x);
  if (!obj(raw)) return ['must be a JSON object'];
  const cfg = withDefaults(raw);
  for (const k of Object.keys(cfg)) if (!TOP.includes(k)) p.push(`unknown key "${k}" (allowed: ${TOP.join(', ')})`);
  if (cfg.schemaVersion !== 1) p.push('"schemaVersion" must be 1');
  if (typeof cfg.name !== 'string' || !cfg.name.trim()) p.push('"name" must be the repo\'s display name');
  if (!strings(cfg.tools) || !cfg.tools.length) p.push('"tools" must list at least one tool');
  else for (const t of cfg.tools) if (!knownTools.includes(t)) p.push(`"tools": no adapter for "${t}" (have: ${knownTools.join(', ')})`);

  const b = cfg.branches;
  if (!obj(b)) p.push('"branches" must be an object');
  else {
    for (const k of Object.keys(b)) if (!['production', 'integration', 'tempPrefixes', 'productionDeploysOnMerge'].includes(k)) p.push(`"branches": unknown key "${k}"`);
    if (typeof b.production !== 'string' || !BRANCH.test(b.production)) p.push('"branches.production" must be a branch name');
    if (b.integration !== null && (typeof b.integration !== 'string' || !BRANCH.test(b.integration))) p.push('"branches.integration" must be a branch name or null');
    if (b.tempPrefixes !== undefined && !strings(b.tempPrefixes)) p.push('"branches.tempPrefixes" must be a list of prefixes');
    // A merge into the production branch deploys it: the git-policy guard then asks once.
    if (b.productionDeploysOnMerge !== undefined && typeof b.productionDeploysOnMerge !== 'boolean') p.push('"branches.productionDeploysOnMerge" must be true or false');
  }
  if (!obj(cfg.ci) || !strings(cfg.ci.requiredChecks || [])) p.push('"ci.requiredChecks" must list the check names a PR needs green (e.g. ["ci"])');
  if (cfg.jira !== undefined && cfg.jira !== null) {
    if (!obj(cfg.jira) || typeof cfg.jira.projectKey !== 'string' || !/^[A-Z][A-Z0-9]+$/.test(cfg.jira.projectKey)) p.push('"jira" must be null or { "projectKey": "ABC", "bugIssueType"?, "reviewStatus"?, "onHoldStatus"?, "site"?, "epics"?, "sprintField"? }');
    else {
      for (const k of Object.keys(cfg.jira)) if (!['projectKey', 'bugIssueType', 'reviewStatus', 'onHoldStatus', 'site', 'epics', 'sprintField'].includes(k)) p.push(`"jira": unknown key "${k}"`);
      // The epics every new task or story goes under; the Jira create guard reads the same list.
      if (cfg.jira.epics !== undefined) {
        const e = cfg.jira.epics;
        if (!Array.isArray(e) || e.some((x) => !obj(x) || Object.keys(x).some((k) => !['key', 'name'].includes(k)) || typeof x.key !== 'string' || !JIRA_ISSUE_KEY.test(x.key) || typeof x.name !== 'string' || !x.name.trim())) {
          p.push('"jira.epics" must list the project\'s epics as { "key": "ABC-1", "name": "Platform" }');
        } else {
          const keys = e.map((x) => x.key.toUpperCase());
          const dupes = [...new Set(keys.filter((k, i) => keys.indexOf(k) !== i))];
          if (dupes.length) p.push(`"jira.epics" names ${dupes.join(', ')} more than once`);
        }
      }
      // The field that carries an issue's sprint: every task or story the agent creates joins the active one.
      if (cfg.jira.sprintField !== undefined && (typeof cfg.jira.sprintField !== 'string' || !SPRINT_FIELD.test(cfg.jira.sprintField))) p.push('"jira.sprintField" must be the sprint field\'s id (e.g. "customfield_10020")');
      // onHoldStatus: the board's on-hold status (e.g. "Pending"), which Jira counts as In Progress.
      for (const k of ['bugIssueType', 'reviewStatus', 'onHoldStatus']) if (cfg.jira[k] !== undefined && (typeof cfg.jira[k] !== 'string' || !cfg.jira[k].trim())) p.push(`"jira.${k}" must be the name Jira uses`);
      if (cfg.jira.site !== undefined && (typeof cfg.jira.site !== 'string' || !JIRA_SITE.test(cfg.jira.site))) p.push('"jira.site" must be https://<name>.atlassian.net (no user, port or path): jira.js sends the developer\'s token there');
      // The bug-workflow skill files and moves tickets through the Atlassian MCP server.
      if (obj(cfg.mcp) && Array.isArray(cfg.mcp.servers) && !cfg.mcp.servers.includes('atlassian')) p.push('"jira" needs "atlassian" in "mcp.servers": the bug-workflow skill works the tickets through it');
    }
  }
  if (!obj(cfg.mcp) || !strings(cfg.mcp.servers)) p.push('"mcp.servers" must list catalog server names');
  else {
    for (const k of Object.keys(cfg.mcp)) if (k !== 'servers') p.push(`"mcp": unknown key "${k}" (allowed: servers)`);
    for (const s of cfg.mcp.servers) if (!knownServers.includes(s)) p.push(`"mcp.servers": "${s}" is not in the catalog (have: ${knownServers.join(', ')})`);
  }

  if (cfg.ec2 !== undefined && cfg.ec2 !== null) {
    const e = cfg.ec2;
    if (!obj(e) || !obj(e.targets)) p.push('"ec2" must be null or { "region", "targets": { "<alias>": {...} } }');
    else {
      for (const k of Object.keys(e)) if (!EC2_KEYS.includes(k)) p.push(`"ec2": unknown key "${k}" (allowed: ${EC2_KEYS.join(', ')})`);
      if (e.region !== undefined && (typeof e.region !== 'string' || !AWS_REGION.test(e.region))) p.push('"ec2.region" must be an AWS region name, such as eu-west-1');
      // It is gitignored by path and read relative to the repo root, so it must stay inside the repo.
      if (e.localTargetsFile !== undefined && !relInRepo(e.localTargetsFile)) p.push('"ec2.localTargetsFile" must be a repo-relative path');
      for (const [alias, t] of Object.entries(e.targets)) {
        const at = `"ec2.targets.${alias}"`;
        if (!ALIAS.test(alias)) p.push(`${at}: aliases are lowercase words (they end up in permission rules)`);
        if (!obj(t)) {
          p.push(`${at} must be an object`);
          continue;
        }
        for (const k of Object.keys(t)) if (!TARGET_KEYS.includes(k)) p.push(`${at}: unknown key "${k}" (allowed: ${TARGET_KEYS.join(', ')})`);
        // ssm-run.js reads a target's own region before ec2.region.
        if (t.region !== undefined && (typeof t.region !== 'string' || !AWS_REGION.test(t.region))) p.push(`${at}.region must be an AWS region name, such as eu-west-1`);
        if (!TIERS.includes(t.tier)) p.push(`${at}.tier must be one of ${TIERS.join(', ')}`);
        const ways = [Array.isArray(t.filters), typeof t.instanceId === 'string', t.local === true].filter(Boolean).length;
        if (ways !== 1) p.push(`${at} needs exactly one of "filters" (by tag), "local": true (id in ec2.localTargetsFile) or "instanceId"`);
        if (t.local === true && !e.localTargetsFile) p.push(`${at} is local, so "ec2.localTargetsFile" must be set`);
        if (Array.isArray(t.filters) && !strings(t.filters)) p.push(`${at}.filters must be AWS CLI filter strings`);
      }
    }
  }
  if (cfg.hooks !== undefined) {
    if (!obj(cfg.hooks)) p.push('"hooks" must be an object of per-tool extra hooks');
    else {
      for (const [tool, events] of Object.entries(cfg.hooks)) {
        if (!knownTools.includes(tool)) p.push(`"hooks.${tool}": no such tool`);
        if (!obj(events)) {
          p.push(`"hooks.${tool}" must map event names to handler lists`);
          continue;
        }
        for (const [ev, list] of Object.entries(events)) {
          if (!Array.isArray(list) || list.some((h) => !obj(h) || typeof h.command !== 'string')) p.push(`"hooks.${tool}.${ev}" must be a list of { "command": ... }`);
        }
      }
    }
  }
  if (cfg.claude !== undefined && (!obj(cfg.claude) || (cfg.claude.settings !== undefined && !obj(cfg.claude.settings)))) p.push('"claude.settings" must be an object merged into .claude/settings.json');
  if (cfg.claude && obj(cfg.claude.settings)) {
    for (const k of ['permissions', 'hooks', 'autoCompactWindow', 'attribution', 'includeCoAuthoredBy']) if (k in cfg.claude.settings) p.push(`"claude.settings.${k}" is generated; do not pass it through`);
  }
  if (cfg.claude && cfg.claude.compaction !== undefined) p.push(...compactionProblems(cfg.claude.compaction));
  for (const k of Object.keys(obj(cfg.claude) ? cfg.claude : {})) if (!['settings', 'compaction'].includes(k)) p.push(`unknown key "claude.${k}" (allowed: settings, compaction)`);
  if (cfg.worktrees !== undefined && (!obj(cfg.worktrees) || (cfg.worktrees.rebuildable !== undefined && !strings(cfg.worktrees.rebuildable)))) p.push('"worktrees.rebuildable" must list directory names or "*.suffix" patterns');
  if (cfg.skills !== undefined && (!obj(cfg.skills) || (cfg.skills.exclude !== undefined && !strings(cfg.skills.exclude)))) p.push('"skills.exclude" must list skill names');
  if (cfg.checks !== undefined) p.push(...checksProblems(cfg.checks));
  // The workflows that reach production: the git-policy guard asks before any of them starts.
  if (cfg.productionWorkflows !== undefined) {
    const list = cfg.productionWorkflows;
    if (!Array.isArray(list) || list.some((f) => typeof f !== 'string' || !WORKFLOW_FILE.test(f))) p.push('"productionWorkflows" must list workflow file names in .github/workflows (e.g. ["deploy-production.yml"])');
    else {
      const seen = list.map((f) => f.toLowerCase());
      const dupes = [...new Set(seen.filter((f, i) => seen.indexOf(f) !== i))];
      if (dupes.length) p.push(`"productionWorkflows" names ${dupes.join(', ')} more than once`);
    }
  }
  // Where the repo's secrets live, and its ready-made commands (an email preview, say): both render
  // into AGENTS.md's repo facts, and each script's command prefix is pre-approved in every tool.
  p.push(...listProblems(cfg.secrets, '"secrets"', ['name', 'store', 'purpose']));
  const scriptProblems = listProblems(cfg.scripts, '"scripts"', ['name', 'command', 'purpose']);
  p.push(...scriptProblems);
  if (!scriptProblems.length && cfg.scripts) {
    cfg.scripts.forEach((x, i) => {
      const why = scriptCommandProblem(x.command, cfg);
      if (why) p.push(`"scripts[${i}].command" ${why}`);
    });
  }
  if (cfg.workflow !== undefined) {
    const w = cfg.workflow;
    if (!obj(w)) p.push('"workflow" must be { "passes"?, "openspec"? }');
    else {
      for (const k of Object.keys(w)) if (!['passes', 'openspec'].includes(k)) p.push(`"workflow": unknown key "${k}"`);
      if (w.passes !== undefined && (!strings(w.passes) || !w.passes.length)) p.push('"workflow.passes" must list the build passes in order');
      if (w.openspec !== undefined && typeof w.openspec !== 'boolean') p.push('"workflow.openspec" must be true or false');
    }
  }
  return p;
}

module.exports = { load, validate, withDefaults, scriptPrefix, askPrefixes };
