'use strict';
// `sync.js init --repo <path> [--yes]`: the first files of a repo new to Marshal, read from what
// the repo already says about itself (its branches, GitHub's required checks, its workflows, its
// package.json or pyproject.toml). Without --yes it only shows them. With it, it writes
// .agent-tooling/repo.json and the starter scout and verifier, never over a file that exists, prints
// the .gitignore and CI lines the repo still needs, and runs `update --dry-run`.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { readText, writeText, json } = require('./fsutil.js');
const config = require('./config.js');
const render = require('./render.js');
const adapters = require('../adapters/index.js');

const CONFIG = `${render.VENDOR_DIR}/repo.json`;
const INTEGRATION = ['dev', 'Dev', 'develop'];
// A workflow whose file name says it reaches production. Listing one too many only makes starting it ask.
const PRODUCTION_WORKFLOW = /deploy|release|rollback|terraform/i;

function run(cmd, args, cwd) {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20000, windowsHide: true }).trim();
  } catch {
    return null;
  }
}

const parseJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// The status checks GitHub requires on a branch, from branch protection and from rulesets; none when
// gh is missing, logged out or not allowed to read them.
function requiredChecksOf(gh, cwd, branch) {
  const at = encodeURIComponent(branch);
  const classic = parseJson(gh(['api', `repos/{owner}/{repo}/branches/${at}`], cwd));
  const rules = parseJson(gh(['api', `repos/{owner}/{repo}/rules/branches/${at}`], cwd));
  const protection = (classic && classic.protection && classic.protection.required_status_checks) || {};
  const fromRules = (Array.isArray(rules) ? rules : [])
    .filter((r) => r && r.type === 'required_status_checks')
    .flatMap((r) => ((r.parameters && r.parameters.required_status_checks) || []).map((c) => c && c.context));
  return [...(Array.isArray(protection.contexts) ? protection.contexts : []), ...fromRules].filter((c) => typeof c === 'string' && c);
}

// Starter checks from the root package.json scripts or pyproject.toml; none when neither says.
function starterChecks(repoRoot) {
  const has = (f) => fs.existsSync(path.join(repoRoot, f));
  const packages = {};
  const full = [];
  const pkg = parseJson(readText(path.join(repoRoot, 'package.json')));
  const scripts = (pkg && pkg.scripts) || {};
  const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm';
  // npm init's placeholder test script fails by design.
  const real = (s) => typeof scripts[s] === 'string' && !/no test specified/.test(scripts[s]);
  const node = ['typecheck', 'type-check', 'lint', 'test'].filter(real).map((s) => `${pm} run ${s}`);
  if (node.length) packages.node = { label: 'Node (package.json)', verify: node };
  if (real('build')) full.push(`${pm} run build`);
  const py = readText(path.join(repoRoot, 'pyproject.toml'));
  if (py !== null) {
    const runner = has('uv.lock') ? 'uv run' : has('poetry.lock') ? 'poetry run' : 'python -m';
    const python = [];
    if (/^\[tool\.ruff[\].]/m.test(py)) python.push(`${runner} ruff check .`);
    if (/^\[tool\.pytest[\].]/m.test(py) || has('tests')) python.push(`${runner} pytest`);
    if (python.length) packages.python = { label: 'Python (pyproject.toml)', verify: python };
  }
  if (!Object.keys(packages).length) return undefined;
  return full.length ? { packages, full } : { packages };
}

