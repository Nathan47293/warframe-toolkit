'use strict';
// Plans and applies a sync. Two modes, told apart by whether `assets/` sits beside sync.js:
//
//   upstream  a Marshal checkout: `update --repo <dir>` vendors the generator into
//             <dir>/.agent-tooling/, installs the assets at their destination paths, renders every
//             tool's files and writes the lock.
//   vendored  <repo>/.agent-tooling/sync.js: `render` regenerates the tool files after a repo.json
//             edit, `check` verifies everything offline (CI), `doctor` checks this machine.
//
// Assets are NOT vendored a second time: they live only at their destination paths, pinned by
// hash in lock.json. A vendored render therefore reads the installed copies (e.g. the Supabase tool
// list) and refuses a repo.json change that needs a different set of assets.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sha256, readText, writeText, walk, json, posix, toLF } = require('./fsutil.js');
const config = require('./config.js');
const blocks = require('./blocks.js');
const { buildModel } = require('./model.js');
const rules = require('./rules.js');
const agents = require('./agents.js');
const workflow = require('./workflow.js');
const cloud = require('./cloud.js');
const adapters = require('../adapters/index.js');

const UPSTREAM_REPO = 'Nathan47293/marshal';
const GENERATOR_DIRS = ['lib', 'adapters', 'catalog', 'blocks'];
const VENDOR_DIR = '.agent-tooling';
const LOCK = `${VENDOR_DIR}/lock.json`;
const CONFIG = `${VENDOR_DIR}/repo.json`;

function toolContext(toolRoot) {
  const upstream = fs.existsSync(path.join(toolRoot, 'assets'));
  return { toolRoot, upstream, assetsDir: upstream ? path.join(toolRoot, 'assets') : null };
}

function loadCatalog(toolRoot) {
  const read = (f) => JSON.parse(fs.readFileSync(path.join(toolRoot, 'catalog', f), 'utf8'));
  return { mcpServers: read('mcp-servers.json'), guards: read('guards.json') };
}

// An asset module, from the upstream checkout or (vendored) from the repo's installed copy.
function requireAsset(ctx, repoRoot, rel) {
  const base = ctx.upstream ? ctx.assetsDir : repoRoot;
  const file = path.join(base, rel);
  if (!fs.existsSync(file)) throw new Error(`${rel} is missing${ctx.upstream ? ' from the upstream assets' : ' (run update from a Marshal checkout)'}`);
  return require(file);
}

// The files under assets/ that ship. Never runtime state a script left there when it was run from this
// checkout (the review helper keeps its per-PR state in .claude/.cache/), nor dependencies.
const NOT_SHIPPED_DIRS = new Set(['.cache', 'node_modules']);
function upstreamAssets(assetsDir) {
  return walk(assetsDir, { skip: (rel, ent) => ent.isDirectory() && NOT_SHIPPED_DIRS.has(ent.name) });
}

// A path the lock names, as long as it stays inside the repository: relative, no `..`, and not
// reached through a symlinked folder that leads elsewhere. `update` deletes files the lock names, so
// a hand-edited lock must never point it outside the repo.
function insideRepo(repoRoot, rel) {
  if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split(/[\\/]/).includes('..')) return false;
  try {
    const root = fs.realpathSync(repoRoot);
    let dir = path.dirname(path.resolve(root, rel));
    while (!fs.existsSync(dir)) dir = path.dirname(dir);
    const real = fs.realpathSync(dir);
    return real === root || real.startsWith(root + path.sep);
  } catch {
    return false;
  }
}

// Every path sync is about to write must be inside the repository (as above) and not itself a
// symbolic link, which the write would follow, out of the repository or onto another file. Checked
// for all of them before the first write, so a refusal leaves the repo untouched.
function assertWritable(repoRoot, rels) {
  const bad = rels.filter((rel) => {
    if (!insideRepo(repoRoot, rel)) return true;
    try {
      return fs.lstatSync(path.join(repoRoot, rel)).isSymbolicLink();
    } catch {
      return false;
    }
  });
  if (bad.length) throw new Error(`refusing to write through a symbolic link or outside the repository: ${bad.slice(0, 5).join(', ')}. Marshal writes regular files inside the repository only; replace these with plain files or folders, then re-run.`);
}

