'use strict';
// The delivery workflow, `.claude/workflow.md`: one agent-neutral text for every repo and tool,
// rendered from the template in blocks/workflow.md with this repo's values from repo.json (branches,
// required checks, per-package check commands, EC2 targets). Assets cannot hold placeholders, so the
// workflow is a generated file: owned, and drift-checked like the rest.
//
// Template syntax: `{{value}}`; a line holding only `<!-- if:flag -->` or `<!-- if:!flag -->` opens a
// section kept only when the flag holds, `<!-- endif -->` closes it (sections nest); a line starting
// `<!-- #` is a template note. An unknown value or flag is an error, never an empty string.

const fs = require('node:fs');
const path = require('node:path');

const OUT = '.claude/workflow.md';
const TEMPLATE = path.join('blocks', 'workflow.md');
const DEFAULT_TEMP_PREFIXES = ['wt/', 'claude/', 'cursor/', 'worktree-', 'bugfix/', 'feature/', 'fix/', 'chore/'];

const code = (s) => `\`${s}\``;
const list = (xs, conj = 'and') => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${conj} ${xs[xs.length - 1]}`);

// A check command as the workflow shows it: `cmd`, plus where to run it when that is not the root.
function command(c, defaultCwd) {
  const run = typeof c === 'string' ? c : c.run;
  const cwd = typeof c === 'string' ? defaultCwd : c.cwd !== undefined ? c.cwd : defaultCwd;
  return cwd && cwd !== '.' ? `${code(run)} (in ${code(cwd)})` : code(run);
}

function packages(cfg) {
  const pk = (cfg.checks && cfg.checks.packages) || {};
  return Object.entries(pk).map(([id, p]) => ({ id, label: p.label || id, ...p }));
}

function checksList(cfg) {
  const out = [];
  for (const p of packages(cfg)) {
    // Any one of the paths changing is enough, so they read as alternatives.
    const when = p.paths ? `when ${list(p.paths.map(code), 'or')} changed` : 'whenever anything changed';
    out.push(`  - **${p.label}**, ${when}:`);
    for (const c of p.verify) out.push(`    - ${command(c, p.cwd)}`);
    if (p.prePush) out.push(`    - Before a push, instead: ${p.prePush.map((c) => command(c, p.cwd)).join(', ')}.`);
    if (p.needs) {
      const names = p.needs.map((n) => `**${(packages(cfg).find((x) => x.id === n) || { label: n }).label}**`);
      out.push(names.length > 1 ? `    - First rebuild whichever of ${list(names)} changed.` : `    - First rebuild ${names[0]} if it changed.`);
    }
    if (p.note) out.push(`    - ${p.note}`);
  }
  out.push('  - The pre-push checks are the same commands, unless a package names its own "before a push" list.');
  return out.join('\n');
}

function values(cfg) {
  const b = cfg.branches;
  const pk = packages(cfg);
  const checks = cfg.checks || {};
  const run = checks.run;
  const passes = (cfg.workflow && cfg.workflow.passes) || (pk.length ? [...pk.map((p) => p.label), 'tests'] : ['shared code', 'the code that uses it', 'tests']);
  const ec2Targets = Object.entries((cfg.ec2 && cfg.ec2.targets) || {}).map(([alias, t]) => {
    const what = t.tier === 'prod' ? 'production, asks every time' : `${t.tier}, runs unasked`;
    return `- ${code(alias)}: ${what}${t.name ? ` (${code(t.name)})` : ''}.`;
  });
  const onHold = (cfg.jira && cfg.jira.onHoldStatus) || '';
  const v = {
    name: cfg.name,
    production: b.production,
    integration: b.integration || '',
    requiredChecks: list((cfg.ci.requiredChecks || []).map(code)) || 'the required checks',
    jiraKey: cfg.jira ? cfg.jira.projectKey : '',
    onHoldStatus: onHold,
    // The board's on-hold status sits in Jira's In Progress category, so the In Progress searches leave it out.
    // A JQL string literal escapes its backslashes and double quotes.
    onHoldClause: onHold ? ` AND status != "${onHold.replace(/[\\"]/g, '\\$&')}"` : '',
    tempPrefixes: list((b.tempPrefixes || DEFAULT_TEMP_PREFIXES).map((p) => code(p))),
    passes: passes.join(', then '),
    quickChecks: pk.filter((p) => p.quick).map((p) => `  - ${p.label}: ${p.quick.map((c) => command(c, p.cwd)).join(', ')}`).join('\n'),
    runCommand: run ? `${command(run.cwd ? { run: run.command, cwd: run.cwd } : run.command)}${run.note ? `. ${run.note.replace(/\.$/, '')}` : ''}` : '',
    checksList: pk.length ? checksList(cfg) : '',
    alwaysChecks: (checks.always || []).map((c) => command(c)).join(', '),
    fullChecks: (checks.full || []).map((c) => command(c)).join(', '),
    region: (cfg.ec2 && cfg.ec2.region) || 'the configured region',
    ec2Targets: ec2Targets.join('\n'),
    secrets: (cfg.secrets || []).map((s) => `  - ${code(s.name)}, in ${s.store}: ${s.purpose}.`).join('\n'),
    scripts: (cfg.scripts || []).map((s) => `  - **${s.name}:** ${code(s.command)}; ${s.purpose}.`).join('\n'),
  };
  const excluded = (cfg.skills && cfg.skills.exclude) || [];
  const flags = {
    twoTier: Boolean(b.integration),
    openspec: !(cfg.workflow && cfg.workflow.openspec === false),
    bugWorkflow: Boolean(cfg.jira) && !excluded.includes('bug-workflow'),
    hasQuick: pk.some((p) => p.quick),
    hasRun: Boolean(run),
    hasChecks: pk.length > 0,
    hasAlways: Boolean(checks.always && checks.always.length),
    hasFull: Boolean(checks.full && checks.full.length),
    hasSupabase: cfg.mcp.servers.includes('supabase'),
    hasEc2: ec2Targets.length > 0,
    hasSecrets: Boolean(cfg.secrets && cfg.secrets.length),
    hasScripts: Boolean(cfg.scripts && cfg.scripts.length),
    hasOnHold: Boolean(onHold),
  };
  return { v, flags };
}