// The repo.json this repo's own state suggests. gh(args, cwd) returns gh's output, or null.
function detect(repoRoot, { gh }) {
  const git = (...args) => run('git', args, repoRoot);
  // for-each-ref keeps each name's exact case, which a case-insensitive file system would not.
  const branches = (git('for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin') || '')
    .split(/\r?\n/)
    .map((r) => r.replace(/^refs\/(heads|remotes\/origin)\//, ''));
  const head = git('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD');
  const production = head ? head.replace(/^refs\/remotes\/origin\//, '') : ['main', 'master'].find((b) => branches.includes(b)) || git('branch', '--show-current') || 'main';
  const integration = INTEGRATION.find((b) => b !== production && branches.includes(b)) || null;
  const requiredChecks = [...new Set([integration, production].filter(Boolean).flatMap((b) => requiredChecksOf(gh, repoRoot, b)))];
  const workflowsDir = path.join(repoRoot, '.github', 'workflows');
  const productionWorkflows = (fs.existsSync(workflowsDir) ? fs.readdirSync(workflowsDir) : []).filter((f) => /\.ya?ml$/i.test(f) && PRODUCTION_WORKFLOW.test(f)).sort();
  const cfg = {
    schemaVersion: 1,
    name: path.basename(repoRoot),
    // ponytail: a repo with a production workflow is taken to deploy on merge, the safe guess (a wrong
    // true costs one question per production merge, a wrong false an unasked deploy).
    branches: { production, integration, productionDeploysOnMerge: productionWorkflows.length > 0 },
    ci: { requiredChecks },
    mcp: { servers: [] },
  };
  if (productionWorkflows.length) cfg.productionWorkflows = productionWorkflows;
  const checks = starterChecks(repoRoot);
  if (checks) cfg.checks = checks;
  return cfg;
}

// The paths git would ignore among `paths` (exit 1: none; any other failure throws, never "none").
// NUL-separated both ways: without -z git C-quotes a path with a non-ASCII byte ("caf\303\251").
function checkIgnore(repoRoot, paths) {
  if (!paths.length) return [];
  try {
    return execFileSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], { cwd: repoRoot, input: paths.join('\0'), encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      .split('\0')
      .filter(Boolean);
  } catch (e) {
    if (e.status === 1) return [];
    throw e;
  }
}

// The .gitignore lines that keep `ignored` (paths git would hide) tracked: for each, the shallowest
// folder or file on its path that git ignores, re-included exactly (`!/.claude/hooks/lib/` for a
// `lib/` rule, `!/.claude/hooks/x.js` for a `*.js` rule). A top folder ignored outright (`.claude/`)
// is never re-included alone: that would un-hide everything in it, personal files too (`tops`; init
// asks a person to change that rule, install adds "!/.claude/" with "/.claude/*" right after it, which
// hides everything inside as before); `underTops` are the lines it then needs (`!/.claude/hooks/`, ...).
// Folders are asked about without a trailing slash (git reads ".claude/" as matching ".claude/*"),
// so a folder-only rule (`lib/`) is seen only for folders that exist: install asks after the sync.
// -> { lines, tops, underTops }
function reincludeLines(repoRoot, ignored) {
  const steps = (p) => p.split('/').map((_, i, s) => s.slice(0, i + 1).join('/') + (i < s.length - 1 ? '/' : ''));
  const hit = new Set(checkIgnore(repoRoot, [...new Set(ignored.flatMap(steps).map((c) => c.replace(/\/$/, '')))]).map((c) => c.replace(/\/$/, '')));
  const isHit = (c) => hit.has(c.replace(/\/$/, ''));
  const lines = new Set();
  const tops = new Set();
  const underTops = new Set();
  for (const p of ignored) {
    const first = steps(p).findIndex(isHit);
    if (first === -1) continue;
    const c = steps(p)[first];
    if (first === 0 && c.endsWith('/')) {
      tops.add(c.slice(0, -1));
      underTops.add(`!/${steps(p)[1]}`);
    } else lines.add(`!/${c}`);
  }
  return { lines: [...lines], tops: [...tops], underTops: [...underTops] };
}

// The owned paths (and the starter agents) git would ignore, and the .gitignore lines that re-include them.
function ignoredOwned(repoRoot, paths) {
  const ignored = checkIgnore(repoRoot, paths);
  return { ignored, ...reincludeLines(repoRoot, ignored) };
}

const CI_SNIPPET = [
  '- name: Marshal drift check',
  '  run: node .agent-tooling/sync.js check',
  '- name: Marshal suites',
  '  run: node .claude/hooks/run-tests.js',
];

// -> { text, ok }
function init(ctx, repoRoot, { yes = false, gh = (args, cwd) => run('gh', args, cwd) } = {}) {
  if (!ctx.upstream) throw new Error('init runs from a Marshal checkout: node <path-to>/marshal/sync.js init --repo <path>');
  if (run('git', ['rev-parse', '--show-toplevel'], repoRoot) === null) throw new Error(`${repoRoot} is not a git repository`);
  const cfg = detect(repoRoot, { gh });
  const problems = config.validate(cfg, { knownTools: Object.keys(adapters) });
  if (problems.length) throw new Error(`the detected repo.json is not valid:\n  - ${problems.join('\n  - ')}\nWrite ${CONFIG} by hand (docs/ADD-A-REPO.md).`);
  const files = [{ path: CONFIG, content: json(cfg) }, ...render.starterAgents(ctx.toolRoot)];
  const out = [`Detected ${CONFIG}:`, json(cfg).trimEnd(), ''];
  if (yes) render.assertWritable(repoRoot, files.map((f) => f.path));
  for (const f of files) {
    const at = path.join(repoRoot, f.path);
    if (fs.existsSync(at)) out.push(`kept         ${f.path} (it exists; init never replaces a file)`);
    else if (yes) {
      writeText(at, f.content);
      out.push(`wrote        ${f.path}`);
    } else out.push(`would write  ${f.path}`);
  }
  if (!yes) return { ok: true, text: [...out, '', 'Nothing written. Check the values above (docs/ADD-A-REPO.md), then re-run with --yes.'].join('\n') };

  const sync = path.join(ctx.toolRoot, 'sync.js');
  let report;
  let p;
  try {
    report = render.update(ctx, repoRoot, { dryRun: true });
    p = render.plan(ctx, repoRoot);
  } catch (e) {
    return { ok: false, text: [...out, '', `update --dry-run failed: ${e.message}`, `Fix ${CONFIG}, then run: node "${sync}" update --repo "${repoRoot}" --dry-run`].join('\n') };
  }
  const { ignored, lines, tops, underTops } = ignoredOwned(repoRoot, [...p.owned, ...files.slice(1).map((f) => f.path)]);
  out.push('', '.gitignore:');
  if (!ignored.length) out.push('  nothing the toolkit writes is gitignored.');
  else out.push(`  git ignores ${ignored.length} file(s) the toolkit writes (${ignored.slice(0, 3).join(', ')}${ignored.length > 3 ? ', ...' : ''}). Add these lines at the end of .gitignore${tops.length ? ` (the rule that ignores the whole ${tops.join(', ')} folder must become ${tops.map((t) => `/${t}/*`).join(', ')} first: git cannot re-include a file inside an ignored folder)` : ''}:`, ...[...lines, ...underTops].map((l) => `    ${l}`));
  out.push('', 'CI (before the dependency install, in the job that runs on every PR):', ...CI_SNIPPET.map((l) => `    ${l}`));
  out.push('', `update --dry-run: ${report.written} files to write, ${report.adopted.length} existing ones it would replace${report.adopted.length ? ` (${report.adopted.slice(0, 5).join(', ')}${report.adopted.length > 5 ? ', ...' : ''})` : ''}.`);
  out.push('', 'Next:', `  1. Check ${CONFIG}: branches, ci.requiredChecks, productionDeploysOnMerge, checks (docs/ADD-A-REPO.md).`, `  2. node "${sync}" update --repo "${repoRoot}"${report.adopted.length ? ' --adopt' : ''}`);
  return { ok: true, text: out.join('\n') };
}

module.exports = { init, detect, starterChecks, requiredChecksOf, ignoredOwned, checkIgnore, run, CONFIG, CI_SNIPPET };
