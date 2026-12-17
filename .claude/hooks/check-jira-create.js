#!/usr/bin/env node
// PreToolUse guard for the Atlassian MCP server's Jira writes (createJiraIssue judged in full, a
// subagent's create, edit, transition or comment handed back) and the connector's executeDestructive
// and executeWrite.
// A `jira.js create` is judged by the same rules (judgeJiraJsCreate, which the git-policy guard calls).
// Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.
//
// Every Jira issue an agent creates is placed and assigned, and its title is about the work:
//   - a task, story or bug goes under one of the project's epics: its parent is one of `jira.epics`
//     in .agent-tooling/repo.json. A subtask (Subtask, Sub-task, Subtarea) sits under its task, which
//     carries the epic. An epic asks: agents rarely create one. A type the guard does not know (it
//     reads no project metadata, so a localized subtask may be one) asks, never denies. A parent
//     given by its numeric id asks, since the guard knows the epics by key. With Jira configured but
//     no epics listed, or a repo.json it cannot read, it asks; so does any create but a subtask
//     or epic where repo.json sets up no Jira project but creates run unasked (the Atlassian server is listed,
//     there is no repo.json, or it is a Claude Code cloud session);
//   - a task or story joins the active sprint: the call sets `jira.sprintField` (the skill looks
//     the sprint up; the guard cannot tell an active sprint from a closed one without the network).
//     With no sprintField in repo.json, it asks;
//   - no issue is created unassigned (assignee_account_id, or an assignee in additional_fields);
//   - a title never names the person it is assigned to, since Jira shows the assignee. It denies the
//     assignee's name as the hook can know it without a network call: the developer's (git
//     user.name) when the assignee is the developer (an assignee value among git user.name,
//     user.email and agent.identity, where the developer can add their Jira accountId), and a name
//     the call gives the assignee. The full name denies anywhere; the first word alone, in title case,
//     denies only as a separate mention, in brackets or at the end after a separator ("UI mock
//     (Name)", "UI mock - Name", "UI mock for Name"), and elsewhere asks, since a first name is often
//     an ordinary word too ("Will", "Grant"). The developer's name with an assignee it cannot place,
//     or a title-case name in brackets at the end that is not known to be the assignee's, asks: such
//     a word is often the work's subject.
// A confirmed problem denies, with the reason and the allowed epics; anything it cannot read asks.
//
// The Atlassian connector also offers executeDestructive, which runs any of its delete operations by
// name (deleting a Jira issue among them) past jira.js and its checks: it asks, and a Claude Code cloud
// session is denied (destructive Atlassian operations stay on the laptop, as Jira deletes do).
//
// Jira's writes (a create, an edit, a transition, a comment) run without a permission prompt, so a
// subagent's is denied with a hand-back: Jira is the main agent's job (the jira skill), and before the
// writes were pre-approved, Claude Code refused a subagent the prompt it could not show.
//
// Atlassian MCP v2 also runs any write operation by name through executeWrite (`name`, with the
// operation's own arguments in `inputs`), across Jira, Confluence, Compass, Bitbucket and the rest.
// The name is all the call says about its product, so an operation counts as a Jira write unless its
// name names another product and neither Jira nor an issue (isJiraOp). A subagent's Jira write through
// it is handed back like the tools above, and the main agent's createJiraIssue through it is judged as
// a create. executeWrite itself stays asked (it is never pre-approved: it writes Confluence too).
//
// Registration: Claude Code and Grok match `.*__(createJiraIssue|editJiraIssue|transitionJiraIssue|
// addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite)$` (both runtimes'
// MCP naming, any server name the Atlassian server or connector is given: `atlassian`,
// `claude_ai_Atlassian_MCP`, the cloud's `Atlassian_MCP`, the desktop app's uuid). Cursor's
// beforeMCPExecution fires for EVERY MCP call, so the guard routes by tool name itself and allows the
// rest.

'use strict';

