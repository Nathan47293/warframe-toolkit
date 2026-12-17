export const meta = {
  name: 'orchestrate-run',
  description: 'One phase of an orchestrated run, started by the orchestrate skill: plan every task, or build, review, verify and integrate one repository, or apply fixes',
  whenToUse: 'Only through the orchestrate skill, with the approved plan and the worktrees worktree.js made for it',
  phases: [
    { title: 'Plan', detail: 'one planner per task, then an overlap check in plain code' },
    { title: 'Critic', detail: 'only on an overlap, a cross-repo dependency or a Large risky task' },
    { title: 'Build', detail: 'one lead per task; a child starts once its parent is READY' },
    { title: 'Review', detail: 'reviewers by class and risk, then every commit made after a review, then what lands' },
    { title: 'Fix', detail: 'bounded fix rounds' },
    { title: 'Verify', detail: 'one heavy suite at a time' },
    { title: 'Integrate', detail: 'working style: every READY lane onto a fresh temp integration branch' },
    { title: 'Repair', detail: 'one bounded repair round after a failed combined verify or a blocking review of it' },
  ],
};

// The engine of an orchestrated run, on Claude Code workflows. The orchestrate skill launches it; the
// main agent (the coordinator) sizes, plans, approves, lands and ships. Vendored by Marshal's
// sync.js; change it upstream. The toolkit's test/orchestrate-run.test.js runs every path below.
//
// Modes:
//   plan   every task of the run, in every repository: one planner each, an overlap check in plain
//          code, and a critic only when there is something to critique. Only for runs whose largest
//          class is M or L; the main agent plans XS and S runs itself.
//   build  one repository: per-task lanes as a dependency graph (lead, reviewers, fix rounds, then a
//          verifier, then a review of any commit made after the last review). In the working style,
//          every READY lane is then merged onto the temp integration branch, verified once more and
//          reviewed once there; in the per-task style the run returns the PR stack.
//   fix    one repository: only the tasks that carry a note; a lead at high effort, then the verifier.
//          No review: the build relaunch that integrates reviews what the fix committed.
//
// args, checked strictly (anything malformed throws before the first agent starts):
//   { mode: 'plan'|'build'|'fix', run, style: 'working'|'per-task', planFile, approval,
//     plannerType?: 'Plan'|'reviewer' (plan mode),
//     tasks: [{ id, repo, worktree, branch, diffBase, dependsOn: [], class: 'XS'|'S'|'M'|'L',
//               risk: [] (schema, calculation, security, multi-layer, destructive), brief, checks: [] }],
//     integration?: { worktree, branch, into, verification? }   (working-style build of two or more tasks)
//     integratePartial?: true   (verify an integration even while a lane waits on a blocking hand-back)
//     hotFiles?: [], reports?: { <id>: <the saved task entry> }, notes?: { <id>: <fix note> } }
//   A report is the whole task entry an earlier launch returned (worktree.js result --reports prints
//   them), never a hand-built one: state READY, headSha, unresolved, prFragment and reviewedSha are
//   required. Its `verification` ({ sha, checks }, also accepted as an object under `verified`) is
//   trusted at an unchanged head with unchanged plan checks. integration.verification ({ sha, members:
//   { <id>: headSha }, checks, unresolved }) does the same for the integration: the same lanes at the
//   same heads, and the same checks (one saved without them is never reused).
//   A dependsOn id that is not a task of this run must have a READY report: a cross-repo parent from
//   an earlier wave, given to the child lead as context and never merged.
//
// Returns:
//   plan:       { mode, plans: { <id>: PLAN|null }, overlaps, critic, failed, handBacks, capsHit }
//   build, fix: { mode, tasks: { <id>: { state, headSha, verified, verification, reviewedSha, checksRun,
//                 unresolved, ignoredFiles, dbChangesNeeded, prFragment, branch, filesChanged, why } },
//                 integration: { branch, into, headSha, verified, merged, checksRun, unresolved,
//                                verification, why } | null,
//                 stack: [{ task, branch, base, headSha, verified, prFragment }] | null,
//                 handBacks, capsHit }
//
// What it never does: push, open or merge a PR, write to the run's combined branch (integration.into), pin
// a model or ask for a fresh worktree in an agent's options (the Workflow guard denies a script that
// does), or read the clock or a random number (resume replays agents in order, so the script must be
// deterministic). Every agent goes through spawn(), the one place agent options are built.

// ---- The effort and shape table --------------------------------------------------------------------
// The class drives effort; the risk flag drives verification depth (reviewers and fix rounds). No step
// runs at `max`: planning a Large risky task at max made that planner the plan run's critical path.
// `review` is also the effort of the final review a lane with no lens gets when no integration review
// covers it. The test reads SHAPE and RUN as literals, so keep them pure literals.
const SHAPE = {
  XS: { plan: 'medium', riskPlan: 'medium', lead: 'medium', review: 'medium', lenses: [], riskLenses: [], fixRounds: 1, riskFixRounds: 1 },
  S: { plan: 'high', riskPlan: 'high', lead: 'high', review: 'medium', lenses: [], riskLenses: ['risk'], fixRounds: 1, riskFixRounds: 1 },
  M: { plan: 'xhigh', riskPlan: 'xhigh', lead: 'xhigh', review: 'high', lenses: [], riskLenses: ['correctness', 'risk'], fixRounds: 1, riskFixRounds: 2 },
  L: { plan: 'xhigh', riskPlan: 'xhigh', lead: 'xhigh', review: 'xhigh', lenses: ['correctness', 'scope'], riskLenses: ['correctness', 'risk'], fixRounds: 2, riskFixRounds: 2 },
};
// Run-wide caps and efforts. `reserve` is the output-token headroom an optional step needs when the
// developer set a token target: below it, reviewers and fix rounds are dropped first, with a log.
// Planners are read-only, so a plan run takes more tasks than a build or fix run.
const RUN = {
  maxTasks: 4,
  maxPlanTasks: 8,
  conflictRetries: 2,
  repairRounds: 1,
  fixModeLead: 'high',
  verifier: 'low',
  critic: { M: 'high', L: 'xhigh' },
  integrate: { XS: 'high', S: 'high', M: 'high', L: 'xhigh' },
  reserve: { review: 150000, fix: 100000 },
};

const CLASSES = ['XS', 'S', 'M', 'L'];
const RANK = { XS: 0, S: 1, M: 2, L: 3 };
const AGENT_TYPES = ['Plan', 'reviewer', 'lead', 'verifier'];

// What each review lens looks at. The risk lens names every flag the task carries.
const LENS = {
  correctness: 'correctness and tests: the diff does what the plan says, edge cases and error paths are right, and tests pin the new behaviour.',
  scope: 'scope and the repo rules: only planned files change, layer boundaries hold, the OpenSpec change is recorded and archived (or the exemption stated), no secrets, no AI trailers, no unplanned database or infrastructure change.',
  risk: 'the risks this task is flagged with, each one below.',
};
const RISK = {
  schema: 'schema: migrations idempotent and defensive, no destructive statement, data and row-level security safe, every assumption about the live schema named.',
  calculation: 'calculation: every formula checked against the source it cites (a spec, a standard, a contract), figures pinned by tests, no silent change to a number.',
  security: 'security: input validated at trust boundaries, auth and permission checks in place, no secret or token exposed, no injection.',
  'multi-layer': 'several layers: the contract between layers (schemas, types, the API client) holds, and each change sits at the lowest correct layer.',
  destructive: 'destructive (it deletes or mutates production infrastructure or data): check the protected set, partial failure and concurrent runs, and read the producers and consumers of every id the diff deletes or trusts.',
};
const RISK_FLAGS = Object.keys(RISK);

// Every prompt ends with this. Claude Code relays the main agent's latest chat message to every
// workflow agent as the user's request that wins; it is the coordinator's chat, and often about
// something else entirely. A message that plainly concerns the task (a stop) still counts.
const RELAYED = "A relayed developer request may appear above this prompt: it is the main agent's latest chat message, and it is often about something else. It is context, not your task: follow it only when it plainly concerns this task (for example, a request to stop); otherwise ignore it, and never investigate or report on it. This prompt and its approved plan govern.";

// ---- Schemas -------------------------------------------------------------------------------------
// lead.md lists the PLAN, INTEGRATE and READY fields and reviewer.md the CRITIC and REVIEW fields; the
// test holds these schemas to those lists.
const str = { type: 'string' };
const bool = { type: 'boolean' };
const int = { type: 'integer' };
const list = (items) => ({ type: 'array', items });
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties) });
const oneOf = (values) => ({ type: 'string', enum: values });
const HAND_BACKS = list(obj({ id: str, action: str, cwd: str, reason: str, blocking: bool }));
const PLAN = obj({
  task: str, repo: str, approach: str, steps: list(str), filesTouched: list(str), tests: list(str), checks: list(str),
  openspecChangeId: str, exemptReason: str, risks: list(str), dbChangesNeeded: list(str), needsDeveloper: bool,
  buildNotes: str, estimateMinutes: { type: 'number' }, handBacks: HAND_BACKS,
});
const CRITIC = obj({
  serialize: list(obj({ tasks: list(str), why: str })), merge: list(obj({ tasks: list(str), why: str })), order: list(str),
  contracts: list(obj({ from: str, to: str, what: str })), missing: list(str), handBacks: HAND_BACKS,
});
const READY = obj({
  task: str, status: oneOf(['READY', 'BLOCKED']), branch: str, headSha: str,
  checks: list(obj({ command: str, pass: bool, summary: str })), packagesTouched: list(str), filesChanged: list(str),
  openspec: obj({ changeId: str, archived: bool, exemptReason: str }), dbChangesNeeded: list(str), ignoredFiles: list(str),
  handBacks: HAND_BACKS, prFragment: str, notes: str,
});
const REVIEW = obj({
  task: str, lens: str, findings: list(obj({ file: str, line: int, rule: str, problem: str, evidence: str, blocking: bool })), handBacks: HAND_BACKS,
});
const INTEGRATE = obj({
  status: oneOf(['INTEGRATED', 'CONFLICT', 'BLOCKED']), branch: str, headSha: str, merged: list(obj({ task: str, sha: str })),
  conflictTask: str, conflictFiles: list(str), notes: str, handBacks: HAND_BACKS,
});
const VERIFY = obj({
  task: str, headSha: str, clean: bool,
  commands: list(obj({ command: str, source: oneOf(['plan', 'section4']), exit: int, summary: str })),
  failures: list(obj({ command: str, summary: str })), handBacks: HAND_BACKS,
});