function readLock(repoRoot) {
  const text = readText(path.join(repoRoot, LOCK));
  if (text === null) return null;
  const lock = JSON.parse(text);
  const named = [...Object.keys((lock && lock.files) || {}), ...Object.keys((lock && lock.generator) || {})];
  const outside = named.filter((f) => !insideRepo(repoRoot, f));
  if (outside.length) throw new Error(`${LOCK} names paths outside the repository (${outside.slice(0, 5).join(', ')}); refusing to use it. Restore it from git.`);
  return lock;
}

// Which conditional assets this config wants.
function conditions(cfg, catalog) {
  const servers = cfg.mcp.servers.map((n) => catalog.mcpServers[n]);
  return {
    ec2: Boolean(cfg.ec2 && cfg.ec2.targets && Object.keys(cfg.ec2.targets).length),
    'npx-server': servers.some((s) => s && Array.isArray(s.npx)),
    jira: Boolean(cfg.jira),
  };
}

function generatorFiles(base) {
  return ['sync.js', ...GENERATOR_DIRS.flatMap((d) => walk(path.join(base, d)).map((f) => `${d}/${f}`))].filter((f) => fs.existsSync(path.join(base, f)));
}

// Every file under `dir` the repo will have after this sync (its Cursor rules, its agents): its own,
// with the shared ones taken from the assets (an update is about to write them, so the asset wins
// over an older copy on disk).
function sourcesIn(ctx, repoRoot, assets, dir) {
  const shared = new Map(assets.filter((a) => a.startsWith(`${dir}/`)).map((a) => [a, path.join(ctx.upstream ? ctx.assetsDir : repoRoot, a)]));
  const own = walk(path.join(repoRoot, dir)).map((f) => `${dir}/${f}`).filter((rel) => !shared.has(rel));
  return [...[...shared].map(([rel, file]) => ({ rel, text: readText(file) || '' })), ...own.map((rel) => ({ rel, text: readText(path.join(repoRoot, rel)) || '' }))];
}

// The starter scout and verifier (templates/agents/, upstream only) this repo has no file for yet. Once
// written they are the repo's own: never overwritten, and not in the lock.
const STARTERS_DIR = path.join('templates', 'agents');
function starterAgents(toolRoot, repoRoot = null) {
  const dir = path.join(toolRoot, STARTERS_DIR);
  return walk(dir)
    .filter((f) => /^[^/]+\.md$/.test(f))
    .map((f) => ({ path: `${agents.AGENTS_DIR}/${f}`, content: readText(path.join(dir, f)) }))
    .filter((s) => !repoRoot || !fs.existsSync(path.join(repoRoot, s.path)));
}

