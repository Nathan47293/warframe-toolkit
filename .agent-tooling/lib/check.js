'use strict';
// `sync.js check`: offline drift detection, for CI. Exit 1 on any finding. Runs before a
// dependency install and needs only node and git.
//
//   1. the vendored generator is exactly what the lock recorded (no hand edits, no extra files);
//   2. every owned file exists and hashes as recorded (assets and generated files alike);
//   3. a fresh render from repo.json, .cursor/rules and .claude/agents equals what is on disk (an
//      edit to any of them needs a re-render);
//   4. the managed blocks (.gitattributes, .prettierignore, .gitignore) are current;
//   5. no forbidden path exists (second copies other tools would read), no hand-made Claude rule,
//      and no hand-made Cursor or Grok agent copy;
//   6. every agent and skill has frontmatter every tool can parse, and the scout and verifier exist
//      with the keys each tool needs (their pinned models among them); every production workflow
//      repo.json lists exists in .github/workflows;
//   7. no owned path, nor repo.json or a file holding a managed block (AGENTS.md), is gitignored (it
//      would silently never reach the other developers), and every
//      local-only path IS (worktrees, the EC2 targets file with its instance ids).

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { sha256, readText, walk } = require('./fsutil.js');
const render = require('./render.js');
const rules = require('./rules.js');
const agents = require('./agents.js');

const { frontmatterFields } = agents;

function frontmatterProblems(rel, text) {
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(String(text).replace(/\r\n/g, '\n'));
  if (!m) return [`${rel}: no frontmatter`];
  const p = [];
  const keys = new Set();
  for (const line of m[1].split('\n')) {
    if (!line.trim()) continue;
    // Cursor reads frontmatter line by line as `key: value`: a folded or indented continuation
    // line is silently dropped, which is how two repos' agents lost most of their description.
    const kv = /^([A-Za-z][\w-]*):(?:\s+(.*))?$/.exec(line);
    if (!kv) {
      p.push(`${rel}: frontmatter line "${line.trim().slice(0, 40)}" is not a single-line "key: value" (Cursor drops it)`);
      continue;
    }
    if (/^[|>][-+]?$/.test((kv[2] || '').trim())) p.push(`${rel}: "${kv[1]}" uses a YAML block scalar; keep it on one line`);
    keys.add(kv[1]);
  }
  for (const k of ['name', 'description']) if (!keys.has(k)) p.push(`${rel}: frontmatter lacks "${k}"`);
  return p;
}

// Every repo ships its own scout and verifier in .claude/agents/, which all three tools read. The
// bodies are repo knowledge; the frontmatter is what goes wrong, so it is linted:
//   - the helpers are pinned by type to a model for their job (render gives Cursor and Grok their
//     own copy of each pinned file): the scout and the verifier on `sonnet` (they read, search and
//     run tests);
//   - the scout is `readonly: true` (Cursor does not enforce `tools:`) with read-only tools;
//   - each carries its Claude Code effort: medium for the scout, low for the verifier.
// Any agent may pin `sonnet`, `haiku` or `opus` (an alias every tool can be given, translated or
// dropped), or nothing; the shipped lead and reviewer pin `opus` (they build and review).
const REQUIRED_AGENTS = { scout: { model: 'sonnet', effort: 'medium', readonly: true, tools: ['Read', 'Grep', 'Glob'] }, verifier: { model: 'sonnet', effort: 'low' } };