function renderTemplate(template, { v, flags }) {
  const out = [];
  const keep = [];
  for (const line of template.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('<!-- #')) continue;
    const open = /^<!-- if:(!?)(\w+) -->$/.exec(line);
    if (open) {
      if (!(open[2] in flags)) throw new Error(`workflow template: unknown flag "${open[2]}"`);
      keep.push(open[1] ? !flags[open[2]] : flags[open[2]]);
      continue;
    }
    if (line === '<!-- endif -->') {
      if (!keep.length) throw new Error('workflow template: an endif with no if');
      keep.pop();
      continue;
    }
    if (keep.every(Boolean)) out.push(line);
  }
  if (keep.length) throw new Error('workflow template: an if is never closed');
  const text = out.join('\n').replace(/\{\{(\w+)\}\}/g, (m, k) => {
    if (!(k in v)) throw new Error(`workflow template: unknown value {{${k}}}`);
    return v[k];
  });
  // Dropped sections can leave runs of blank lines.
  return `${text.replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

// The generated file, from the template beside this generator (upstream or vendored).
function renderWorkflow(cfg, genBase) {
  const template = fs.readFileSync(path.join(genBase, TEMPLATE), 'utf8');
  return { path: OUT, content: renderTemplate(template, values(cfg)) };
}

// The bug-workflow skill: Jira-driven, so it is rendered with the repo's Jira values, and only for a
// repo with Jira that has not excluded it.
const BUG_WORKFLOW = 'bug-workflow';
const BUG_OUT = `.claude/skills/${BUG_WORKFLOW}/SKILL.md`;
const BUG_TEMPLATE = path.join('blocks', 'bug-workflow.md');

function wantsBugWorkflow(cfg) {
  return Boolean(cfg.jira) && !((cfg.skills && cfg.skills.exclude) || []).includes(BUG_WORKFLOW);
}

function bugWorkflowValues(cfg) {
  const review = cfg.jira.reviewStatus || '';
  return {
    v: {
      jiraKey: cfg.jira.projectKey,
      bugIssueType: cfg.jira.bugIssueType || 'Bug',
      reviewStatus: review,
      statuses: ['To Do', 'In Progress', ...(review ? [review] : []), 'Done'].join(' / '),
      reviewOrProgress: review || 'In Progress',
      production: cfg.branches.production,
      // Where its PR goes: the integration branch, or production in a repo without one.
      base: cfg.branches.integration || cfg.branches.production,
      baseRole: cfg.branches.integration ? 'integration branch' : 'production branch (it has no integration branch)',
    },
    // twoTier: a fix merged into the integration branch is Done only with the promotion to production.
    flags: { hasReviewStatus: Boolean(review), twoTier: Boolean(cfg.branches.integration) },
  };
}

function renderBugWorkflow(cfg, genBase) {
  const template = fs.readFileSync(path.join(genBase, BUG_TEMPLATE), 'utf8');
  return { path: BUG_OUT, content: renderTemplate(template, bugWorkflowValues(cfg)) };
}

// AGENTS.md's two managed blocks: the policy, the same text in every repo, and this repo's facts.
const POLICY = path.join('blocks', 'agents-policy.md');
const FACTS = path.join('blocks', 'agents-facts.md');

function agentsBlocks(cfg, genBase) {
  const { v, flags } = values(cfg);
  const targets = Object.entries((cfg.ec2 && cfg.ec2.targets) || {}).map(([alias, t]) => `${code(alias)} (${t.tier === 'prod' ? 'production, asks' : `${t.tier}, unasked`})`);
  const facts = renderTemplate(fs.readFileSync(path.join(genBase, FACTS), 'utf8'), {
    v: { ...v, mcpServers: list(cfg.mcp.servers.map(code)) || 'none', ec2Aliases: list(targets), jiraEpics: list(((cfg.jira && cfg.jira.epics) || []).map((e) => `${code(e.key)} ${e.name}`)) },
    flags: { ...flags, hasJira: Boolean(cfg.jira), hasEpics: Boolean(cfg.jira && cfg.jira.epics && cfg.jira.epics.length) },
  });
  const policy = fs.readFileSync(path.join(genBase, POLICY), 'utf8').replace(/\r\n/g, '\n').trim();
  return [
    { path: 'AGENTS.md', style: 'markdown', id: 'policy', position: 'top', body: policy },
    { path: 'AGENTS.md', style: 'markdown', id: 'repo-facts', after: 'policy', body: facts.trim() },
  ];
}

module.exports = { OUT, BUG_WORKFLOW, BUG_OUT, DEFAULT_TEMP_PREFIXES, renderWorkflow, renderBugWorkflow, wantsBugWorkflow, agentsBlocks, renderTemplate, values };