// Everything a sync would write, computed without touching the repo. `withStarters` (update only) adds
// the starter agents the repo lacks.
function plan(ctx, repoRoot, { withStarters = false } = {}) {
  const catalog = loadCatalog(ctx.toolRoot);
  const cfg = config.load(repoRoot, { knownTools: Object.keys(adapters), knownServers: Object.keys(catalog.mcpServers) });
  const supabaseTools = requireAsset(ctx, repoRoot, '.claude/hooks/lib/supabase-tools.js');
  const model = buildModel(cfg, { catalog, supabaseTools });
  const want = conditions(cfg, catalog);
  const conditional = catalog.guards.conditionalAssets;

  // A shipped skill the repo opts out of (`skills.exclude`, e.g. no Jira skills without Jira).
  const excluded = new Set((cfg.skills && cfg.skills.exclude) || []);
  const skillOf = (rel) => (/^\.claude\/skills\/([^/]+)\//.exec(rel) || [])[1];

  let assets;
  if (ctx.upstream) {
    const all = upstreamAssets(ctx.assetsDir);
    const shipped = new Set([...all.map(skillOf).filter(Boolean), workflow.BUG_WORKFLOW]);
    const unknown = [...excluded].filter((s) => !shipped.has(s));
    if (unknown.length) throw new Error(`"skills.exclude" names skills Marshal does not ship: ${unknown.join(', ')} (it ships ${[...shipped].sort().join(', ')})`);
    assets = all.filter((rel) => (!(rel in conditional) || want[conditional[rel]]) && !excluded.has(skillOf(rel)));
  } else {
    const lock = readLock(repoRoot);
    if (!lock) throw new Error(`${LOCK} not found: this repo has not been synced yet (run update from a Marshal checkout).`);
    assets = Object.entries(lock.files).filter(([, f]) => f.kind === 'asset').map(([p]) => p);
    // A conditional skill the repo excludes is not "now needed": update would not install it either.
    const missing = Object.entries(conditional).filter(([rel, cond]) => !excluded.has(skillOf(rel)) && want[cond] !== assets.includes(rel)).map(([rel, cond]) => `${rel} (${want[cond] ? 'now needed' : 'no longer needed'}: ${cond})`);
    // A newly excluded skill is still in the lock; a newly included one only update can install.
    const nowExcluded = [...new Set(assets.map(skillOf).filter((s) => s && excluded.has(s)))];
    if (nowExcluded.length) missing.push(`the ${nowExcluded.join(', ')} skill${nowExcluded.length > 1 ? 's' : ''} (no longer needed: skills.exclude)`);
    if (missing.length) throw new Error(`repo.json now needs a different set of assets: ${missing.join('; ')}. Run update from a Marshal checkout.`);
  }

  const generated = cfg.tools.flatMap((t) => adapters[t].render(model));
  if (cfg.tools.some((t) => adapters[t].readsClaudeRules)) generated.push(...rules.renderRules(sourcesIn(ctx, repoRoot, assets, rules.RULES_DIR)));
  const starters = withStarters && ctx.upstream ? starterAgents(ctx.toolRoot, repoRoot) : [];
  generated.push(...agents.renderAgents([...sourcesIn(ctx, repoRoot, assets, agents.AGENTS_DIR), ...starters.map((s) => ({ rel: s.path, text: s.content }))], cfg.tools));
  const genBase = ctx.upstream ? ctx.toolRoot : path.join(repoRoot, VENDOR_DIR);
  const generator = generatorFiles(genBase);
  generated.push(workflow.renderWorkflow(cfg, genBase));
  // The Claude Code cloud environment's setup script (lib/cloud.js), pasted once into the environment.
  if (cfg.tools.includes('claude')) generated.push(cloud.renderCloudSetup(cfg));
  if (workflow.wantsBugWorkflow(cfg)) generated.push(workflow.renderBugWorkflow(cfg, genBase));

  const owned = [...assets, ...generated.map((g) => g.path), ...generator.map((g) => `${VENDOR_DIR}/${g}`), LOCK].sort();
  const blockList = [{ path: '.gitattributes', style: 'hash', id: 'owned-files', body: ['# Generated files are LF everywhere, so core.autocrlf cannot make them differ from the lock.', ...owned.map((p) => `/${p} text eol=lf`)].join('\n') }];
  if (fs.existsSync(path.join(repoRoot, '.prettierignore'))) {
    blockList.push({ path: '.prettierignore', style: 'hash', id: 'owned-files', body: ['# Generated by Marshal: formatting them would make `sync.js check` fail.', ...owned.map((p) => `/${p}`)].join('\n') });
  }
  // Paths that must never reach git: Claude Code's own worktrees (EnterWorktree), and the EC2 targets
  // file that keeps instance ids out of the repo. `check` also proves git really ignores them. (The
  // run worktrees worktree.js makes live in agent-worktrees/, which it excludes through each clone's
  // own info/exclude.)
  // The context autopilot's handoff notes and its per-session state are scratch for one machine. The
  // Jira credentials belong in the developer's home folder; this catches a copy made in a repo.
  // Cursor's mirror of its to-do list (the open-tasks check reads it) is one session's working state, and
  // so are each Claude Code session's task list (state/tasks/<session id>.json), the Jira milestone
  // markers and sweep records in .agent-tooling/state/ (jira-milestones.js, check-open-tasks.js).
  // Claude Code's .claude/settings.local.json holds one developer's own permission rules, and
  // .claude/.cache/ the review helper's state (coderabbit-prompt.js).
  const localOnly = ['.claude/worktrees/', '.claude/settings.local.json', '.claude/.cache/', '.agent-tooling/handoff/', '.agent-tooling/credentials/', '.agent-tooling/tasks.json', '.agent-tooling/state/'];
  if (cfg.ec2 && cfg.ec2.localTargetsFile) localOnly.push(cfg.ec2.localTargetsFile.replace(/^\/+/, ''));
  blockList.push({ path: '.gitignore', style: 'hash', id: 'local-only', body: ['# Local to each machine; never committed.', ...localOnly.map((p) => `/${p}`)].join('\n') });
  // AGENTS.md, the one instruction file every tool reads: the shared policy and this repo's facts.
  blockList.push(...workflow.agentsBlocks(cfg, genBase));
  return { cfg, catalog, model, assets, generated, generator, genBase, owned, localOnly, starters, blocks: blockList };
}

// Each file that holds managed blocks, with all of its blocks applied in order (AGENTS.md holds two).
function blockFiles(repoRoot, list) {
  const out = new Map();
  for (const b of list) {
    const cur = out.has(b.path) ? out.get(b.path) : readText(path.join(repoRoot, b.path)) || '';
    try {
      out.set(b.path, blocks.upsert(cur, b.style, b.id, b.body, { position: b.position, after: b.after }));
    } catch (e) {
      throw new Error(`${b.path}: ${e.message}`);
    }
  }
  return [...out].map(([p, content]) => ({ path: p, content }));
}

function upstreamCommit(toolRoot) {
  const git = (args) => execFileSync('git', args, { cwd: toolRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  try {
    const commit = git(['rev-parse', 'HEAD']);
    const dirty = git(['status', '--porcelain', '--', 'sync.js', 'lib', 'adapters', 'catalog', 'blocks', 'assets']) !== '';
    let describe = '';
    try {
      describe = git(['describe', '--tags', '--always']);
    } catch {
      describe = commit.slice(0, 12);
    }
    return { repo: UPSTREAM_REPO, commit, describe, dirty };
  } catch {
    return { repo: UPSTREAM_REPO, commit: 'unknown', describe: 'unknown', dirty: true };
  }
}

function lockFor(p, repoRoot, upstream) {
  const files = {};
  for (const a of p.assets) files[a] = { kind: 'asset', sha256: sha256(readText(path.join(repoRoot, a)) || '') };
  for (const g of p.generated) files[g.path] = { kind: 'generated', sha256: sha256(g.content) };
  const generator = {};
  for (const g of p.generator) generator[`${VENDOR_DIR}/${g}`] = sha256(readText(path.join(repoRoot, VENDOR_DIR, g)) || '');
  // Each managed block's body as written, so a later sync can tell a hand edit inside a block from a
  // toolkit change (install stops before replacing one git does not hold).
  const blockHashes = {};
  for (const b of p.blocks) blockHashes[`${b.path}#${b.id}`] = sha256(b.body.replace(/\n+$/, ''));
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return { lockVersion: 1, upstream, generator: sorted(generator), files: sorted(files), blocks: p.blocks.map((b) => `${b.path}#${b.id}`).sort(), blockHashes: sorted(blockHashes) };
}

// update: upstream -> repo.
function update(ctx, repoRoot, { adopt = false, dryRun = false } = {}) {
  if (!ctx.upstream) throw new Error('update runs from a Marshal checkout: node <path-to>/marshal/sync.js update --repo .');
  const p = plan(ctx, repoRoot, { withStarters: true });
  const prev = readLock(repoRoot);
  const prevOwned = new Set(prev ? [...Object.keys(prev.files), ...Object.keys(prev.generator)] : []);
  const writes = [];
  for (const a of p.assets) writes.push({ path: a, content: readText(path.join(ctx.assetsDir, a)) });
  for (const g of p.generated) writes.push(g);
  for (const g of p.generator) writes.push({ path: `${VENDOR_DIR}/${g}`, content: readText(path.join(ctx.toolRoot, g)) });

  // Never overwrite a file this repo owns by hand unless the adoption says so.
  const clobber = writes.filter((w) => !prevOwned.has(w.path)).filter((w) => {
    const cur = readText(path.join(repoRoot, w.path));
    return cur !== null && sha256(cur) !== sha256(w.content);
  });
  if (clobber.length && !adopt) {
    throw new Error(`these existing files are not owned by Marshal yet and would be replaced:\n  ${clobber.map((w) => w.path).join('\n  ')}\nReview them, then re-run with --adopt.`);
  }
  // Files owned before but no longer needed go, unless someone changed them since the last sync:
  // those are kept and reported (deleted only with --adopt), so a hand edit is never lost silently.
  const recorded = (f) => (prev.files[f] ? prev.files[f].sha256 : prev.generator[f]);
  const stale = prev ? [...prevOwned].filter((f) => f !== LOCK && !writes.some((w) => w.path === f)) : [];
  const keptModified = stale.filter((f) => {
    const cur = readText(path.join(repoRoot, f));
    return !adopt && cur !== null && sha256(cur) !== recorded(f);
  });
  const removed = stale.filter((f) => !keptModified.includes(f));
  assertWritable(repoRoot, [...writes.map((w) => w.path), ...p.starters.map((s) => s.path), ...p.blocks.map((b) => b.path), LOCK]);
  const upstream = upstreamCommit(ctx.toolRoot);
  // What this sync changes on disk (line endings aside): an update with nothing new changes nothing.
  const differs = (rel, text) => {
    const cur = readText(path.join(repoRoot, rel));
    return cur === null || toLF(cur) !== toLF(text);
  };
  const changed = [
    ...writes.filter((w) => differs(w.path, w.content)).map((w) => w.path),
    ...p.starters.map((s) => s.path),
    ...removed.filter((f) => fs.existsSync(path.join(repoRoot, f))),
    ...blockFiles(repoRoot, p.blocks).filter((f) => differs(f.path, f.content)).map((f) => f.path),
  ];
  const report = { repo: repoRoot, adopted: clobber.map((w) => w.path), written: writes.length, removed, keptModified, starters: p.starters.map((s) => s.path), blocks: p.blocks.map((b) => b.path), upstream };
  if (dryRun) return { ...report, changed };

  for (const w of writes) writeText(path.join(repoRoot, w.path), w.content);
  for (const s of p.starters) writeText(path.join(repoRoot, s.path), s.content);
  for (const f of removed) removeOwned(repoRoot, f);
  if (keptModified.length) report.note = `no longer generated but changed by hand, so kept: ${keptModified.join(', ')}. Delete them yourself, or re-run with --adopt.`;
  for (const f of blockFiles(repoRoot, p.blocks)) writeText(path.join(repoRoot, f.path), f.content);
  const lock = json(lockFor(p, repoRoot, report.upstream));
  if (differs(LOCK, lock)) changed.push(LOCK);
  writeText(path.join(repoRoot, LOCK), lock);
  report.changed = changed;
  if (report.upstream.dirty) report.warning = 'the upstream checkout has uncommitted changes, so the lock cannot name an exact version';
  return report;
}

// Delete a file sync owned, then any folder that leaves empty (an excluded skill's folder, a deleted
// rule's subfolder), up to the repo root. A folder that still holds anything stays.
function removeOwned(repoRoot, rel) {
  fs.rmSync(path.join(repoRoot, rel), { force: true });
  for (let d = path.dirname(rel); d && d !== '.' && d !== path.dirname(d); d = path.dirname(d)) {
    try {
      fs.rmdirSync(path.join(repoRoot, d));
    } catch {
      break;
    }
  }
}

// render: regenerate the tool files in place (vendored, after a repo.json edit).
function renderInPlace(ctx, repoRoot) {
  const p = plan(ctx, repoRoot);
  const prev = readLock(repoRoot);
  assertWritable(repoRoot, [...p.generated.map((g) => g.path), ...p.blocks.map((b) => b.path), LOCK]);
  for (const g of p.generated) writeText(path.join(repoRoot, g.path), g.content);
  for (const f of blockFiles(repoRoot, p.blocks)) writeText(path.join(repoRoot, f.path), f.content);
  const lock = lockFor(p, repoRoot, prev ? prev.upstream : upstreamCommit(ctx.toolRoot));
  // Keep the recorded asset hashes: render never rewrites an asset, so a drifted one stays visible to check.
  if (prev) for (const [f, e] of Object.entries(prev.files)) if (e.kind === 'asset') lock.files[f] = e;
  writeText(path.join(repoRoot, LOCK), json(lock));
  const stale = prev ? Object.keys(prev.files).filter((f) => prev.files[f].kind === 'generated' && !p.generated.some((g) => g.path === f)) : [];
  for (const f of stale) removeOwned(repoRoot, f);
  return { repo: repoRoot, generated: p.generated.map((g) => g.path), removed: stale };
}

module.exports = { toolContext, plan, update, renderInPlace, readLock, blockFiles, starterAgents, assertWritable, LOCK, CONFIG, VENDOR_DIR, posix };