function agentProblems(rel, text) {
  const p = frontmatterProblems(rel, text);
  if (p.some((x) => x.endsWith('no frontmatter'))) return p;
  const f = frontmatterFields(text);
  const stem = rel.replace(/^.*\//, '').replace(/\.md$/, '');
  if (f.name && f.name !== stem) p.push(`${rel}: name "${f.name}" must match the file name "${stem}"`);
  if ('model' in f && !agents.MODELS.includes(f.model)) p.push(`${rel}: "model: ${f.model}" is not a model every tool can be given; use ${agents.MODELS.join(', ')} (render translates it for Cursor and drops it for Grok), or no model line for the session model`);
  const want = REQUIRED_AGENTS[stem];
  if (want) {
    if (!f.tools) p.push(`${rel}: frontmatter lacks "tools"`);
    if (f.model !== want.model) {
      const fix = f.model ? `set the line "model: ${f.model}" to "model: ${want.model}"` : `add the line "model: ${want.model}"`;
      p.push(`${rel}: needs "model: ${want.model}" (found ${f.model ? `"${f.model}"` : 'none'}); the ${stem} is pinned to its model by type. One-line fix: in ${rel}, ${fix}, then run node .agent-tooling/sync.js render (a sync never rewrites a repo's own agent file, but sync.js install and doctor --fix set this line)`);
    }
    if (f.effort !== want.effort) p.push(`${rel}: needs "effort: ${want.effort}" (found ${f.effort ? `"${f.effort}"` : 'none'})`);
    if (want.readonly && f.readonly !== 'true') p.push(`${rel}: needs "readonly: true" (Cursor does not enforce "tools:", so without it the scout can edit files there)`);
    if (want.tools && f.tools) {
      const extra = f.tools.split(',').map((s) => s.trim()).filter((s) => s && !want.tools.includes(s));
      if (extra.length) p.push(`${rel}: a read-only agent may only use ${want.tools.join(', ')} (found ${extra.join(', ')})`);
    }
  }
  return p;
}

// The fix agentProblems names for a scout or verifier behind the toolkit's pins: the pinned lines
// ("model:" and "effort:", and the scout's "tools:" and "readonly: true", which only narrow it) set to
// the pinned values, each missing one added after the key it follows in the starters, and nothing
// else in the file; a file with CRLF line endings keeps them. A sync never rewrites a repo's own agent
// file; `install` and `doctor --fix` apply only these lines. -> the files changed, added to `fixed` as
// each is written, so a caller's array still names them when a later write throws.
const PIN_ORDER = ['name', 'description', 'tools', 'readonly', 'model', 'effort'];
function fixAgentPins(repoRoot, fixed = []) {
  for (const [name, want] of Object.entries(REQUIRED_AGENTS)) {
    const rel = `${agents.AGENTS_DIR}/${name}.md`;
    const text = readText(path.join(repoRoot, rel));
    const lf = text === null ? null : text.replace(/\r\n/g, '\n');
    const m = lf === null ? null : /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(lf);
    if (!m) continue;
    const pins = [['tools', want.tools && want.tools.join(', ')], ['readonly', want.readonly && 'true'], ['model', want.model], ['effort', want.effort]].filter(([, v]) => v);
    let lines = m[1].split('\n');
    const keyOf = (l) => (/^([A-Za-z][\w-]*):/.exec(l) || [])[1];
    for (const [key, value] of pins) {
      const cur = frontmatterFields(`---\n${lines.join('\n')}\n---\n`)[key];
      // The scout's tools only need fixing when they are missing or reach beyond the read-only three.
      const ok = key === 'tools' ? cur && cur.split(',').map((t) => t.trim()).filter(Boolean).every((t) => want.tools.includes(t)) : cur === value;
      if (ok) continue;
      const at = lines.findIndex((l) => keyOf(l) === key);
      if (at !== -1) lines[at] = `${key}: ${value}`;
      else {
        const before = PIN_ORDER.slice(0, PIN_ORDER.indexOf(key)).reverse().map((k) => lines.findIndex((l) => keyOf(l) === k)).find((i) => i !== -1);
        lines = before === undefined ? [`${key}: ${value}`, ...lines] : [...lines.slice(0, before + 1), `${key}: ${value}`, ...lines.slice(before + 1)];
      }
    }
    const front = lines.join('\n');
    if (front === m[1]) continue;
    render.assertWritable(repoRoot, [rel]);
    const next = `${lf.slice(0, 4)}${front}${lf.slice(4 + m[1].length)}`;
    fs.writeFileSync(path.join(repoRoot, rel), text.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next);
    fixed.push(rel);
  }
  return fixed;
}

// The files git tracks (committed or staged), as posix paths; none when git cannot tell.
function trackedFiles(repoRoot) {
  try {
    return execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

function check(ctx, repoRoot) {
  const findings = [];
  const lock = render.readLock(repoRoot);
  if (!lock) return [`${render.LOCK} is missing: this repo has not been synced`];

  // 1. The vendored generator.
  const vendorDir = path.join(repoRoot, render.VENDOR_DIR);
  for (const [rel, want] of Object.entries(lock.generator)) {
    const cur = readText(path.join(repoRoot, rel));
    if (cur === null) findings.push(`${rel}: missing (vendored generator)`);
    else if (sha256(cur) !== want) findings.push(`${rel}: edited by hand (vendored generator; fix it upstream and re-sync)`);
  }
  for (const d of ['lib', 'adapters', 'catalog', 'blocks']) {
    for (const f of walk(path.join(vendorDir, d))) {
      const rel = `${render.VENDOR_DIR}/${d}/${f}`;
      if (!(rel in lock.generator)) findings.push(`${rel}: not part of the vendored generator (added by hand?)`);
    }
  }

  // 2. Owned files.
  for (const [rel, e] of Object.entries(lock.files)) {
    const cur = readText(path.join(repoRoot, rel));
    if (cur === null) findings.push(`${rel}: missing (${e.kind})`);
    else if (sha256(cur) !== e.sha256) findings.push(`${rel}: differs from the lock (${e.kind === 'asset' ? 'edited by hand; fix it upstream and re-sync' : 'edited by hand, or repo.json changed: run node .agent-tooling/sync.js render'})`);
  }

  // 3 + 4. A fresh render.
  let p;
  try {
    p = render.plan(ctx, repoRoot);
  } catch (e) {
    findings.push(`render failed: ${e.message}`);
  }
  if (p) {
    for (const g of p.generated) {
      const cur = readText(path.join(repoRoot, g.path));
      const source = g.source || (g.path.startsWith(`${rules.OUT_DIR}/`) ? `${rules.RULES_DIR}/${g.path.slice(rules.OUT_DIR.length + 1, -'.md'.length)}.mdc` : 'repo.json');
      if (cur === null || sha256(cur) !== sha256(g.content)) findings.push(`${g.path}: not what ${source} renders to; run node .agent-tooling/sync.js render`);
      if (!(g.path in lock.files)) findings.push(`${g.path}: rendered but not in the lock; run render`);
    }
    let files = [];
    try {
      files = render.blockFiles(repoRoot, p.blocks);
    } catch (e) {
      findings.push(e.message);
    }
    for (const f of files) {
      const cur = readText(path.join(repoRoot, f.path));
      if (cur === null || sha256(cur) !== sha256(f.content)) findings.push(`${f.path}: a Marshal block is out of date or was edited by hand; run node .agent-tooling/sync.js render`);
    }

    // 5. Forbidden paths.
    for (const f of p.catalog.guards.forbidden) {
      if (fs.existsSync(path.join(repoRoot, f.path))) findings.push(`${f.path}: must not exist. ${f.why}`);
    }
    // ...nor a hand-made Claude rule: a rule is written once, as a Cursor rule, and rendered from it.
    const rendered = new Set(p.generated.map((g) => g.path));
    for (const f of walk(path.join(repoRoot, rules.OUT_DIR))) {
      const rel = `${rules.OUT_DIR}/${f}`;
      if (!rendered.has(rel)) findings.push(`${rel}: a hand-made Claude rule. Write it as ${rules.RULES_DIR}/${f.replace(/\.md$/, '')}.mdc instead (Cursor reads it there, and render makes the copy Claude Code and Grok read), then run node .agent-tooling/sync.js render.`);
    }
    // ...nor a hand-made Cursor or Grok agent: an agent is written once, in .claude/agents/, and only
    // a file pinning a model gets these copies, rendered from it. A copy whose source stopped pinning
    // one is still in the lock until render removes it.
    for (const dir of Object.values(agents.COPY_DIRS)) {
      for (const f of walk(path.join(repoRoot, dir))) {
        const rel = `${dir}/${f}`;
        const source = `${agents.AGENTS_DIR}/${f}`;
        if (rendered.has(rel)) continue;
        if (rel in lock.files) findings.push(`${rel}: no longer rendered (${source} pins no model now, or is gone); run node .agent-tooling/sync.js render, which removes it`);
        else findings.push(`${rel}: a hand-made agent copy. Write the agent as ${source} instead (every tool reads it there; a "model:" line in it gets this copy rendered), then delete this file and run node .agent-tooling/sync.js render.`);
      }
    }
    // ...nor a skill in .cursor/skills/: every tool reads .claude/skills/, and in Cursor a
    // .cursor/skills/ copy of the same name shadows it. OpenSpec's own generated skills stay, and so
    // does one git ignores: it never reaches the repo (one person's own skill).
    const cursorSkills = path.join(repoRoot, '.cursor', 'skills');
    if (fs.existsSync(cursorSkills)) {
      const ents = fs.readdirSync(cursorSkills, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('openspec-'));
      let hidden = [];
      try {
        // -z: otherwise git C-quotes a non-ASCII name ("caf\303\251") and it would never match.
        hidden = execFileSync('git', ['check-ignore', '--no-index', '-z', '--stdin'], { cwd: repoRoot, input: ents.map((e) => `.cursor/skills/${e.name}`).join('\0'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
      } catch {
        // exit 1: none ignored
      }
      for (const ent of ents) {
        if (!hidden.includes(`.cursor/skills/${ent.name}`)) findings.push(`.cursor/skills/${ent.name}: move it to .claude/skills/${ent.name} (all three tools read skills there; in Cursor this copy would shadow it)`);
      }
    }
    // ...nor any CLAUDE.md: Claude Code reads AGENTS.md only when no CLAUDE.md, .claude/CLAUDE.md or
    // CLAUDE.local.md sits in its working directory or above, so a committed one silently switches
    // AGENTS.md off for everyone. Their content belongs in AGENTS.md.
    for (const rel of trackedFiles(repoRoot).filter((f) => /(^|\/)(\.claude\/)?CLAUDE(\.local)?\.md$/i.test(f))) {
      findings.push(`${rel}: must not be committed. Claude Code then stops reading AGENTS.md (the one file every tool reads); move its content into AGENTS.md and delete it`);
    }

    // 6. Frontmatter of every agent and skill, the shipped ones and the repo's own (OpenSpec's
    //    generated skills are its business), plus the scout and verifier every repo must have.
    const agentsDir = path.join(repoRoot, '.claude', 'agents');
    for (const name of Object.keys(REQUIRED_AGENTS)) {
      if (!fs.existsSync(path.join(agentsDir, `${name}.md`))) findings.push(`.claude/agents/${name}.md: missing. Every repo has a ${name} subagent; the workflow fans out to it in all three tools`);
    }
    for (const f of walk(agentsDir).filter((f) => /^[^/]+\.md$/.test(f))) {
      findings.push(...agentProblems(`.claude/agents/${f}`, readText(path.join(agentsDir, f)) || ''));
    }
    const skillsDir = path.join(repoRoot, '.claude', 'skills');
    for (const f of walk(skillsDir).filter((f) => /^[^/]+\/SKILL\.md$/.test(f) && !f.startsWith('openspec-'))) {
      findings.push(...frontmatterProblems(`.claude/skills/${f}`, readText(path.join(skillsDir, f)) || ''));
    }

    // ...and every listed production workflow exists: the guard matches the list by file name, so a
    // renamed workflow would drop out of it, and start unasked.
    const workflowsDir = path.join(repoRoot, '.github', 'workflows');
    const present = new Set((fs.existsSync(workflowsDir) ? fs.readdirSync(workflowsDir) : []).map((f) => f.toLowerCase()));
    for (const f of p.cfg.productionWorkflows || []) {
      if (!present.has(String(f).toLowerCase())) findings.push(`${f}: listed in productionWorkflows but .github/workflows/ has no such file; fix the list (a renamed production workflow would run unasked)`);
    }

    // 7. Ignored owned paths.
    try {
      const out = execFileSync('git', ['check-ignore', '--no-index', '--stdin'], {
        cwd: repoRoot,
        input: [...new Set([...p.owned, render.CONFIG, ...p.blocks.map((b) => b.path)])].join('\n'),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      for (const rel of out.split(/\r?\n/).filter(Boolean)) findings.push(`${rel}: gitignored, so it never reaches the repo; un-ignore it (.gitignore)`);
    } catch (e) {
      // exit 1 = nothing ignored; anything else is a real failure worth saying.
      if (e.status !== 1) findings.push(`git check-ignore failed: ${String(e.stderr || e.message).slice(0, 160)}`);
    }
    // ...and the local-only paths must be ignored: a rule later in .gitignore could re-include them.
    const probes = (p.localOnly || []).map((rel) => (rel.endsWith('/') ? `${rel}probe` : rel));
    let ignored = [];
    try {
      ignored = execFileSync('git', ['check-ignore', '--no-index', '--stdin'], { cwd: repoRoot, input: probes.join('\n'), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] })
        .split(/\r?\n/)
        .filter(Boolean);
    } catch (e) {
      if (e.status !== 1) findings.push(`git check-ignore failed: ${String(e.stderr || e.message).slice(0, 160)}`);
    }
    for (const [i, rel] of (p.localOnly || []).entries()) {
      if (!ignored.includes(probes[i])) findings.push(`${rel}: must be gitignored (it is local to each machine), but git would track it; check .gitignore`);
    }
  }
  return findings;
}

module.exports = { check, frontmatterProblems, frontmatterFields, agentProblems, fixAgentPins, REQUIRED_AGENTS };