// If the shared core is missing, a hook that throws fails OPEN, so this asks (denies under Cursor)
// on a Jira write (they run without a prompt otherwise), executeDestructive or executeWrite, and
// allows the rest.
function fallback(reason) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    const cursor = /"hook_event_name"\s*:\s*"beforeMCPExecution"/.test(raw);
    const msg = `The Jira create guard cannot run (${reason}), so it cannot check this call. Confirm it by hand, and restore the guard with Marshal's sync.`;
    if (/createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite/.test(raw)) {
      process.stdout.write(
        cursor
          ? JSON.stringify({ permission: 'deny', user_message: msg, agent_message: msg })
          : JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: msg } }),
      );
    } else if (cursor) {
      process.stdout.write(JSON.stringify({ permission: 'allow' }));
    }
    process.exitCode = 0;
  });
}

let core;
let repoConfig;
try {
  core = require('./lib/guard-core.js');
  repoConfig = require('./lib/repo-config.js');
} catch (e) {
  core = null;
  if (require.main === module) fallback(`its shared module is missing: ${String(e && e.message).slice(0, 80)}`);
}

const TOOL = 'createJiraIssue';
const JIRA_WRITE = /^(createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment)$/;
const bareName = (n) => String(n || '').split('__').pop();
// The Atlassian connector's generic destructive call: any of its delete operations by name (a Jira
// issue among them), a path around jira.js and its checks. It asks on a laptop (by a one-time code
// under Cursor), and stays on the laptop: a cloud session is denied, as jira.js is there.
const DESTRUCTIVE = 'executeDestructive';
function judgeDestructive(payload, out, env = process.env) {
  const input = payload.input || {};
  const op = typeof input.name === 'string' && input.name ? input.name : 'an operation it does not name';
  const what = `This Atlassian call (${op}, through executeDestructive) deletes or irreversibly changes data; a Jira issue it deletes is gone for good (Jira keeps no trash).`;
  if (payload.host === 'claude' && core.isCloud(env)) return out.deny(`${what} Destructive Atlassian operations stay on the laptop: note what to delete in the task, and run it from a laptop session, where it is confirmed first.`);
  return out.ask(`${what} Confirm the exact operation and its inputs (${JSON.stringify(input.inputs || {}).slice(0, 200)}).`);
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
// The connector's generic write: any of its write operations by name, Jira's among them.
const GENERIC_WRITE = 'executeWrite';
const opName = (input) => (isObj(input) && typeof input.name === 'string' ? input.name.trim() : '');
// Whether an executeWrite operation is a Jira write: yes unless its name names another product and
// neither Jira nor an issue, so one that names no product (a sprint, a worklog, a service desk
// request) or no name at all counts as Jira. ponytail: a product list, not the connector's catalog;
// another product's operation whose name names none of these is handed back too (the main agent then
// runs it). Add the product here when one bites.
const NOT_JIRA = /confluence|compass|bitbucket|trello|loom/i;
const isJiraOp = (name) => !NOT_JIRA.test(name) || /jira|issue/i.test(name);
// Two servers, two field shapes: the .mcp.json server sends issueTypeName and assignee_account_id, the
// claude.ai connector (and the desktop app's uuid-named one) sends issueType, assignee and assignToSprint.
const typeOf = (input) => text(input.issueTypeName) || text(input.issueType);
const text = (v) => (typeof v === 'string' ? v.trim() : '');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A word boundary for any script's letters, not only ASCII.
const WORD = (s) => `(?<![\\p{L}\\p{N}])${s}(?![\\p{L}\\p{N}])`;

// Title-case words a title puts in brackets that are not names. ponytail: a list, not a model of
// names; a bracketed word missing from it reads as a name (a false deny the agent can fix by
// dropping the brackets). Add a word here when one bites, and the repo's epic names count too.
const NOT_NAMES = new Set(
  (
    'draft backend frontend mobile web staging production prod dev spike research followup cleanup docs tests urgent blocked optional ' +
    'follow-up review analysis investigation migration setup testing tracking reporting qa phase part step admin internal external legacy beta alpha preview experimental hotfix fix bug refactor rework retry again ' +
    'continued pending done wip copy data design infra ops security performance perf mock mockup demo prototype manual automated ' +
    'auto later now today tomorrow weekly daily monthly quarterly monday tuesday wednesday thursday friday saturday sunday january ' +
    'february march april may june july august september october november december english spanish app business community other ' +
    'architecture api ui ux client clients sales marketing finance legal support ops'
  ).split(/\s+/),
);

// Where a title names `name` (a person's): { name, sure }, or null. Sure: the full name anywhere, or
// its first word, in title case, as a separate mention (in brackets, or at the end after a separator).
// Not sure: that first word anywhere else but at the start of the title, unless a colon, a comma or
// 's follows it there (a first name is often an ordinary word too).
const TRAIL_SEP = /(?:[-\u2013\u2014:|/@,]|\b(?:for|by|to|with|para|por|con))\s*$/i;
function namesIn(summary, name) {
  const s = summary.trim();
  const full = String(name || '').trim().replace(/\s+/g, ' ');
  if (/\s/.test(full) && new RegExp(WORD(escapeRe(full)), 'iu').test(s)) return { name: full, sure: true };
  // The first word's leading letters: a login-style name such as "Name123" still names "Name".
  const first = (/^\p{L}+/u.exec(full) || [''])[0];
  if (first.length < 2) return null;
  const cap = first[0].toUpperCase() + first.slice(1).toLowerCase();
  let found = null;
  for (const m of s.matchAll(new RegExp(WORD(escapeRe(cap)), 'gu'))) {
    const before = s.slice(0, m.index);
    const after = s.slice(m.index + cap.length);
    // Brackets that hold the name alone (or after "for", "by" and the like) mention a person; a
    // first name that opens a bracketed phrase, "(Will it scale?)", may be an ordinary word.
    const open = /[([]([^)\]]*)$/.exec(before);
    const close = /^([^([]*)[)\]]/.exec(after);
    if (open && close && /^\s*[.!?]?\s*$/.test(close[1]) && (!open[1].trim() || TRAIL_SEP.test(open[1]))) return { name: cap, sure: true };
    if (/^\s*[.!]?\s*$/.test(after) && TRAIL_SEP.test(before)) return { name: cap, sure: true };
    if (!found && (m.index > 0 || /^(?:'s\b|:|,)/u.test(after))) found = { name: cap, sure: false };
  }
  return found;
}

// A title-case name in brackets at the end of the title ("UI mock (Name)"), or ''; `epics`: names
// that are not people.
function bracketedName(summary, epics = []) {
  const tail = /[([]\s*(\p{Lu}\p{Ll}[\p{L}'-]*(?:\s+\p{Lu}\p{Ll}[\p{L}'-]*)?)\s*[)\]]\s*[.!]?$/u.exec(summary.trim());
  const skip = new Set([...NOT_NAMES, ...epics.map((e) => String(e).toLowerCase())]);
  return tail && tail[1].split(/\s+/).every((w) => !skip.has(w.toLowerCase())) ? tail[1] : '';
}

// A Jira Cloud accountId: 24 hex characters, or "<digits>:<uuid>".
const ACCOUNT_ID = /^(?:[0-9a-f]{24}|\d+:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

// Whether the assignee is the developer, as far as the hook can know without a network call. `ids`:
// the developer's identities (git user.name, user.email, every agent.identity, where they can add
// their Jira accountId). true: an assignee value is one of them, or there is no assignee yet (the
// deny says to assign the developer); false: the developer's accountId is known and the assignee's is
// another; null: it cannot tell.
function assigneeIsDeveloper(input, ids) {
  const mine = new Set(ids.map((i) => text(i).toLowerCase()).filter(Boolean));
  const af = isObj(input.additional_fields) ? input.additional_fields : {};
  const a = isObj(af.assignee) ? af.assignee : {};
  const values = [input.assignee_account_id, input.assignee, a.accountId, a.id, a.name, a.emailAddress, a.displayName, typeof af.assignee === 'string' ? af.assignee : ''].map(text).filter(Boolean);
  if (!values.length) return true;
  if (values.some((v) => mine.has(v.toLowerCase()))) return true;
  const accountIds = values.filter((v) => ACCOUNT_ID.test(v));
  return accountIds.length && [...mine].some((i) => ACCOUNT_ID.test(i)) ? false : null;
}
// The assignee's own name, when the call carries one.
const assigneeNames = (input) => {
  const af = isObj(input.additional_fields) ? input.additional_fields : {};
  return isObj(af.assignee) ? [af.assignee.displayName, af.assignee.name].map(text).filter((n) => n && !ACCOUNT_ID.test(n) && !n.includes('@')) : [];
};

// The parent and the assignee, wherever the call carries them (a parent's id may be a number).
function parentOf(input) {
  const af = isObj(input.additional_fields) ? input.additional_fields : {};
  const id = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : text(v));
  const p = text(input.parent) || (isObj(af.parent) ? text(af.parent.key) || id(af.parent.id) : id(af.parent));
  return p.toUpperCase();
}
function assigneeOf(input) {
  const af = isObj(input.additional_fields) ? input.additional_fields : {};
  return text(input.assignee_account_id) || text(input.assignee) || (isObj(af.assignee) ? text(af.assignee.accountId) || text(af.assignee.id) || text(af.assignee.name) : text(af.assignee));
}
// Whether the call sets the sprint field (a sprint id, or an object or list naming one).
function setsSprint(input, field) {
  const af = isObj(input.additional_fields) ? input.additional_fields : {};
  if (text(input.assignToSprint)) return true; // the connector's own sprint argument (an id, a name or "active")
  const v = af[field] !== undefined ? af[field] : input[field];
  if (typeof v === 'number') return Number.isFinite(v);
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v)) return v.length > 0;
  return isObj(v) && Object.keys(v).length > 0;
}

// Issue type names, as the hook reads them (lowercase, letters only, accents dropped). It reads no
// project metadata, so a type outside these lists asks rather than denies.
const SUBTASK_TYPES = new Set(['subtask', 'subtarea']);
const EPIC_TYPES = new Set(['epic', 'epica']);
const TASK_TYPES = new Set(['task', 'story', 'bug', 'userstory', 'feature', 'newfeature', 'improvement', 'spike', 'tarea', 'historia', 'historiadeusuario', 'error', 'mejora', 'incidencia']);

// The verdict for one create: { decision: 'allow' | 'ask' | 'deny', reason }.
// `loaded`: repo-config's loadRepoConfig result; `devName`: git user.name ('' when unknown); `devIds`:
// the developer's other identities (git user.email, every agent.identity).
function judgeCreate(input, { loaded, devName = '', devIds = [], unasked = false }) {
  if (!isObj(input)) return { decision: 'ask', reason: 'The Jira create guard could not read this call; confirm it.' };
  const type = typeOf(input).normalize('NFD').toLowerCase().replace(/[^a-z]/g, '');
  const cfg = loaded && loaded.ok ? loaded.config : null;
  const epics = (cfg && cfg.jira && Array.isArray(cfg.jira.epics) && cfg.jira.epics) || [];
  const deny = [];
  const ask = [];
  if (!assigneeOf(input)) {
    deny.push('it has no assignee: assign it to the developer you work for (their accountId from the Atlassian user info tool), unless they named someone else');
  }
  const summary = text(input.summary);
  if (!summary) ask.push('it has no title the guard can read');
  else {
    // Only the assignee's name, as the hook can know it, is a confirmed problem: another name in a
    // title is often the work's subject (a client, a tool), so a doubt asks.
    const isDev = assigneeIsDeveloper(input, [devName, ...devIds]);
    const theirs = [...(isDev === true ? [devName] : []), ...assigneeNames(input)];
    const named = theirs.map((n) => namesIn(summary, n)).filter(Boolean);
    const bracketed = bracketedName(summary, epics.map((e) => e.name));
    const who = named.find((x) => x.sure);
    const maybe = named.find((x) => !x.sure);
    const devNamed = isDev === null ? namesIn(summary, devName) : null;
    if (who) deny.push(`its title names "${who.name}", the assignee, but Jira already shows the assignee: write the title about the work alone (for example "UI mock for the dev meeting", not "UI mock for the dev meeting (Name)")`);
    else if (maybe) ask.push(`its title has "${maybe.name}", which may be the assignee's name or an ordinary word; if it names the assignee, write the title about the work alone (Jira already shows the assignee), and otherwise confirm`);
    else if (devNamed) ask.push(`its title names "${devNamed.name}", the developer, and the guard cannot tell whether the issue is assigned to them (add your Jira accountId with git config --global --add agent.identity <accountId>); if it is, write the title about the work alone`);
    else if (bracketed) ask.push(`its title ends with "${bracketed}" in brackets, which may name a person; if it names the assignee, drop it (Jira already shows the assignee), and if it is the work's subject, confirm`);
  }
  if (!type) ask.push('its issue type cannot be read');
  else if (EPIC_TYPES.has(type)) ask.push('it creates an epic, which agents rarely do; confirm the developer asked for one');
  else if (!SUBTASK_TYPES.has(type)) {
    // A type the guard does not know may be a subtask in another language: its problems ask.
    const known = TASK_TYPES.has(type);
    const problem = known ? deny : ask;
    if (!known) ask.push(`its issue type "${typeOf(input)}" is not one the guard knows (a task, story or bug, a subtask or an epic), so it is checked as a task and asks`);
    if (loaded && !loaded.ok && !loaded.missing) ask.push(`.agent-tooling/repo.json cannot be read (${loaded.error}), so the project's epics are unknown`);
    else if (cfg && cfg.jira) {
      // The active sprint: the skill looks it up; the guard can only see that a sprint is set.
      const field = text(cfg.jira.sprintField);
      if (!field) ask.push('.agent-tooling/repo.json sets no jira.sprintField, so the guard cannot check that this task joins the active sprint; set it, or confirm');
      else if (!setsSprint(input, field)) problem.push(`it is in no sprint: look up the active sprint (JQL \`sprint in openSprints()\` on the project) and set ${field} to its id`);
      if (!epics.length) ask.push('.agent-tooling/repo.json lists no jira.epics, so the guard cannot check that this task sits under one; add them, or confirm');
      else {
        const parent = parentOf(input);
        if (/^\d+$/.test(parent)) ask.push(`its parent is given by id (${parent}), which the guard cannot match to an epic's key: make sure it is one of ${epics.map((e) => `${e.key} (${e.name})`).join(', ')}, or pass the key`);
        else if (!epics.some((e) => e.key.toUpperCase() === parent)) {
          problem.push(`${parent ? `its parent ${parent} is not one of the project's epics` : 'it has no epic'}: a task or story goes under one of ${epics.map((e) => `${e.key} (${e.name})`).join(', ')}, as its parent`);
        }
      }
    } else if (unasked || !cfg || ((cfg.mcp && cfg.mcp.servers) || []).includes('atlassian')) {
      // Creates run unasked where the Atlassian server is configured, and in a Claude Code cloud session
      // (auto mode), so with no Jira setup (or no repo.json at all) this asks rather than skip the
      // epic and sprint checks.
      ask.push('.agent-tooling/repo.json sets up no Jira project, so the guard cannot check the epic or the sprint; confirm');
    }
  }
  if (deny.length) return { decision: 'deny', reason: `This Jira issue is not created: ${deny.join('; and ')}.` };
  if (ask.length) return { decision: 'ask', reason: `The Jira create guard cannot check this issue: ${ask.join('; and ')}. Confirm it.` };
  return { decision: 'allow', reason: '' };
}

// A `node .claude/scripts/jira.js create`, judged exactly as an MCP create (the git-policy guard calls
// this for it): the options jira.js parses become the MCP server's input, `--assignee me` being the
// developer, and judgeCreate decides. Creates through jira.js run unasked. `dev`: { name, ids }, the
// developer's git user.name, then user.email and every agent.identity.
function judgeJiraJsCreate(opts, { loaded, dev = { name: '', ids: [] } }) {
  const me = dev.ids[0] || dev.name || 'me';
  const input = { projectKey: opts.project, issueTypeName: opts.type, summary: opts.summary, parent: opts.parent, assignee_account_id: opts.assignee === 'me' ? me : opts.assignee, assignToSprint: opts.sprint === 'none' ? '' : opts.sprint };
  return judgeCreate(input, { loaded, devName: dev.name, devIds: dev.ids, unasked: true });
}

module.exports = core ? { judgeCreate, judgeJiraJsCreate, namesIn, bracketedName, assigneeIsDeveloper, parentOf, assigneeOf, isJiraOp } : {};

if (require.main === module && core) main();

async function main() {
  const raw = await core.readStdin();
  const payload = core.readHookPayload(raw);
  const out = core.createEmitter(payload, 'jira-create');
  if (payload.kind === 'unreadable') {
    // Cursor sends every MCP call here: only a Jira write or a destructive call is this guard's business.
    return /createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|executeDestructive|executeWrite/.test(raw) ? out.ask('The Jira guard could not read this Jira write; confirm it.') : out.allow();
  }
  if (bareName(payload.toolName) === DESTRUCTIVE) return judgeDestructive(payload, out);
  // executeWrite runs the operation it names on its `inputs`: a Jira one is judged as that tool.
  const generic = bareName(payload.toolName) === GENERIC_WRITE;
  if (generic && !isJiraOp(opName(payload.input))) return out.allow(); // another product's write
  const op = generic ? opName(payload.input) : bareName(payload.toolName);
  const opInput = generic ? payload.input.inputs : payload.input;
  if ((generic || JIRA_WRITE.test(op)) && core.isSubagent(payload)) {
    // The arguments are cut at 300 characters (a long description ahead of the key would cut the key),
    // so the issue, or a create's summary, is named apart: the main agent matches the hand-back by it.
    const input = isObj(opInput) ? opInput : {};
    const issue = text(input.issueIdOrKey);
    const title = text(input.summary);
    const which = issue ? ` on ${issue}` : title ? ` titled "${title.slice(0, 120)}"` : '';
    const call = generic ? `${GENERIC_WRITE} ${op || '(no operation named)'}` : op;
    return out.deny(`HAND BACK: Jira is the main agent's job: a subagent never writes to Jira, so this did not run. Report to the main agent the exact call (${call}${which}) and its arguments (${JSON.stringify(payload.input || {}).slice(0, 300)}); it makes it unasked only on an issue its own task tracks, and asks the developer otherwise.`);
  }
  if (op !== TOOL) return out.allow();
  const cwd = payload.cwd;
  const gitConfig = (args) => {
    try {
      return core.run('git', ['config', ...args], { cwd, timeout: 5000 });
    } catch {
      return ''; // not set
    }
  };
  const devName = gitConfig(['user.name']);
  const devIds = [gitConfig(['user.email']), ...gitConfig(['--get-all', 'agent.identity']).split(/\r?\n/)].filter(Boolean);
  const v = judgeCreate(opInput, { loaded: repoConfig.loadRepoConfig(cwd), devName, devIds, unasked: payload.host === 'claude' && core.isCloud(process.env) });
  if (v.decision === 'deny') out.deny(v.reason);
  else if (v.decision === 'ask') out.ask(v.reason);
  else out.allow();
}