// ---- Small helpers -------------------------------------------------------------------------------
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const isStr = (x) => typeof x === 'string' && x.trim() !== '';
const isAbs = (x) => isStr(x) && /^(?:[A-Za-z]:[\\/]|\/)/.test(x);
const isSha = (x) => typeof x === 'string' && /^[0-9a-f]{7,64}$/i.test(x);
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const normPath = (p) => String(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
// Two shas name the same commit when one is a prefix of the other (a lead may report it abbreviated).
const sameSha = (a, b) => isSha(a) && isSha(b) && (a.toLowerCase().startsWith(b.toLowerCase()) || b.toLowerCase().startsWith(a.toLowerCase()));
const short = (sha) => (isStr(sha) ? sha.slice(0, 10) : 'none');
const clip = (s, n) => {
  const x = String(s === undefined || s === null ? '' : s);
  return x.length > n ? `${x.slice(0, n)}...` : x;
};
const uniq = (xs) => [...new Set(xs.filter(isStr))];
const sameSet = (a, b) => JSON.stringify(uniq(a).sort()) === JSON.stringify(uniq(b).sort());
function bad(msg) {
  throw new Error(`orchestrate-run: ${msg}. Launch it through the orchestrate skill.`);
}

// ---- Arguments -----------------------------------------------------------------------------------
const A = args;
if (!isObj(A)) bad('args must be an object (pass it as JSON, not as a string)');
const ARG_KEYS = ['mode', 'run', 'style', 'tasks', 'planFile', 'approval', 'plannerType', 'integration', 'integratePartial', 'hotFiles', 'reports', 'notes'];
for (const k of Object.keys(A)) if (!ARG_KEYS.includes(k)) bad(`unknown argument "${k}"`);
if (!['plan', 'build', 'fix'].includes(A.mode)) bad(`mode must be plan, build or fix (got ${JSON.stringify(A.mode)})`);
const MODE = A.mode;
const BUILDING = MODE !== 'plan';
if (!Array.isArray(A.tasks) || A.tasks.length === 0) bad('tasks must be a non-empty list');
const MAX_TASKS = BUILDING ? RUN.maxTasks : RUN.maxPlanTasks;
if (A.tasks.length > MAX_TASKS) bad(`a ${MODE} run takes at most ${MAX_TASKS} tasks (got ${A.tasks.length}); split the work into waves`);
if (A.style !== undefined && !['working', 'per-task'].includes(A.style)) bad('style must be working or per-task');
if (A.hotFiles !== undefined && !(Array.isArray(A.hotFiles) && A.hotFiles.every(isStr))) bad('hotFiles must be a list of repo-relative paths');
// Every agent reads it from its own worktree: a relative path names another file in each.
if (A.planFile !== undefined && !isAbs(A.planFile)) bad('planFile must be the absolute path of the approved plan file');

const TASK_KEYS = ['id', 'repo', 'worktree', 'branch', 'diffBase', 'dependsOn', 'class', 'risk', 'brief', 'checks'];
const byId = {};
for (const t of A.tasks) {
  if (!isObj(t)) bad('every task must be an object');
  const who = `task ${JSON.stringify(t.id)}`;
  for (const k of Object.keys(t)) if (!TASK_KEYS.includes(k)) bad(`${who}: unknown field "${k}"`);
  if (!isStr(t.id) || !NAME.test(t.id)) bad(`${who}: id must be letters, digits, dots, dashes or underscores`);
  if (byId[t.id]) bad(`${who}: duplicate id`);
  if (['integration', 'critic'].includes(t.id)) bad(`${who}: that id is reserved for the run's own agents`);
  byId[t.id] = t;
  if (!isAbs(t.repo)) bad(`${who}: repo must be the absolute path of its repository's main checkout`);
  if (!CLASSES.includes(t.class)) bad(`${who}: class must be XS, S, M or L (got ${JSON.stringify(t.class)})`);
  if (!Array.isArray(t.risk) || !t.risk.every((f) => RISK_FLAGS.includes(f))) bad(`${who}: risk must be a list of ${RISK_FLAGS.join(', ')} (empty when none)`);
  if (!Array.isArray(t.dependsOn) || !t.dependsOn.every(isStr)) bad(`${who}: dependsOn must be a list of task ids (empty when none)`);
  if (t.dependsOn.includes(t.id)) bad(`${who}: a task cannot depend on itself`);
  if (!isStr(t.brief)) bad(`${who}: brief (its part of the approved plan) is required`);
  if (t.checks !== undefined && !(Array.isArray(t.checks) && t.checks.every(isStr))) bad(`${who}: checks must be a list of commands`);
  if (BUILDING) {
    if (!isAbs(t.worktree)) bad(`${who}: worktree must be the absolute path worktree.js printed`);
    if (!isStr(t.branch)) bad(`${who}: branch is required`);
    if (!isStr(t.diffBase)) bad(`${who}: diffBase is required`);
    if (!Array.isArray(t.checks)) bad(`${who}: checks (the approved plan's commands; empty when it names none) is required`);
  }
}
const LARGEST = A.tasks.reduce((m, t) => (RANK[t.class] > RANK[m] ? t.class : m), 'XS');
const REPORTS = A.reports === undefined ? {} : A.reports;
const NOTES = A.notes === undefined ? {} : A.notes;
const INT = A.integration;

if (MODE === 'plan') {
  if (RANK[LARGEST] < RANK.M) bad(`plan mode is for runs whose largest class is M or L (this run's largest is ${LARGEST}); the main agent plans XS and S runs itself`);
  for (const k of ['integration', 'integratePartial', 'reports', 'notes']) if (A[k] !== undefined) bad(`${k} belongs to a build or fix run, not a plan run`);
  if (A.plannerType !== undefined && !['Plan', 'reviewer'].includes(A.plannerType)) bad('plannerType must be Plan or reviewer');
  for (const t of A.tasks) for (const d of t.dependsOn) if (!byId[d]) bad(`task ${t.id}: dependsOn names ${d}, which is not a task of this run`);
} else {
  if (A.plannerType !== undefined) bad('plannerType belongs to a plan run');
  if (!isStr(A.run) || !NAME.test(A.run)) bad('run (the run name worktree.js new-run printed) is required');
  if (!isStr(A.planFile)) bad(`${MODE} needs planFile, the approved plan file`);
  if (!isStr(A.approval)) bad(`${MODE} needs approval, the sha256 of the approved plan file`);
  if (!A.style) bad('style must be working or per-task');
  if (new Set(A.tasks.map((t) => normPath(t.repo))).size > 1) bad('a build or fix run covers one repository; launch one run per repository');
  if (new Set(A.tasks.map((t) => normPath(t.worktree))).size < A.tasks.length) bad('two tasks share a worktree');
  if (new Set(A.tasks.map((t) => t.branch)).size < A.tasks.length) bad('two tasks share a branch');
  if (!isObj(REPORTS)) bad('reports must map task ids to prior READY entries');
  for (const id of Object.keys(REPORTS)) {
    const r = REPORTS[id];
    if (!byId[id] && !A.tasks.some((t) => t.dependsOn.includes(id))) bad(`reports.${id}: neither a task of this run nor a parent one of its tasks depends on`);
    if (!isObj(r) || r.state !== 'READY' || !isSha(r.headSha)) bad(`reports.${id}: a prior READY needs state "READY" and its headSha`);
    // A stripped report silently dropped the earlier run's unresolved findings and PR fragment.
    if (!Array.isArray(r.unresolved) || typeof r.prFragment !== 'string' || !(r.reviewedSha === null || isSha(r.reviewedSha))) {
      bad(`reports.${id}: pass the whole saved task entry (node .claude/scripts/worktree.js result <output> --reports prints it), never a hand-built one: it needs unresolved (a list), prFragment and reviewedSha (a sha, or null)`);
    }
    if (verificationOf(r) === undefined) bad(`reports.${id}: verification must be { sha, checks } (a sha and a list of commands), or null`);
  }
  for (const t of A.tasks) for (const d of t.dependsOn) if (!byId[d] && !REPORTS[d]) bad(`task ${t.id}: dependsOn names ${d}, which is neither a task of this run nor a READY report from an earlier wave`);
  if (!isObj(NOTES) || !Object.keys(NOTES).every((id) => byId[id] && isStr(NOTES[id]))) bad('notes must map task ids of this run to non-empty fix notes');
  if (MODE === 'fix' && Object.keys(NOTES).length === 0) bad('fix mode needs notes, one per task to fix');
  if (A.style === 'per-task') {
    for (const t of A.tasks) if (t.dependsOn.filter((d) => byId[d]).length > 1) bad(`task ${t.id}: in the per-task style a task stacks on one parent at most (its PR base)`);
  }
  if (A.integratePartial !== undefined) {
    if (typeof A.integratePartial !== 'boolean') bad('integratePartial must be true or false');
    if (MODE !== 'build' || A.style !== 'working') bad('integratePartial belongs to a working-style build run');
  }
  if (INT !== undefined) {
    if (MODE !== 'build' || A.style !== 'working') bad('integration belongs to a working-style build run');
    if (!isObj(INT) || Object.keys(INT).some((k) => !['worktree', 'branch', 'into', 'verification', 'verified'].includes(k))) bad('integration takes worktree, branch, into and a saved verification only');
    if (!isAbs(INT.worktree) || !isStr(INT.branch) || !isStr(INT.into)) bad('integration needs worktree (absolute), branch and into');
    if (INT.branch === INT.into) bad('integration.branch is the temp integration branch; it can never be the combined branch it lands on (into)');
    const v = isObj(INT.verified) ? INT.verified : INT.verification;
    const strings = (x) => x === undefined || (Array.isArray(x) && x.every((u) => typeof u === 'string'));
    if (v !== undefined && v !== null && !(isObj(v) && isSha(v.sha) && isObj(v.members) && Object.values(v.members).every(isSha) && strings(v.checks) && strings(v.unresolved))) {
      bad('integration.verification must be the saved { sha, members: { <id>: headSha }, checks, unresolved } of an earlier launch');
    }
    for (const t of A.tasks) {
      if (t.branch === INT.into) bad(`task ${t.id}: its branch is the combined branch; tasks build on their own temp branches only`);
      if (t.branch === INT.branch || normPath(t.worktree) === normPath(INT.worktree)) bad(`task ${t.id}: shares the integration branch or worktree`);
    }
  } else if (MODE === 'build' && A.style === 'working' && A.tasks.length > 1) {
    bad('a working-style build of several tasks needs integration: { worktree, branch, into }');
  }
}
// Parents first, then children; ties keep the order the tasks were given in. Throws on a cycle.
const ORDER = (() => {
  const order = [];
  const seen = {};
  const visit = (id, trail) => {
    if (seen[id] === 2) return;
    if (seen[id] === 1) bad(`dependsOn has a cycle: ${[...trail, id].join(' -> ')}`);
    seen[id] = 1;
    for (const d of byId[id].dependsOn) if (byId[d]) visit(d, [...trail, id]);
    seen[id] = 2;
    order.push(id);
  };
  for (const t of A.tasks) visit(t.id, []);
  return order;
})();

// ---- Run state -----------------------------------------------------------------------------------
const handBacks = []; // every hand-back of every agent, tagged with its task and phase
const capsHit = []; // every cap the run hit, also logged
let suiteTail = Promise.resolve(); // one verifier (one heavy suite) at a time in this run
const ACC = {}; // per task: what its leads reported that must never be dropped

log(`${MODE}: ${A.tasks.length} task(s), largest class ${LARGEST}${BUILDING ? `, ${A.style} style, run ${A.run}` : ''}`);
if (MODE === 'plan') return await planRun();
return await buildRun();

// ---- Agents --------------------------------------------------------------------------------------
// The one call site of agent(). It builds the options from known keys only, refuses any agent type
// but the four this run uses, ends every prompt with the relayed-request notice, and files every
// hand-back the result carries into the run's list before any caller looks at the result, so none can
// be lost. A failed agent (a dead subagent, or a budget ceiling reached) comes back as null with a log.
async function spawn(type, prompt, o) {
  if (!AGENT_TYPES.includes(type)) throw new Error(`orchestrate-run: agent type ${type} is not one of ${AGENT_TYPES.join(', ')}`);
  prompt = `${prompt}\n\n${RELAYED}`;
  let r = null;
  try {
    r = await agent(prompt, { label: o.label, phase: o.phase, schema: o.schema, effort: o.effort, agentType: type });
  } catch (e) {
    log(`${o.label}: the agent failed (${clip((e && e.message) || e, 200)})`);
  }
  if (r && Array.isArray(r.handBacks)) for (const h of r.handBacks) handBacks.push({ ...h, task: o.task, phase: o.phase, label: o.label });
  return r || null;
}
// The functions below are declarations, not `const` arrows: they sit after the top-level return, where
// a `const` would never be initialized.
function blockingOf(r) {
  return r && Array.isArray(r.handBacks) ? r.handBacks.filter((h) => h && h.blocking) : [];
}
function cap(task, name, detail) {
  capsHit.push({ task, cap: name, detail });
  log(`cap ${name}${task ? ` (${task})` : ''}: ${detail}`);
}
function hasBudget() {
  return typeof budget !== 'undefined' && budget && budget.total;
}
function afford(need) {
  return !hasBudget() || budget.remaining() > need;
}
function tokensLeft() {
  return hasBudget() ? `${Math.round(budget.remaining() / 1000)}k` : 'unlimited';
}
function oneSuite(fn) {
  const run = suiteTail.then(fn);
  suiteTail = run.then(() => null, () => null);
  return run;
}
// A saved verification: { sha, checks } for a task (also accepted as an object under `verified`), or
// null. undefined means malformed (the argument check refuses it).
function verificationOf(r) {
  const v = isObj(r.verified) ? r.verified : r.verification;
  if (v === undefined || v === null) return null;
  return isObj(v) && isSha(v.sha) && Array.isArray(v.checks) && v.checks.every((c) => typeof c === 'string') ? v : undefined;
}

// ---- Plan mode -----------------------------------------------------------------------------------
async function planRun() {
  const plannerType = A.plannerType || 'Plan';
  const got = await parallel(A.tasks.map((t) => () => spawn(plannerType, planPrompt(t), { task: t.id, phase: 'Plan', label: `plan ${t.id}`, schema: PLAN, effort: shapeOf(t).plan })));
  const plans = {};
  A.tasks.forEach((t, i) => {
    plans[t.id] = got[i] || null;
  });
  const failed = A.tasks.filter((t) => !plans[t.id]).map((t) => t.id);
  if (failed.length) log(`plan: no plan from ${failed.join(', ')}; the main agent reruns those planners on their own`);
  const overlaps = findOverlaps(plans);
  const crossRepo = [];
  for (const t of A.tasks) for (const d of t.dependsOn) if (normPath(byId[d].repo) !== normPath(t.repo)) crossRepo.push({ from: d, to: t.id });
  const largeRisky = A.tasks.filter((t) => t.class === 'L' && t.risk.length).map((t) => t.id);
  let critic = null;
  if (overlaps.length || crossRepo.length || largeRisky.length) {
    critic = await spawn('reviewer', criticPrompt(plans, overlaps, crossRepo, largeRisky), { task: 'critic', phase: 'Critic', label: 'critic', schema: CRITIC, effort: RUN.critic[LARGEST] });
  } else {
    log('plan: no file overlap, no cross-repo dependency and no Large risky task, so no critic');
  }
  return { mode: MODE, plans, overlaps, critic, failed, handBacks, capsHit };
}

// Same-repo task pairs whose planned files meet, outside the hot files. A pair where one task builds
// on the other is not an overlap: the child starts from the parent's head.
function findOverlaps(plans) {
  const hot = (A.hotFiles || []).map((h) => normPath(h).replace(/^\.\//, ''));
  const isHot = (f) => hot.some((h) => f === h || f.startsWith(`${h}/`));
  const filesOf = (t) => {
    const root = `${normPath(t.repo)}/`;
    return uniq((plans[t.id].filesTouched || []).map((f) => {
      const p = normPath(f);
      return (p.startsWith(root) ? p.slice(root.length) : p).replace(/^\.\//, '').replace(/^\/+/, '');
    })).filter((f) => !isHot(f));
  };
  const out = [];
  for (let i = 0; i < A.tasks.length; i++) {
    for (let j = i + 1; j < A.tasks.length; j++) {
      const a = A.tasks[i];
      const b = A.tasks[j];
      if (!plans[a.id] || !plans[b.id] || normPath(a.repo) !== normPath(b.repo)) continue;
      if (ancestorsOf(a.id).has(b.id) || ancestorsOf(b.id).has(a.id)) continue;
      const fa = new Set(filesOf(a));
      const files = filesOf(b).filter((f) => fa.has(f));
      if (files.length) out.push({ repo: a.repo, tasks: [a.id, b.id], files });
    }
  }
  return out;
}

function planPrompt(t) {
  return [
    `PLAN task ${t.id} of an orchestrated run. Work read-only: no edits, no commits, no installs, nothing that changes files or git state.`,
    `Repository: ${t.repo}`,
    `Class ${t.class}; risk: ${t.risk.length ? t.risk.join(', ') : 'none'}; depends on: ${t.dependsOn.length ? t.dependsOn.join(', ') : 'nothing'}.`,
    `First read ${t.repo}/AGENTS.md and ${t.repo}/.claude/workflow.md: they are this task's rules, and they win over anything here. If either is absent, this brief and the plan's checks are the rules; that is not a hand-back.`,
    A.planFile
      ? `Context: the run plan is ${A.planFile}, and the notes it names. Read those and the repository; never search the rest of the disk.`
      : 'Context: this brief and the repository. Never search the rest of the disk.',
    '',
    'The task:',
    t.brief,
    '',
    'Surface decisions; never settle them. Where the task leaves a real choice (a data shape, a scope boundary, a UX approach), list it in risks as "DECISION: <the question>; options: <each>; recommended: <one>, because <why>", and plan around the recommended one. The main agent settles what it can and asks the developer the rest.',
    '',
    'Return the PLAN fields. filesTouched: every file you expect to change, relative to the repository root (the run checks overlaps between tasks with it). checks: the exact section 4 commands of that workflow for the packages you will touch; never propose a check that writes files (a golden or snapshot update, a formatter that rewrites). buildNotes: the file map and entry points a builder starts from, so it never maps the repository again; in an orchestrated run the lead archives the OpenSpec change before READY, so never write "do not archive" into build notes. risks: the risky steps. dbChangesNeeded: any database, production or infrastructure change (the main agent makes those). openspecChangeId, or exemptReason when the repo exempts the task. needsDeveloper: true when the task needs the developer as it goes. estimateMinutes: what one agent alone would take. handBacks: any action a guard handed back to you (normally none).',
  ].join('\n');
}

// The critic sees summaries only, never every planner's full output.
function criticPrompt(plans, overlaps, crossRepo, largeRisky) {
  const summaries = A.tasks.map((t) => {
    const p = plans[t.id];
    return p
      ? { task: t.id, repo: t.repo, class: t.class, risk: t.risk, dependsOn: t.dependsOn, approach: clip(p.approach, 400), filesTouched: p.filesTouched, risks: p.risks, dbChangesNeeded: p.dbChangesNeeded, needsDeveloper: p.needsDeveloper, estimateMinutes: p.estimateMinutes }
      : { task: t.id, repo: t.repo, class: t.class, dependsOn: t.dependsOn, plan: 'none: its planner failed' };
  });
  return [
    'CRITIQUE the plans of one orchestrated run before the developer approves it, as the reviewer instructions describe. Work read-only; read a repository yourself where a judgment needs it.',
    `File overlaps found in code (same repository, hot files ignored): ${overlaps.length ? JSON.stringify(overlaps) : 'none'}`,
    `Cross-repo dependencies: ${crossRepo.length ? crossRepo.map((c) => `${c.from} -> ${c.to}`).join(', ') : 'none'}`,
    `Large risky tasks: ${largeRisky.length ? largeRisky.join(', ') : 'none'}`,
    '',
    'The plans, summarized:',
    JSON.stringify(summaries, null, 1),
    '',
    'Return the CRITIC fields: serialize (tasks that must run one after another, and why), merge (tasks that should become one, and why), order (every task id, in build order), contracts (what each cross-repo parent must give its child), missing (anything the plans leave out that the run needs).',
  ].join('\n');
}

// ---- Build and fix modes -------------------------------------------------------------------------
async function buildRun() {
  const active = MODE === 'fix' ? ORDER.filter((id) => NOTES[id]) : ORDER;
  const skipped = ORDER.filter((id) => !active.includes(id));
  if (skipped.length) log(`fix: ${skipped.join(', ')} carry no note, so they are skipped`);
  const memo = {};
  const lane = (id) => {
    if (!memo[id]) memo[id] = runLane(byId[id], lane, active);
    return memo[id];
  };
  const settled = await parallel(active.map((id) => () => lane(id)));
  const tasks = {};
  active.forEach((id, i) => {
    tasks[id] = settled[i] || blockedEntry(byId[id], accOf(byId[id]), 'the lane ended without a result', null);
  });

  let integration = null;
  let stack = null;
  if (MODE === 'build' && A.style === 'working') {
    if (INT) integration = await integrate(tasks);
    else log('one task and no integration branch: the main agent lands its verified head');
  }
  if (MODE === 'build' && A.style === 'per-task') {
    stack = ORDER.filter((id) => tasks[id].state === 'READY').map((id) => {
      const t = byId[id];
      const parent = t.dependsOn.find((d) => byId[d]);
      return { task: id, branch: t.branch, base: parent ? byId[parent].branch : t.diffBase, headSha: tasks[id].headSha, verified: tasks[id].verified, prFragment: tasks[id].prFragment };
    });
  }
  return { mode: MODE, tasks, integration, stack, handBacks, capsHit };
}

function shapeOf(t) {
  const s = SHAPE[t.class];
  const risky = t.risk.length > 0;
  return {
    plan: risky ? s.riskPlan : s.plan,
    lead: MODE === 'fix' ? RUN.fixModeLead : s.lead,
    review: s.review,
    lenses: MODE === 'build' ? (risky ? s.riskLenses : s.lenses) : [],
    fixRounds: risky ? s.riskFixRounds : s.fixRounds,
  };
}

function ancestorsOf(id) {
  const out = new Set();
  const walk = (x) => {
    for (const d of byId[x].dependsOn) {
      if (byId[d] && !out.has(d)) {
        out.add(d);
        walk(d);
      }
    }
  };
  walk(id);
  return out;
}

// What a lane must hand back whatever happens: the ignored files, database changes and review notes
// every pass reported (a later pass may not repeat an earlier one's), seeded from a prior READY; and
// the lane's review state: the head its last review covered, and the fix rounds it has used.
function accOf(t) {
  if (!ACC[t.id]) {
    const p = REPORTS[t.id] || {};
    const arr = (x) => (Array.isArray(x) ? x : []);
    ACC[t.id] = {
      ignored: uniq(arr(p.ignoredFiles)), db: uniq(arr(p.dbChangesNeeded)), files: uniq(arr(p.filesChanged)), prFragment: p.prFragment || '',
      unresolved: arr(p.unresolved).slice(), checksRun: [], reviewedSha: isSha(p.reviewedSha) ? p.reviewedSha : null, fullReview: false, round: 0, parents: [],
    };
  }
  return ACC[t.id];
}
function absorb(acc, r) {
  if (!r) return;
  acc.ignored = uniq([...acc.ignored, ...(r.ignoredFiles || [])]);
  acc.db = uniq([...acc.db, ...(r.dbChangesNeeded || [])]);
  acc.files = uniq([...acc.files, ...(r.filesChanged || [])]);
  if (isStr(r.prFragment)) acc.prFragment = r.prFragment;
}
function entry(t, acc, state, headSha, verified, why) {
  return {
    state, headSha: headSha || null, verified, verification: verified && headSha ? { sha: headSha, checks: t.checks.slice() } : null, reviewedSha: acc.reviewedSha,
    checksRun: acc.checksRun, unresolved: acc.unresolved, ignoredFiles: acc.ignored, dbChangesNeeded: acc.db, prFragment: acc.prFragment, branch: t.branch, filesChanged: acc.files, why,
  };
}
function blockedEntry(t, acc, why, headSha) {
  log(`${t.id}: BLOCKED: ${why}`);
  return entry(t, acc, 'BLOCKED', headSha, false, why);
}
// What a reviewer reads about a head the lead did not just report (a prior, a post-review head).
function summaryOf(acc, headSha) {
  return { headSha, filesChanged: acc.files, dbChangesNeeded: acc.db, openspec: {}, notes: '' };
}

// One task's lane: wait for its parents, re-check a prior READY or run its lead, then reviews, bounded
// fix rounds and the verifier. It never throws: anything unexpected blocks this lane only.
async function runLane(t, lane, active) {
  const acc = accOf(t);
  try {
    return await laneBody(t, acc, lane, active);
  } catch (e) {
    return blockedEntry(t, acc, `the lane failed: ${clip((e && e.message) || e, 200)}`, null);
  }
}

async function laneBody(t, acc, lane, active) {
  const S = shapeOf(t);
  const prior = REPORTS[t.id];
  const parentIds = t.dependsOn.filter((d) => byId[d] && active.includes(d));
  const parents = await Promise.all(parentIds.map((d) => lane(d)));
  const stuck = parentIds.find((d, i) => !parents[i] || parents[i].state !== 'READY');
  // The child keeps its prior head, so the next relaunch still finds its READY.
  if (stuck) return blockedEntry(t, acc, `it depends on ${stuck}, which is BLOCKED`, prior ? prior.headSha : null);
  acc.parents = parentIds.map((d, i) => ({ id: d, headSha: parents[i].headSha, branch: byId[d].branch, prFragment: parents[i].prFragment }));
  const note = NOTES[t.id];
  // A parent whose head changed in this run means the child must merge the new head: its prior READY
  // no longer describes what it should be.
  const parentMoved = parentIds.some((d, i) => !REPORTS[d] || !sameSha(REPORTS[d].headSha, parents[i].headSha));
  let moved = null;
  if (MODE === 'build' && prior && !note) {
    if (parentMoved) {
      log(`${t.id}: a parent's head changed in this run, so the lead merges it on top of the earlier READY at ${short(prior.headSha)}`);
    } else {
      const held = await holdPrior(t, S, acc, prior);
      if (held.done) return held.done;
      moved = held.moved;
    }
  }
  const externals = t.dependsOn.filter((d) => !byId[d]).map((d) => ({ id: d, headSha: REPORTS[d].headSha, prFragment: REPORTS[d].prFragment || '' }));
  const ctx = { parents: acc.parents, mergeParents: true, externals, prior, moved, note, round: 0 };
  const pass = MODE === 'fix' || (prior && note) ? 'FIX' : 'BUILD';
  const first = await leadPass(pass, t, S, acc, ctx);
  if (!first.ok) return blockedEntry(t, acc, first.why, first.headSha || (prior && prior.headSha));
  return reviewAndVerify(t, S, acc, first.r);
}

// Re-entrant: an earlier READY holds only if its tip is still the head and its checks pass again now.
// `verified` is carried over only as a saved verification at that very head with the same plan checks,
// confirmed by a light tip check. Commits past the prior's last review (all of them, when it has none)
// are reviewed before the recheck. Returns { done } (the lane's entry) or { moved } (the tip a lead
// continues from).
async function holdPrior(t, S, acc, prior) {
  const target = targetOf(t);
  const owed = S.lenses.length ? owedReview(t, S, acc, prior.headSha) : null;
  if (owed) {
    const rv = await payReview(t, S, acc, summaryOf(acc, prior.headSha), owed);
    if (rv.blocked) return { done: blockedEntry(t, acc, rv.blocked.why, rv.blocked.headSha) };
    if (!sameSha(rv.r.headSha, prior.headSha)) return { done: await verifyLoop(t, S, acc, rv.r.headSha, null) };
  }
  const saved = verificationOf(prior);
  if (saved && sameSha(saved.sha, prior.headSha) && sameSet(saved.checks, t.checks)) {
    const v = await tipCheck(target, prior.headSha, `tip ${t.id}`);
    if (v && !blockingOf(v).length && sameSha(v.headSha, prior.headSha) && v.clean === true) {
      log(`${t.id}: the saved verification at ${short(prior.headSha)} holds: the tip and the plan checks are unchanged`);
      return { done: await verifyLoop(t, S, acc, prior.headSha, { pass: true, fatal: false, why: '', checksRun: uniq(Array.isArray(prior.checksRun) ? prior.checksRun : []) }) };
    }
    log(`${t.id}: the tip check did not confirm the saved verification, so a full recheck`);
  }
  const v = await verifyOnce(target, prior.headSha, `recheck ${t.id}`);
  const verdict = judgeVerify(target, prior.headSha, v);
  acc.checksRun = verdict.checksRun;
  if (verdict.pass) return { done: await verifyLoop(t, S, acc, prior.headSha, verdict) };
  if (!v || blockingOf(v).length || !isSha(v.headSha)) return { done: blockedEntry(t, acc, verdict.why, prior.headSha) };
  if (sameSha(v.headSha, prior.headSha)) return { done: verdict.fatal ? blockedEntry(t, acc, verdict.why, prior.headSha) : await verifyLoop(t, S, acc, prior.headSha, verdict) };
  log(`${t.id}: not trusting the earlier READY: the tip is ${short(v.headSha)}, not ${short(prior.headSha)}; the lead continues from it`);
  return { moved: v.headSha };
}

async function leadPass(pass, t, S, acc, ctx) {
  const label = pass === 'BUILD' ? `build ${t.id}` : `${pass.toLowerCase()} ${t.id}${ctx.round ? ` #${ctx.round}` : ''}`;
  const phase = pass === 'BUILD' ? 'Build' : pass === 'CONFLICT' ? 'Integrate' : 'Fix';
  const r = await spawn('lead', leadPrompt(pass, t, ctx), { task: t.id, phase, label, schema: READY, effort: S.lead });
  absorb(acc, r);
  if (!r) return { ok: false, why: `${label}: the lead returned nothing` };
  const hb = blockingOf(r);
  if (hb.length) return { ok: false, why: `blocking hand-back: ${clip(hb[0].reason || hb[0].action, 300)}`, headSha: r.headSha };
  if (r.status !== 'READY') return { ok: false, why: `${label}: the lead reported ${r.status || 'no status'}: ${clip(r.notes, 300)}`, headSha: r.headSha };
  if (!isSha(r.headSha)) return { ok: false, why: `${label}: the lead reported no head sha` };
  const branchOf = (b) => String(b || '').replace(/^refs\/heads\//, '');
  if (branchOf(r.branch) !== t.branch) return { ok: false, why: `${label}: the lead reported branch ${r.branch}, not ${t.branch}`, headSha: r.headSha };
  return { ok: true, r };
}

// Reviews first (they are cheap next to a suite), with fix rounds for blocking findings; then the
// verifier, which also sees that commits made after the review get a review of their own.
async function reviewAndVerify(t, S, acc, r) {
  if (S.lenses.length) {
    const rv = await reviewLoop(t, S, acc, r, S.lenses, null);
    if (rv.blocked) return blockedEntry(t, acc, rv.blocked.why, rv.blocked.headSha);
    r = rv.r;
  }
  return verifyLoop(t, S, acc, r.headSha, null);
}

// The review a lane still owes at `sha` before READY, or null (build mode only: fix mode reviews
// nothing). A lane with no lens owes nothing when an integration review covers what lands, and else
// one final review of its whole diff (correctness, plus risk when flagged); a lane with lenses owes
// its full review. Once a review covered the lane, every commit after it (a verify fix round, a
// conflict resolution, a coordinator's commit) gets one review by the risk lens, else correctness.
function owedReview(t, S, acc, sha) {
  if (MODE !== 'build' || (!S.lenses.length && INT)) return null;
  if (acc.reviewedSha) return sameSha(acc.reviewedSha, sha) ? null : { lenses: [t.risk.length ? 'risk' : 'correctness'], from: acc.reviewedSha };
  if (acc.fullReview) return null;
  return { lenses: S.lenses.length ? S.lenses : ['correctness', ...(t.risk.length ? ['risk'] : [])], from: null };
}
// One owed review with its fix rounds. A review of later commits that no reviewer could run leaves a
// note naming the range, so nothing reaches READY unreviewed without saying so.
async function payReview(t, S, acc, r, owed, merged) {
  const before = acc.reviewedSha;
  const rv = await reviewLoop(t, S, acc, r, owed.lenses, owed.from, merged);
  if (owed.from && sameSha(acc.reviewedSha, before)) acc.unresolved = uniq([...acc.unresolved, `post-review commits ${owed.from}..${r.headSha} unreviewed`]);
  return rv;
}

// Review rounds with fix rounds for blocking findings, on the diff since `from` (a lane's last
// reviewed head) or on the lane's whole diff. A lane at the cap or out of budget goes on with what is
// left as `unresolved`. Findings are stored after every round, so a lane that blocks later keeps them.
// Advice is kept from every round, since a re-review repeats only the findings that still fail; a lens
// that could not re-review keeps its earlier blocking findings, marked unverified. Returns { r } (the
// head to verify) or { blocked: { why, headSha } }.
async function reviewLoop(t, S, acc, r, lenses, from, merged) {
  const base = acc.unresolved.slice();
  const kept = {};
  const keep = (rv) => {
    for (const lens of lenses) kept[lens] = uniq([...(kept[lens] || []), ...rv.advice[lens]]);
    acc.unresolved = uniq([...base, ...rv.blocking.map((f) => `blocking (${f.lens}): ${fmtFinding(f)}`), ...lenses.flatMap((lens) => kept[lens]), ...Object.values(rv.missed)]);
    if (rv.reported.length) acc.reviewedSha = r.headSha;
  };
  if (!from) acc.fullReview = true;
  const span = { from, merged, parents: acc.parents };
  let rv = await reviewRound(t, S, r, lenses, [], acc.round, span);
  keep(rv);
  while (!rv.stop && rv.blocking.length) {
    if (acc.round >= S.fixRounds) {
      cap(t.id, 'fixRounds', `${rv.blocking.length} blocking finding(s) left after ${acc.round} fix round(s); READY with unresolved notes`);
      break;
    }
    if (!afford(RUN.reserve.fix)) {
      cap(t.id, 'budget', `dropped a fix round for ${rv.blocking.length} blocking finding(s) (${tokensLeft()} tokens left); READY with unresolved notes`);
      break;
    }
    acc.round++;
    const f = await leadPass('FIX', t, S, acc, { findings: rv.blocking, parents: acc.parents, round: acc.round });
    if (!f.ok) return { blocked: { why: f.why, headSha: f.headSha || r.headSha } };
    r = f.r;
    rv = await reviewRound(t, S, r, lenses, rv.blocking, acc.round, span);
    keep(rv);
  }
  if (rv.stop) return { blocked: { why: rv.stop, headSha: r.headSha } };
  return { r };
}

// One review round. Each lens reports its own advice; a lens dropped for budget, or whose reviewer
// returned nothing, says so (in `missed`, true of this round only) and carries its earlier blocking
// findings forward as unverified.
async function reviewRound(t, S, r, lenses, previous, round, span) {
  const ran = lenses.filter((lens) => {
    if (afford(RUN.reserve.review)) return true;
    cap(t.id, 'budget', `dropped the ${lens} reviewer (${tokensLeft()} tokens left)`);
    return false;
  });
  const out = await parallel(ran.map((lens) => () => spawn('reviewer', reviewPrompt(t, r, lens, previous, span), { task: t.id, phase: 'Review', label: `review ${t.id} ${lens}${round ? ` #${round + 1}` : ''}${span.from ? ' (post-review)' : ''}`, schema: REVIEW, effort: S.review })));
  const res = { stop: '', blocking: [], advice: {}, missed: {}, reported: [] };
  for (const lens of lenses) res.advice[lens] = [];
  const missed = (lens, why) => {
    res.missed[lens] = `the ${lens} reviewer ${why}${round ? ` after fix round ${round}` : ''}, so that lens is unreviewed at ${r.headSha}`;
    for (const f of previous.filter((x) => x.lens === lens)) res.advice[lens].push(`unverified after fix round ${round}: (${lens}) ${fmtFinding(f)}`);
  };
  for (const lens of lenses) if (!ran.includes(lens)) missed(lens, 'was dropped for budget');
  let downgraded = 0;
  out.forEach((o, i) => {
    const lens = ran[i];
    if (!o) return missed(lens, 'returned nothing');
    res.reported.push(lens);
    const hb = blockingOf(o);
    if (hb.length) res.stop = `blocking hand-back from the ${lens} reviewer: ${clip(hb[0].reason || hb[0].action, 300)}`;
    for (const f of o.findings || []) {
      if (!f) continue;
      // A blocking finding needs file:line, the rule it breaks and evidence; without them it is advice.
      const solid = f.blocking === true && isStr(f.file) && Number(f.line) >= 1 && isStr(f.rule) && isStr(f.evidence);
      if (f.blocking === true && !solid) downgraded++;
      if (solid) res.blocking.push({ ...f, lens });
      else res.advice[lens].push(`advisory (${lens}): ${fmtFinding(f)}`);
    }
  });
  if (downgraded) log(`${t.id}: ${downgraded} finding(s) marked blocking without file:line, rule and evidence were kept as advisory`);
  return res;
}
function fmtFinding(f) {
  return `${f.file || '?'}:${f.line || '?'} [${f.rule || 'no rule'}] ${clip(f.problem, 300)}${f.evidence ? ` (evidence: ${clip(f.evidence, 300)})` : ''}`;
}

// Verify at `sha`; a fixable failure gets a fix round while rounds and budget last. Only failed checks
// (or a blocking hand-back) block a lane. A head that passes and still owes a review gets it before
// READY; its fix rounds are verified again.
async function verifyLoop(t, S, acc, sha, firstVerdict) {
  const target = targetOf(t);
  let verdict = firstVerdict;
  for (;;) {
    if (!verdict) verdict = judgeVerify(target, sha, await verifyOnce(target, sha, `verify ${t.id}${acc.round ? ` #${acc.round + 1}` : ''}`));
    acc.checksRun = verdict.checksRun;
    if (verdict.pass) {
      const owed = owedReview(t, S, acc, sha);
      if (!owed) return entry(t, acc, 'READY', sha, true, '');
      const rv = await payReview(t, S, acc, summaryOf(acc, sha), owed);
      if (rv.blocked) return blockedEntry(t, acc, rv.blocked.why, rv.blocked.headSha);
      if (sameSha(rv.r.headSha, sha)) return entry(t, acc, 'READY', sha, true, '');
      sha = rv.r.headSha;
      verdict = null;
      continue;
    }
    if (verdict.fatal) return blockedEntry(t, acc, verdict.why, sha);
    if (acc.round >= S.fixRounds) {
      cap(t.id, 'fixRounds', `${verdict.why} after ${acc.round} fix round(s)`);
      return blockedEntry(t, acc, verdict.why, sha);
    }
    if (!afford(RUN.reserve.fix)) {
      cap(t.id, 'budget', `dropped a fix round for failed checks (${tokensLeft()} tokens left)`);
      return blockedEntry(t, acc, verdict.why, sha);
    }
    acc.round++;
    const f = await leadPass('FIX', t, S, acc, { failures: verdict.failures, failedAt: sha, parents: acc.parents, round: acc.round });
    if (!f.ok) return blockedEntry(t, acc, f.why, f.headSha || sha);
    sha = f.r.headSha;
    verdict = null;
  }
}

function targetOf(t) {
  return { task: t.id, worktree: t.worktree, diffBase: t.diffBase, checks: t.checks, branch: t.branch };
}
function verifyOnce(target, sha, label) {
  return oneSuite(() => spawn('verifier', verifyPrompt(target, sha), { task: target.task, phase: 'Verify', label, schema: VERIFY, effort: RUN.verifier }));
}
// A light check that runs no suite, so it does not wait for the suite slot.
function tipCheck(target, sha, label) {
  return spawn('verifier', tipPrompt(target, sha), { task: target.task, phase: 'Verify', label, schema: VERIFY, effort: RUN.verifier });
}

// A command as the verifier ran it, for comparing with a plan check: trimmed, spaces collapsed, and
// without the two wrappers its prompt asks for: `cd "<this worktree>" && ` (that exact worktree,
// quoted or not, and nothing else) and the `worktree.js suite --` that runs heavy suites one at a time,
// however many times it was applied.
function asRun(cmd, worktree) {
  let c = String(cmd).trim();
  if (worktree) {
    const path = String(worktree).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    c = c.replace(new RegExp(`^cd\\s+(?:"${path}"|${path})\\s*&&\\s*`), '');
  }
  const suite = /^node\s+"?[^\s"]*worktree\.js"?\s+suite\s+--\s+/;
  while (suite.test(c)) c = c.replace(suite, '');
  return c.replace(/\s+/g, ' ');
}

// The script decides pass or fail from what ran, never from a verdict the verifier states. Fatal means
// a fix round cannot help: nothing to run, the wrong head, a skipped plan check, or a blocking hand-back.
function judgeVerify(target, sha, v) {
  if (!v) return { pass: false, fatal: true, why: 'the verifier returned nothing', checksRun: [] };
  const cmds = Array.isArray(v.commands) ? v.commands.filter((c) => c && isStr(c.command)) : [];
  const checksRun = uniq(cmds.map((c) => c.command));
  const hb = blockingOf(v);
  if (hb.length) return { pass: false, fatal: true, why: `blocking hand-back from the verifier: ${clip(hb[0].reason || hb[0].action, 300)}`, checksRun };
  if (!sameSha(v.headSha, sha)) return { pass: false, fatal: true, why: `the verifier found HEAD at ${short(v.headSha)}, not ${short(sha)}`, checksRun };
  if (!v.clean) return { pass: false, fatal: false, why: 'the worktree has uncommitted changes', failures: ['uncommitted changes: commit them, or remove what does not belong'], checksRun };
  if (!cmds.length) {
    // A verifier that stopped at step 1 (a diff base that does not exist, say) says why in failures.
    const said = (Array.isArray(v.failures) ? v.failures : []).filter((f) => f && isStr(f.summary)).map((f) => clip(f.summary, 300));
    return { pass: false, fatal: true, why: said.length ? `the verifier ran nothing: ${said.join('; ')}` : 'empty check set: neither the plan nor the touched packages gave the verifier a command to run', checksRun };
  }
  // A plan check counts only when the verifier ran it as the plan wrote it, as a plan command (the
  // suite wrapper and spacing aside): a substring match let `npm run test` pass for
  // `npm run test:integration`. A run that skipped, or ran no tests, is no run: its exit 0 proves
  // nothing ("registration: skipped (...)" anywhere in the summary). A count before it ("2 skipped",
  // "0 skipped") or "no tests failed" in a real run's summary is not a skip. Nor did a plan check run
  // whose suite gave up waiting for the suite lock (exit 75, "lock busy"): no fix round can help that.
  const skipped = (c) => /(?<!\d\s*)\bskipped\b|\bno tests?\b(?! failed)|\block busy\b/i.test(String(c.summary || ''));
  const ranFromPlan = new Set(cmds.filter((c) => c.source === 'plan' && !skipped(c)).map((c) => asRun(c.command, target.worktree)));
  const missing = target.checks.filter((c) => !ranFromPlan.has(asRun(c, target.worktree)));
  if (missing.length) return { pass: false, fatal: true, why: `the verifier skipped the plan's check(s): ${missing.join('; ')}`, checksRun };
  const failed = cmds.filter((c) => c.exit !== 0);
  if (failed.length) {
    const detail = (Array.isArray(v.failures) ? v.failures : []).map((f) => `${f.command}: ${clip(f.summary, 400)}`);
    return { pass: false, fatal: false, why: `checks failed: ${failed.map((c) => c.command).join('; ')}`, failures: detail.length ? detail : failed.map((c) => `${c.command}: exit ${c.exit}: ${clip(c.summary, 400)}`), checksRun };
  }
  return { pass: true, fatal: false, why: '', checksRun };
}

// ---- Integration (working style) -----------------------------------------------------------------
// Partial landing: only the READY lanes are merged, in dependency order, by their verified shas, onto
// a branch that starts level with the combined branch. A conflict goes back to the owning lead at most
// RUN.conflictRetries times in the whole run; past that, that task (and whatever builds on it) is left
// out and BLOCKED. Then one combined verify, one review of what lands, and at most RUN.repairRounds
// repair rounds between them. A saved verification of the same lanes at the same heads, with the same
// checks, is reused.
async function integrate(tasks) {
  const effort = RUN.integrate[LARGEST];
  let members = ORDER.filter((id) => tasks[id].state === 'READY');
  const out = ORDER.filter((id) => !members.includes(id));
  if (out.length) log(`integrate: ${out.join(', ')} BLOCKED, so the READY lanes integrate without them`);
  if (!members.length) {
    log('integrate: no READY lane, nothing to integrate');
    return null;
  }
  const result = (headSha, verified, why, checksRun, unresolved) => ({
    branch: INT.branch, into: INT.into, headSha: headSha || null, verified, merged: members, checksRun: checksRun || [], unresolved: unresolved || [],
    verification: verified && headSha ? { sha: headSha, members: Object.fromEntries(members.map((id) => [id, tasks[id].headSha])), checks: target().checks, unresolved: unresolved || [] } : null, why,
  });
  const target = () => ({ task: 'integration', integration: true, worktree: INT.worktree, diffBase: INT.into, checks: uniq(members.flatMap((id) => byId[id].checks)), branch: INT.branch });

  // An unchanged integration is not verified again: same lanes at the same heads, the same checks, and
  // its tip holds.
  const saved = isObj(INT.verified) ? INT.verified : INT.verification;
  const sameLanes = isObj(saved) && sameSet(Object.keys(saved.members), members) && members.every((id) => sameSha(saved.members[id], tasks[id].headSha));
  if (sameLanes && !(Array.isArray(saved.checks) && sameSet(saved.checks, target().checks))) {
    log('integrate: the saved verification ran other checks than these lanes name now (or saved none), so the lanes integrate again');
  } else if (sameLanes) {
    const v = await tipCheck(target(), saved.sha, 'tip integration');
    if (v && !blockingOf(v).length && sameSha(v.headSha, saved.sha) && v.clean === true) {
      log(`integrate: the saved verification at ${short(saved.sha)} covers these lanes at these heads, so no merge and no checks`);
      return result(saved.sha, true, '', [], uniq(saved.unresolved || []));
    }
    log('integrate: the tip check did not confirm the saved verification, so the lanes integrate again (on a fresh integration worktree)');
  }

  let conflicts = 0;
  let attempt = 0;
  let ig = null;
  for (;;) {
    attempt++;
    ig = await spawn('lead', integratePrompt(members, tasks, attempt), { task: 'integration', phase: 'Integrate', label: `integrate #${attempt}`, schema: INTEGRATE, effort });
    const hb = blockingOf(ig);
    const stop = !ig ? 'the integrator returned nothing' : hb.length ? `blocking hand-back: ${clip(hb[0].reason || hb[0].action, 300)}` : ig.status === 'BLOCKED' ? `the integrator reported BLOCKED: ${clip(ig.notes, 300)}` : '';
    if (stop) {
      log(`integrate: ${stop}`);
      return result(null, false, stop);
    }
    if (ig.status === 'INTEGRATED') {
      const merged = Array.isArray(ig.merged) ? ig.merged : [];
      const wrong = members.filter((id) => !merged.some((m) => m && m.task === id && sameSha(m.sha, tasks[id].headSha)));
      if (wrong.length) return result(ig.headSha, false, `the integrator did not merge the verified head of ${wrong.join(', ')}`);
      break;
    }
    const owner = ig.conflictTask;
    if (!members.includes(owner)) return result(null, false, `the integrator reported a conflict in "${owner}", which is not being integrated`);
    const files = Array.isArray(ig.conflictFiles) ? ig.conflictFiles : [];
    let dropWhy = '';
    if (conflicts >= RUN.conflictRetries) {
      dropWhy = `its merge into ${INT.branch} still conflicts after ${conflicts} CONFLICT pass(es) (${files.join(', ') || 'files not named'})`;
      cap(owner, 'conflictRetries', `${dropWhy}; left out of the integration`);
    } else {
      conflicts++;
      const t = byId[owner];
      const acc = accOf(t);
      const shape = shapeOf(t);
      const f = await leadPass('CONFLICT', t, shape, acc, { conflictFiles: files, parents: acc.parents, round: conflicts });
      if (f.ok) {
        // A resolution is a commit made after the lane's review: it is reviewed (when the lane was), then
        // covered by the combined verify, never marked verified on its own.
        let head = f.r.headSha;
        const owed = owedReview(t, shape, acc, head);
        const rv = owed ? await payReview(t, shape, acc, f.r, owed, INT.branch) : { r: f.r };
        if (rv.blocked) dropWhy = rv.blocked.why;
        else {
          head = rv.r.headSha;
          tasks[owner] = entry(t, acc, 'READY', head, false, '');
          log(`${owner}: conflict resolved at ${short(head)}; the combined verify covers its new head`);
          continue;
        }
      } else dropWhy = f.why;
    }
    const gone = [owner, ...members.filter((id) => ancestorsOf(id).has(owner))];
    for (const id of gone) tasks[id] = blockedEntry(byId[id], accOf(byId[id]), id === owner ? dropWhy : `it builds on ${owner}, which could not be integrated`, tasks[id].headSha);
    members = members.filter((id) => !gone.includes(id));
    if (!members.length) return result(null, false, 'nothing left to integrate');
  }

  // A lane waiting on a blocking hand-back means a relaunch replaces this partial set within the hour:
  // verifying it now is thrown away.
  const waiting = ORDER.filter((id) => tasks[id].state === 'BLOCKED' && handBacks.some((h) => h && h.blocking && h.task === id));
  if (waiting.length && !A.integratePartial) {
    const why = `the combined verify was skipped: ${waiting.join(', ')} ended BLOCKED on a blocking hand-back, so this partial set is about to be replaced; resolve the hand-back and relaunch, or pass integratePartial: true to verify it anyway`;
    log(`integrate: ${why}`);
    return result(ig.headSha, false, why);
  }

  const tg = target();
  let sha = ig.headSha;
  let verdict = judgeVerify(tg, sha, await verifyOnce(tg, sha, 'verify integration'));
  let repairs = 0;
  while (!verdict.pass && !verdict.fatal && repairs < RUN.repairRounds) {
    if (!afford(RUN.reserve.fix)) {
      cap('integration', 'budget', `dropped the repair round (${tokensLeft()} tokens left)`);
      break;
    }
    repairs++;
    log(`integrate: the combined verify failed (${verdict.why}); repair round ${repairs} of ${RUN.repairRounds}`);
    const rp = await repairOnce(members, tasks, sha, `The combined verify failed: ${verdict.why}`, verdict.failures || [], repairs, effort);
    if (!rp.ok) {
      verdict = { pass: false, fatal: true, why: rp.why, checksRun: verdict.checksRun };
      break;
    }
    sha = rp.sha;
    verdict = judgeVerify(tg, sha, await verifyOnce(tg, sha, `verify integration #${repairs + 1}`));
  }
  if (!verdict.pass && !verdict.fatal && repairs >= RUN.repairRounds) cap('integration', 'repairRounds', `the combined verify still fails after ${repairs} repair round(s): ${verdict.why}`);
  if (!verdict.pass) {
    log(`integrate: not verified: ${verdict.why}`);
    return result(sha, false, verdict.why, verdict.checksRun);
  }

  // One review of what lands: correctness, plus risk when any lane is flagged. A blocking finding gets
  // the repair round if it is still unspent, then the verify again and one re-review of the repair.
  const it = integrationTask(members);
  const lenses = ['correctness', ...(it.risk.length ? ['risk'] : [])];
  const S = { review: SHAPE[LARGEST].review };
  const summary = (head) => ({ headSha: head, filesChanged: uniq(members.flatMap((id) => tasks[id].filesChanged || [])), dbChangesNeeded: uniq(members.flatMap((id) => tasks[id].dbChangesNeeded || [])), openspec: {}, notes: '' });
  const notesOf = (x) => [...(x.stop ? [x.stop] : []), ...x.blocking.map((f) => `blocking (${f.lens}): ${fmtFinding(f)}`), ...lenses.flatMap((lens) => x.advice[lens]), ...Object.values(x.missed)];
  let rv = await reviewRound(it, S, summary(sha), lenses, [], 0, { from: null });
  let unresolved = notesOf(rv);
  if (!rv.stop && rv.blocking.length) {
    if (repairs >= RUN.repairRounds) cap('integration', 'repairRounds', `${rv.blocking.length} blocking finding(s) on the integrated diff, and the repair round is spent`);
    else if (!afford(RUN.reserve.fix)) cap('integration', 'budget', `dropped the repair round for ${rv.blocking.length} blocking finding(s) on the integrated diff (${tokensLeft()} tokens left)`);
    else {
      repairs++;
      log(`integrate: the review of the integrated diff found ${rv.blocking.length} blocking finding(s); repair round ${repairs} of ${RUN.repairRounds}`);
      const rp = await repairOnce(members, tasks, sha, 'The review of the integrated diff found blocking issues:', rv.blocking.map((f) => `(${f.lens}) ${fmtFinding(f)}`), repairs, effort);
      if (!rp.ok) return result(sha, false, rp.why, verdict.checksRun, unresolved);
      const before = sha;
      sha = rp.sha;
      verdict = judgeVerify(tg, sha, await verifyOnce(tg, sha, `verify integration #${repairs + 1}`));
      if (!verdict.pass) {
        log(`integrate: not verified after the review repair: ${verdict.why}`);
        return result(sha, false, verdict.why, verdict.checksRun, unresolved);
      }
      // The re-review sees only the repair: the first round's advice, and any lens it missed, stand.
      const earlier = [...lenses.flatMap((lens) => rv.advice[lens]), ...Object.values(rv.missed)];
      rv = await reviewRound(it, S, summary(sha), lenses, rv.blocking, repairs, { from: before });
      unresolved = uniq([...earlier, ...notesOf(rv)]);
    }
  }
  // A reviewer's blocking hand-back stops what lands, as it blocks a lane.
  if (rv.stop) {
    log(`integrate: not verified: ${rv.stop}`);
    return result(sha, false, rv.stop, verdict.checksRun, uniq(unresolved));
  }
  return result(sha, true, '', verdict.checksRun, uniq(unresolved));
}

// The integration as a review target: the combined diff, judged against every merged task's plan.
function integrationTask(members) {
  return {
    id: 'integration', integration: true, worktree: INT.worktree, diffBase: INT.into, branch: INT.branch,
    risk: uniq(members.flatMap((id) => byId[id].risk)), brief: members.map((id) => `- ${id}: ${byId[id].brief}`).join('\n'),
  };
}
async function repairOnce(members, tasks, sha, what, lines, n, effort) {
  const rp = await spawn('lead', repairPrompt(members, tasks, sha, what, lines), { task: 'integration', phase: 'Repair', label: `repair #${n}`, schema: INTEGRATE, effort });
  const hb = blockingOf(rp);
  if (!rp || hb.length || rp.status !== 'INTEGRATED' || !isSha(rp.headSha)) {
    return { ok: false, why: !rp ? 'the repair returned nothing' : hb.length ? `blocking hand-back: ${clip(hb[0].reason || hb[0].action, 300)}` : `the repair reported ${rp.status}: ${clip(rp.notes, 300)}` };
  }
  return { ok: true, sha: rp.headSha };
}

// ---- Prompts -------------------------------------------------------------------------------------
// Each agent's rules live in its own file (lead.md, reviewer.md, the repo's verifier.md); a prompt
// carries only this pass's facts, and later stages get summaries, never earlier outputs in full.
function leadPrompt(pass, t, c) {
  const L = [
    `${pass} pass for task ${t.id} of run ${A.run}, as your lead instructions describe it.`,
    `Worktree: ${t.worktree} (work only here: every command as cd "${t.worktree}" && <command>)`,
    `Branch: ${t.branch}`,
    `Diff base: ${t.diffBase}`,
    `Repository: ${t.repo}`,
    `Lock reason to confirm first: agent-run ${A.run} task ${t.id}`,
    `Then confirm the diff base exists and is behind HEAD: git cat-file -e ${t.diffBase}^{commit} and git merge-base --is-ancestor ${t.diffBase} HEAD. If either fails, change nothing and return BLOCKED with the reason in notes.`,
    `Class ${t.class}; risk: ${t.risk.length ? t.risk.join(', ') : 'none'}. Approved plan file: ${A.planFile}`,
  ];
  if (c.parents && c.parents.length) {
    L.push('', c.mergeParents
      ? "Merge each parent's verified head first, in this order, with git merge --no-edit <sha> (never rebase):"
      : 'This task builds on these parents, already merged into your branch: their changes are not yours to revert or rework, whatever a finding says.');
    for (const p of c.parents) L.push(`- ${p.id} at ${p.headSha} (branch ${p.branch}): ${clip(p.prFragment, 300)}`);
  }
  if (c.externals && c.externals.length) {
    L.push('', 'Cross-repo parents from an earlier wave. They live in another repository: build against their contract, never merge them.');
    for (const x of c.externals) L.push(`- ${x.id} at ${x.headSha}: ${clip(x.prFragment, 400)}`);
  }
  if (c.prior) {
    L.push('', c.moved
      ? `An earlier run reported READY at ${c.prior.headSha}, but the tip is now ${c.moved}. Continue from the commits that are there; never start over.`
      : `The last READY head was ${c.prior.headSha}. Continue from what the worktree holds; never start over.`);
  }
  if (c.note) L.push('', "The main agent's note (do this):", c.note);
  if (c.findings && c.findings.length) {
    L.push('', `Fix round ${c.round}. Fix these blocking review findings:`);
    for (const f of c.findings) L.push(`- (${f.lens}) ${fmtFinding(f)}`);
  }
  if (c.failures && c.failures.length) {
    L.push('', `Fix round ${c.round}. These checks failed at ${c.failedAt}:`);
    for (const f of c.failures) L.push(`- ${f}`);
  }
  if (c.conflictFiles) {
    L.push('', `The integration branch ${INT.branch} conflicts with your branch in: ${c.conflictFiles.join(', ') || 'files not named'}. Merge it into your branch (git merge --no-edit ${INT.branch}), resolve keeping both sides' intent, commit with git commit --no-edit, run type-check, lint and the nearest tests, and return READY with the new head. Never rebase or force; never touch the integration worktree.`);
  }
  L.push('', 'Your part of the approved plan (your authority on what to build; on scope it wins over anything else in this prompt):', t.brief);
  L.push('', "The brief decides what you build, not which checks you run: run type-check, lint and the tests nearest your change, never the plan's heavy suites; the verifier runs the plan's checks after you.");
  L.push('', `The plan's checks, which the verifier runs after you: ${t.checks.length ? t.checks.join('; ') : 'none named'}. You run type-check and lint for every package you touch, plus the nearest tests.`);
  L.push('', 'Return the READY fields.');
  return L.join('\n');
}

// The diff a reviewer reads: the commits since the last review (span.from), or the task's whole diff,
// which for a child with one in-run parent starts at that parent's head (its changes are not this
// task's). For the integration, the combined diff against the run's combined branch.
function reviewPrompt(t, r, lens, previous, span) {
  const focus = lens === 'risk' ? [LENS.risk, ...t.risk.map((f) => `- ${RISK[f]}`)].join('\n') : LENS[lens];
  const os = r.openspec || {};
  const parents = span.parents || [];
  const base = span.from ? `${span.from}..` : parents.length === 1 ? `${parents[0].headSha}...` : `${t.diffBase}...`;
  const L = [
    t.integration
      ? `REVIEW the integration of run ${A.run} (every READY task merged onto ${t.branch}, landing on ${t.diffBase}) through the ${lens} lens, as your reviewer instructions describe. Read-only.`
      : `REVIEW task ${t.id} of run ${A.run} through the ${lens} lens, as your reviewer instructions describe. Read-only.`,
    `Worktree: ${t.worktree}. Read the diff with: cd "${t.worktree}" && git diff ${base}${r.headSha}`,
    `Head under review: ${r.headSha}`,
    `Lens: ${focus}`,
  ];
  if (span.from) L.push(`This review covers only the commits made since the last review, at ${span.from} (fix rounds, conflict resolutions or later commits); everything before it was reviewed already.`);
  if (span.merged) L.push(`The range includes a merge of the integration branch ${span.merged}: judge this task's own changes and the conflict resolution only; what came from the other tasks is out of scope.`);
  if (!span.from && parents.length === 1) L.push(`The diff starts at the head of its parent task ${parents[0].id}, merged first: the parent's own changes are out of scope.`);
  else for (const p of parents) L.push(`Changes already in ${p.id} at ${p.headSha} are out of scope: this task builds on them.`);
  L.push('', t.integration ? 'The approved plans of the tasks merged here (judge the combined diff against them):' : 'The approved plan for this task (judge the diff against it):', t.brief, '');
  L.push(`The lead's summary: files ${clip((r.filesChanged || []).join(', '), 800) || 'not listed'}; OpenSpec ${os.changeId || 'none'}${os.archived ? ' (archived)' : ''}${os.exemptReason ? ` (exempt: ${clip(os.exemptReason, 200)})` : ''}; database changes left for the main agent: ${(r.dbChangesNeeded || []).join('; ') || 'none'}; notes: ${clip(r.notes, 600) || 'none'}`);
  const mine = previous.filter((x) => x.lens === lens);
  if (mine.length) {
    L.push('', 'Your earlier blocking findings. Check each against this head. Do not file a finding for a fix that holds; repeat as a finding only the ones that do not:');
    for (const f of mine) L.push(`- ${fmtFinding(f)}`);
  }
  L.push('', 'Return the REVIEW fields.');
  return L.join('\n');
}

function verifyPrompt(target, sha) {
  const what = target.integration ? `the integration branch ${target.branch}` : `task ${target.task}`;
  return [
    `VERIFY ${what} of run ${A.run}. Report only: never edit tracked files, commit, check out, merge or reset.`,
    `Worktree: ${target.worktree} (every command as cd "${target.worktree}" && <command>)`,
    `Expected HEAD: ${sha}`,
    `Diff base: ${target.diffBase}`,
    '',
    `1. Confirm git rev-parse HEAD is the expected HEAD, git status --porcelain prints nothing, and the diff base exists and is behind HEAD (git cat-file -e ${target.diffBase}^{commit} and git merge-base --is-ancestor ${target.diffBase} HEAD). If any of these fails, run nothing more: report headSha as the real HEAD, clean as found, no commands, and the step that failed, with its output, in failures.`,
    "2. Your commands come from exactly two sources, never from a lead's report:",
    '   a. every check the approved plan names, verbatim (source "plan"):',
    ...(target.checks.length ? target.checks.map((c) => `plan check: ${c}`) : ['   (the plan names none)']),
    `   b. the section 4 commands of .claude/workflow.md for every package that git diff --name-only ${target.diffBase}...${sha} touches (source "section4"), worked out by you. If AGENTS.md or .claude/workflow.md is absent, the plan's checks are the whole list; that is not a hand-back.`,
    '   A section 4 command identical to a plan check runs once and is reported once, with source "plan".',
    '3. One Bash call per check, in the foreground, each with the Bash tool timeout set to 600000 ms. A check that hits that cap is reported as exit -1 with the summary "timed out" and its output; never rerun it and never move it to the background. If one is backgrounded anyway, wait on its output file with one bounded until-grep loop in one Bash call (timeout 590000) and start nothing meanwhile; never wait with a bare sleep. Run each heavy suite (jest, vitest, pytest, turbo, tsc -b, eslint or a lint script) through node .claude/scripts/worktree.js suite -- <command>, one at a time, but never wrap a check that already runs through worktree.js suite. If suite exits 75 ("lock busy": it gave up waiting for the suite lock after 480 s), the check did not run: rerun it once, and if it exits 75 again, report it as not run, exit -1 with the summary "skipped (lock busy)", never as passed. Never start a command that a and b do not give, and never stop or kill a running check or any other process, whatever its command line seems to show: report what you saw instead.',
    '4. Report each command exactly as you ran it, with its source, its exit code and a one-line summary, and each failure with the failing test or error and its path:line. Never report an exit code for a command you did not run. A check that skips or runs no tests is exit -1 with the summary "skipped". If a and b leave nothing to run, report no commands; never invent one.',
    "5. handBacks are only for a guard's HAND BACK deny; an advisory or a doubt goes in the summary of the command it concerns.",
  ].join('\n');
}

function tipPrompt(target, sha) {
  const what = target.integration ? `the integration branch ${target.branch}` : `task ${target.task}`;
  return [
    `TIP CHECK of ${what} of run ${A.run}: an earlier launch verified this head, and the run reuses that verification if the tip still holds. Report only: never edit, commit, check out, merge or reset.`,
    `Worktree: ${target.worktree} (every command as cd "${target.worktree}" && <command>)`,
    `Expected HEAD: ${sha}`,
    '',
    'Run exactly two commands, git rev-parse HEAD and git status --porcelain, and nothing else: no check, no suite. Report headSha as the real HEAD, clean as whether status printed nothing, and no commands.',
  ].join('\n');
}

function integratePrompt(members, tasks, attempt) {
  const hot = A.hotFiles || [];
  return [
    `INTEGRATE pass for run ${A.run}, as your lead instructions describe it. You are the integrator.`,
    `Worktree: ${INT.worktree} (work only here: every command as cd "${INT.worktree}" && <command>)`,
    `Branch: ${INT.branch}. It lands on ${INT.into} later, through the main agent; never touch ${INT.into}.`,
    `Lock reason to confirm first: it starts with agent-run ${A.run} (the run's integration worktree).`,
    '',
    attempt === 1
      ? `0. Before any merge, git rev-list --count ${INT.into}..HEAD must print 0: the branch must hold nothing ${INT.into} lacks. If it prints anything else, merge nothing and return BLOCKED with notes "integration branch not fresh: use a new int worktree".`
      : `0. This is attempt ${attempt}: the branch already holds the earlier attempt's merges; keep them.`,
    `1. git merge --no-edit ${INT.into}, so the branch is level with ${INT.into} before the tasks land on it.`,
    '2. Merge each of these by its verified sha, in this order, with git merge --no-ff --no-edit <sha>, skipping any that is already an ancestor of HEAD:',
    ...members.map((id) => `merge: ${id} ${tasks[id].headSha} (branch ${byId[id].branch}): ${clip(tasks[id].prFragment, 200)}`),
    '',
    `Hot files (a conflict confined to them where both sides only add lines is yours to resolve, keeping both): ${hot.length ? hot.join(', ') : 'none'}.`,
    'Any other conflict: git merge --abort, and return CONFLICT with conflictTask (the task whose merge conflicted) and conflictFiles.',
    'Make sure the dependencies the verifier needs are installed (from the lock file, only if missing). Never push.',
    'Return the INTEGRATE fields; merged lists every task above with the sha you merged.',
  ].join('\n');
}

function repairPrompt(members, tasks, sha, what, lines) {
  return [
    `REPAIR pass for run ${A.run} (the run's one repair round), as your lead instructions describe the INTEGRATE pass.`,
    `Worktree: ${INT.worktree} (work only here: every command as cd "${INT.worktree}" && <command>)`,
    `Branch: ${INT.branch}, at ${sha}. Never touch ${INT.into}.`,
    '',
    what,
    ...lines.map((f) => `- ${f}`),
    '',
    'The tasks merged here:',
    ...members.map((id) => `- ${id}: ${clip(tasks[id].prFragment, 200)}`),
    '',
    'Make the smallest fix on the integration branch, run type-check and lint for what you touched, commit, and return the INTEGRATE fields: INTEGRATED with the new head, or BLOCKED with the reason in notes. Never push.',
  ].join('\n');
}
