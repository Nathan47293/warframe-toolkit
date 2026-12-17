#!/usr/bin/env node
// Keeps Jira current after the developer's yes to tracking, in Claude Code. Vendored by Marshal's
// sync.js; registered on Claude Code's PostToolUse for the shell tools and the Jira MCP tools it reads,
// and on UserPromptSubmit for the Jira sweep's prompt record.
//
// A Jira task (or a product parent's subtask) is Done once its work is merged into the production
// branch, so only a PR merge into it moves Jira: after a `gh pr merge` (or a cloud session's REST
// merge) whose PR's base is the production branch of the checkout it ran in (looked up with
// `gh pr view <n> --json baseRefName`, where a `cd` before it left the command), it tells the agent,
// in that same turn, to move to Done each Jira-tracked task this merge brought there, with its
// details, and leaves a marker of the pending milestone in .agent-tooling/state/ (gitignored, one
// file per session). A merge into the integration branch, a lookup that fails and every other
// milestone (a `gh workflow run` or `gh run rerun` release or deploy, a `worktree.js land`, a command
// on a production box through `ssm-run.js`) ask nothing of Jira.
// A Jira write through the Atlassian MCP on an existing issue (transitionJiraIssue,
// addCommentToJiraIssue or addOrEditJiraIssueComment, editJiraIssue, each also through the
// connector's executeWrite, which names the tool it runs), or through jira.js (a comment,
// move, edit or create that printed its issue's line), clears the marker; the stop check
// (check-open-tasks.js) holds the turn's end once while it is still there.
//
// A transition whose response says the issue is now Done (the Atlassian MCP's
// {"success":true,"statusName":"Done"}, or an issue whose status category is done), or a jira.js move
// whose line says Done (or "(done)"), also tells the agent to look at the parent, if the issue is a
// subtask: every subtask Done moves the parent to Done. Any other transition says nothing.
//
// A tracked task is one on the session's task list (.agent-tooling/state/tasks/<session id>.json, see
// check-open-tasks.js) whose `jira` field names its Jira issue ("EX-123"): with none, the hook says
// nothing and leaves no marker.
//
// A JQL search of the developer's open-sprint issues (it names both currentUser() and openSprints(),
// as the jira skill's sweep does), through `jira.js search` (the command's only search, one that
// printed its count line) or the connector, records its time in the session's own
// .agent-tooling/state/jira-sweep-<session id>.json, which the stop check reads: no such search since
// the session's latest prompt holds a turn's end once, in a session that tracks a task. Every prompt
// (UserPromptSubmit) records its own time in that same record, in a repo whose repo.json sets `jira`,
// so a sweep before it no longer counts.
//
// Every part is the `jira` feature the person ticks in `git config --global agent.features`
// (lib/features.js). Unticked: nothing said, nothing written (a Jira write still clears a marker left
// from before).
//
// Claude Code only (Cursor and Grok, which also run this file's hooks, follow the policy's rule), file
// reads and writes only, never blocking: any error prints nothing.
//
// ponytail: the sweep is known by its JQL's two functions, so "work my Jira"'s
// read of the same sprint counts as one too (it reads the In Progress part of it). A merge's PR is
// read off the command as the git-policy guard reads it (its parseMerge), so a selector it cannot
// follow (a `cd` into a variable, say) asks nothing; the post-merge sync's rule still covers it.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isClaudeCode } = require('./context-autopilot.js');
const { trackedTasks, milestonePath, readMilestones, clearMilestones, writeSweep, hasJira } = require('./check-open-tasks.js');
const { mainCheckout } = require('./lib/checkout.js');
const { features } = require('./lib/features.js');

const ROOT = path.resolve(__dirname, '..', '..');
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// A Jira write, on any server prefix: the .mcp.json server (`mcp__atlassian__`), the claude.ai connector
// (`mcp__claude_ai_Atlassian_MCP__`) and the desktop app's uuid-named one (`mcp__<uuid>__`) differ only
// before the last `__`. The connector's comment tool is addOrEditJiraIssueComment, not addCommentToJiraIssue.
const JIRA_WRITE = /__(transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment|editJiraIssue|createJiraIssue)$/;
const JIRA_SEARCH = /__searchJiraIssuesUsingJql$/;
const SWEEP_JQL = (jql) => /\bcurrentUser\s*\(\s*\)/i.test(jql) && /\bopenSprints\s*\(\s*\)/i.test(jql);
const CHAIN = /&&|\|\||[;|\n]/;
// The commands of a remote (bash) command line: split on && || ; | and newlines outside quotes, so a `|`
// inside a quoted pattern stays part of it. Only for a command whose quotes all close: the local command
// splits on every separator (CHAIN), so a stray quote there never hides a milestone.
function splitChain(text) {
  const parts = [];
  let open = '';
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && open !== "'") i++;
    else if (open) { if (c === open) open = ''; }
    else if (c === '"' || c === "'") open = c;
    else {
      const len = text.startsWith('&&', i) || text.startsWith('||', i) ? 2 : ';|\n'.includes(c) ? 1 : 0;
      if (len) {
        parts.push(text.slice(start, i));
        start = i + len;
        i += len - 1;
      }
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// The production targets repo.json names, or null when it cannot be read (then every ssm-run.js
// target counts).
function prodTargets(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, '.agent-tooling', 'repo.json'), 'utf8'));
    const targets = (cfg && cfg.ec2 && cfg.ec2.targets) || {};
    return new Set(Object.keys(targets).filter((k) => targets[k] && targets[k].tier === 'prod'));
  } catch {
    return null;
  }
}

// A remote command on a box that only reads: every segment of it starts with a read-only program (and
// systemctl only with a read-only verb), with no redirection, background, substitution or tee. Obviously
// read-only or nothing: anything else counts as a production milestone.
const READ_ONLY_PROGRAMS = new Set(['journalctl', 'tail', 'head', 'cat', 'grep', 'ls', 'df', 'free', 'uptime', 'wc', 'ps', 'hostname', 'date', 'whoami']);
const READ_ONLY_SYSTEMCTL = new Set(['is-active', 'is-enabled', 'is-failed', 'status', 'show', 'list-units']);
function readOnlyRemote(cmd) {
  const outer = /^(["'])([\s\S]*)\1$/.exec(String(cmd || '').trim());
  let text = outer ? outer[2] : String(cmd || '').trim();
  // The local shell unescapes \" \\ \$ \` inside double quotes, so the box reads them unescaped.
  if (outer && outer[1] === '"') text = text.replace(/\\(["\\$`])/g, '$1');
  if (!text || /[<>`]|\$\(|(?<!&)&(?!&)/.test(text)) return false;
  // An unclosed quote means a command cut inside its quotes (a chain split in a quoted string): not judged, so not read-only.
  if (!quotesClose(text)) return false;
  return splitChain(text).every((seg) => {
    // Quotes removed, so `journalctl '--rotate'` reads as --rotate and `date '+%s'` as +%s.
    const w = (seg.trim().replace(/^sudo\s+/, '').match(/"[^"]*"|'[^']*'|\S+/g) || []).map((x) => x.replace(/["']/g, ''));
    if (w[0] === 'systemctl') return READ_ONLY_SYSTEMCTL.has(w.find((x, i) => i > 0 && !x.startsWith('-')) || '');
    return READ_ONLY_PROGRAMS.has(w[0]) && readOnlyArgs(w[0], w.slice(1));
  });
}

// Whether every quote closes, read as the shell reads them: an apostrophe inside double quotes
// (`grep "can't"`) is text, not an opening single quote.
function quotesClose(text) {
  let open = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && open !== "'") i++;
    else if (open) { if (c === open) open = ''; }
    else if (c === '"' || c === "'") open = c;
  }
  return !open;
}

// A program that reads by default can still change the box through one flag or argument: journalctl
// --vacuum-size or --rotate, date --set (or a bare MMDDhhmm), hostname <new name>. Those programs are
// read-only only in the forms listed here; the rest (cat, grep, tail, ls...) only read, whatever they get.
function readOnlyArgs(program, args) {
  if (program === 'journalctl') return !args.some((a) => /^--(?:vacuum|rotate|flush|sync|setup-keys|update-catalog|relinquish|smart-relinquish|cursor-f)/.test(a));
  if (program === 'date') return args.every((a) => a.startsWith('+') || /^(?:-u|--utc|--universal|-R|--rfc-email|-I[a-z]*|--iso-8601(?:=\w+)?)$/.test(a));
  if (program === 'hostname') return args.every((a) => /^(?:-[fisdayIA]|--(?:fqdn|short|domain|ip-address|all-ip-addresses|all-fqdns|alias|long|yp|nis))$/.test(a));
  return true;
}

// The command without its heredoc bodies: a body is text, never a command (a file written with
// `cat <<'EOF'` that mentions a milestone or shows a search).
const withoutHeredocs = (rawCommand) => String(rawCommand || '').replace(/(<<-?\s*["']?(\w+)["']?[^\n]*)\n[^]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, '$1');

// What milestone a shell command is, or ''. Each command of a chain is read on its own.
function shellMilestone(rawCommand, root) {
  const found = [];
  const command = withoutHeredocs(rawCommand);
  for (const part of command.split(CHAIN)) {
    const words = part.trim().replace(/^(?:\w+=\S*\s+)*/, '');
    // `gh pr merge --disable-auto` turns auto-merge off and merges nothing: no milestone.
    if (/^gh\s(?:.*\s)?pr\s+merge\b/.test(words)) {
      if (!/\s--disable-auto\b/.test(words)) found.push('a PR merge');
    }
    // A cloud session merges over REST (no GraphQL there): `gh api -X PUT repos/<o>/<r>/pulls/<n>/merge`.
    else if (/^gh\s(?:.*\s)?api\b/.test(words) && /\/pulls\/\d+\/merge\b/.test(words) && /(?:^|\s)(?:-X\s*|--method[=\s]+|-iX)PUT\b/i.test(words)) found.push('a PR merge');
    else if (/^gh\s(?:.*\s)?workflow\s+run\b/.test(words)) found.push('a workflow dispatch (a release or deploy)');
    else if (/^gh\s(?:.*\s)?run\s+rerun\b/.test(words)) found.push('a workflow rerun');
    else if (/\bworktree\.js["']?\s+land\b/.test(words)) found.push("a run's landing");
    else {
      // Only a command that RUNS ssm-run.js and dispatches a remote command counts: `node [path/]ssm-run.js
      // <target> <command>`, with the script as the part's own program. Not a grep, cat, echo or heredoc
      // that merely names it, not a usage-only call (no command), and not a run under a test harness
      // (an AGENT_TOOLING_* variable such as the stubbed AGENT_TOOLING_AWS_CLI).
      const lead = (/^(?:\w+=\S*\s+)*/.exec(part.trim()) || [''])[0];
      const RUN = /^(?:node(?:\.exe)?["']?\s+(?:--?\S+\s+)*)?["']?(?:\S*[\\/])?ssm-run\.js["']?\s+(?:--\S+\s+)*([\w.-]+)\s+(?:--wait\s+\S+\s+)?(?=[^\s-])([\s\S]*)$/;
      // The remote command is read from the whole command (a `|` or `;` inside its quotes splits `part`).
      const at = String(command).indexOf(part);
      const ssm = /\bAGENT_TOOLING_[A-Z_]+=/.test(lead) ? null : RUN.exec(words);
      const whole = ssm && at >= 0 ? RUN.exec(String(command).slice(at).trim().replace(/^(?:\w+=\S*\s+)*/, '')) : null;
      const prod = ssm && prodTargets(root);
      // A --read check is none: ssm-run.js sends nothing but its fixed read-only forms. --read is the call's own
      // first argument, not text inside the remote command (`ssm-run.js prod "echo ssm-run.js --read > /etc/x"`).
      const read = /^(?:node(?:\.exe)?["']?\s+(?:--?\S+\s+)*)?["']?(?:\S*[\\/])?ssm-run\.js["']?\s+--read\s/.test(words);
      // The quoted remote command ends at the first separator outside quotes: a local `&& rm` after it is not sent to the box.
      if (ssm && !read && (!prod || prod.has(ssm[1])) && !readOnlyRemote(whole ? splitChain(whole[2])[0] : ssm[2])) found.push(`a production command (${ssm[1]})`);
    }
  }
  return found.join(', ');
}

// Whether a transition's response says the issue is now Done. Claude Code hands an MCP result over as
// its text blocks, as JSON text or as the object itself, so each is opened.
function movedToDone(res) {
  if (typeof res === 'string') {
    try {
      return movedToDone(JSON.parse(res));
    } catch {
      return false;
    }
  }
  if (Array.isArray(res)) return res.some((b) => movedToDone(b && typeof b.text === 'string' ? b.text : b));
  if (!res || typeof res !== 'object' || res.success === false) return false;
  const category = res.fields && res.fields.status && res.fields.status.statusCategory;
  return /^done$/i.test(String(res.statusName || '')) || (category && category.key === 'done') || movedToDone(res.content);
}

// gh in `cwd`, bounded well inside the hook's own timeout; over REST in a cloud session (lib/gh-rest.js).
const runGh = (env) => (args, cwd) => require('./lib/gh-rest.js').wrapSync((a) => execFileSync('gh', a, { cwd, encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }), env)(args);

// The checkout of repository `slug` (owner/repo, lower case) for a merge that names it: `dir` when its
// origin is that repository, else a folder beside it (or beside its main checkout) whose origin is `slug`
// and which carries .agent-tooling/repo.json, as check-git-policy.js finds one for a merge in another
// repository; '' when there is none.
function checkoutOf(slug, dir, core, repoSlug) {
  const originOf = (d) => {
    try {
      return repoSlug(core.run('git', ['remote', 'get-url', 'origin'], { cwd: d, timeout: 5000 }));
    } catch {
      return null; // not a checkout, or no origin
    }
  };
  if (originOf(dir) === slug) return dir;
  for (const base of new Set([path.dirname(path.resolve(dir)), path.dirname(path.resolve(mainCheckout(dir)))])) {
    let names = [];
    try {
      names = fs.readdirSync(base).slice(0, 300);
    } catch {
      continue;
    }
    for (const n of names) {
      const d = path.join(base, n);
      if (fs.existsSync(path.join(d, '.git')) && fs.existsSync(path.join(d, '.agent-tooling', 'repo.json')) && originOf(d) === slug) return d;
    }
  }
  return '';
}

// The production branch a PR merge of this command merged into, with the folder it ran in:
// { production, cwd }, the production branch '' when there is none. Each `gh pr merge` (its number,
// URL or branch, and any --repo; not --disable-auto, which merges nothing) or REST merge
// (`gh api -X PUT repos/<o>/<r>/pulls/<n>/merge`) is looked up with `gh pr view <it> --json baseRefName`,
// run where a `cd` before it left the command, and compared with the production branch of that
// checkout's repo.json. A merge that names another repository (--repo, a PR URL, a REST path) is looked
// up in that repository's checkout (checkoutOf), and counts as none when there is no such checkout. A
// merge whose PR or folder cannot be told, or whose lookup fails, counts as no merge into production
// (fail soft: no ask). `due(dir)` says whether anything is owed for the checkout a merge ran in: a merge
// with nothing due is not looked up at all.
function productionMerge(tool, command, cwd, gh, due = () => true) {
  try {
    const core = require('./lib/guard-core.js');
    const ghRest = require('./lib/gh-rest.js');
    const { loadRepoConfig } = require('./lib/repo-config.js');
    const { parseMerge, repoSlug } = require('./check-git-policy.js');
    const text = String(command || '');
    const dialects = core.dialectsFor({ toolName: tool, command: text });
    for (const f of core.findAllInDialects(text, 'gh', dialects)) {
      const words = core.tokenize(text.slice(f.start, f.end), f.dialect);
      const args = words.slice(1);
      const drop = (w) => args.indexOf(w) !== -1 && args.splice(args.indexOf(w), 1);
      let pr = null;
      let slug = ''; // the repository this merge names, when it names one
      if (/^gh\s(?:.*\s)?pr\s+merge\b/.test(words.join(' '))) {
        drop('pr');
        drop('merge');
        const m = parseMerge(args);
        if (m.disableAuto) continue; // turns auto-merge off: it merges nothing
        pr = [...(m.selector ? [m.selector] : []), ...(m.repo ? ['--repo', m.repo] : [])];
        const url = /^https?:\/\/(?:www\.)?github\.com\/([^/\s]+\/[^/\s]+)\/pull\/\d+/i.exec(m.selector || '');
        slug = m.repo ? m.repo.toLowerCase().replace(/^https?:\/\//, '').replace(/^(?:www\.)?github\.com\//, '').replace(/\.git$/, '') : url ? url[1].toLowerCase() : '';
      } else if (drop('api')) {
        const api = ghRest.parseApi(args);
        const pulls = ghRest.pullsEndpoint(api.positional[0]);
        const n = pulls && ghRest.methodOf(api) === 'PUT' && /^\/(\d+)\/merge$/.exec(pulls.rest);
        if (n) {
          slug = /[{}]/.test(`${pulls.owner}/${pulls.repo}`) ? '' : `${pulls.owner}/${pulls.repo}`.toLowerCase();
          pr = [n[1], ...(slug ? ['--repo', `${pulls.owner}/${pulls.repo}`] : [])];
        }
      }
      const at = pr && core.effectiveCwd(text, dialects, cwd, f.start);
      if (!at || !at.cwd) continue;
      const dir = slug ? checkoutOf(slug, at.cwd, core, repoSlug) : at.cwd;
      if (!dir || !due(dir)) continue;
      let base;
      try {
        base = JSON.parse(gh(['pr', 'view', ...pr, '--json', 'baseRefName'], dir)).baseRefName;
      } catch {
        continue; // this merge's base cannot be told: no ask for it
      }
      const production = loadRepoConfig(dir).config.branches.production;
      if (base && base === production) return { production, cwd: dir };
    }
  } catch {
    // no lookup at all: no ask
  }
  return { production: '', cwd: '' };
}

// The text of an MCP-style result: a string, text blocks, or an object's text or content.
const saidOf = (r) => (typeof r === 'string' ? r : Array.isArray(r) ? r.map(saidOf).join('') : r && typeof r === 'object' ? (typeof r.text === 'string' ? r.text : saidOf(r.content)) : '');

// The jira.js writes (comment, move, edit, create) that went through: each one's own line,
// `<KEY>  <status>  <link>`, is in what it printed, matched in command order (a comment then a move of
// one issue each get their own line). { done } (the distinct keys of the moves whose line reads Done,
// or a done status of another name, "(done)"), or null when none went through. Each command of a chain
// is read on its own, past any leading environment assignment: jira.js is that command's own script (its
// path quoted or not), never one an `echo`, a grep or a heredoc's body merely names.
const JIRA_JS_WRITE = /^node(?:\.exe)?\s+(?:(["'])(?:[^"']*[\\/])?jira(?:\.js)?\1|(?:\S*[\\/])?jira(?:\.js)?)\s+(comment|move|edit|create)\b(?:\s+["']?([A-Z][A-Z0-9_]+-[1-9][0-9]*))?/;
function jiraJsWrite(command, res) {
  const writes = splitChain(withoutHeredocs(command)).map((part) => JIRA_JS_WRITE.exec(part.trim().replace(/^(?:\w+=\S*\s+)*/, ''))).filter(Boolean);
  if (!writes.length) return null;
  const said = res && typeof res === 'object' && typeof res.stdout === 'string' ? res.stdout : saidOf(res);
  const lines = String(said || '').split(/\r?\n/).map((l) => /^([A-Z][A-Z0-9_]+-[1-9][0-9]*) {2}(.+?) {2}https:\/\/\S+$/.exec(l.trim())).filter(Boolean);
  let at = 0;
  let wrote = false;
  const done = [];
  for (const m of writes) {
    const i = lines.findIndex((l, k) => k >= at && (!m[3] || l[1] === m[3]));
    if (i < 0) continue;
    at = i + 1;
    wrote = true;
    const [, key, status] = lines[i];
    if (m[2] === 'move' && (/^done$/i.test(status) || / \(done\)$/.test(status)) && !done.includes(key)) done.push(key);
  }
  return wrote ? { done } : null;
}

// Whether the command ran a jira.js search of the developer's open sprint (the sweep's read, as the
// connector's search is) that went through: its JQL names both sweep functions, and what it printed
// ends with its count line. Each command of a chain is read as for the writes above, and the sweep's
// must be the command's only search: with two, the count line may be the other's (a sweep search
// that failed, then a fallback search that went through). A heredoc's body runs no search.
const JIRA_JS_SEARCH = /^node(?:\.exe)?\s+(?:(["'])(?:[^"']*[\\/])?jira(?:\.js)?\1|(?:\S*[\\/])?jira(?:\.js)?)\s+search\s([\s\S]+)$/;
function jiraJsSweep(command, res) {
  const searches = splitChain(withoutHeredocs(command)).map((part) => JIRA_JS_SEARCH.exec(part.trim().replace(/^(?:\w+=\S*\s+)*/, ''))).filter(Boolean);
  const searched = searches.length === 1 && SWEEP_JQL(searches[0][2]);
  const said = res && typeof res === 'object' && typeof res.stdout === 'string' ? res.stdout : saidOf(res);
  return searched && /^\d+ issues?\b/m.test(String(said || ''));
}

// The hook's answer for this text, or null for none.
const answer = (text) => (text ? { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } } : null);

// After an issue moved to Done (a transition, or a jira.js move): the parent check. The text, or ''.
function doneReminder(key, { env }) {
  return features(env).has('jira') ? `If ${/^[\w-]{1,40}$/.test(key) ? key : 'that issue'} is a subtask, check its parent now: every subtask Done -> move the parent to Done with a closing line (what, who, when).` : '';
}

// The answer for one PostToolUse payload: additionalContext after a milestone, or null. A
// UserPromptSubmit payload records the prompt's time for the Jira sweep, and answers nothing.
function decide(p, { env = process.env, root = ROOT, now = Date.now(), gh = runGh(env) } = {}) {
  if (!p || typeof p !== 'object' || !isClaudeCode(p, env)) return null;
  if (p.hook_event_name === 'UserPromptSubmit') {
    // A sweep before this prompt no longer counts, so the record starts over from it.
    if (features(env).has('jira') && hasJira(root)) writeSweep(root, p.session_id, { prompt: now });
    return null;
  }
  if (p.hook_event_name !== 'PostToolUse') return null;
  // Atlassian MCP v2's generic write runs a tool by name (`name`, its arguments in `inputs`): it counts
  // as that tool, so a transition or comment through it is a Jira write like the tool's own.
  const generic = /__executeWrite$/.test(String(p.tool_name || '')) && p.tool_input && typeof p.tool_input.name === 'string';
  if (generic) p = { ...p, tool_name: String(p.tool_name).replace(/executeWrite$/, p.tool_input.name.trim()), tool_input: p.tool_input.inputs || {} };
  const tool = String(p.tool_name || '');
  if (/__transitionJiraIssue$/.test(tool) && movedToDone(p.tool_response)) {
    clearMilestones(root, p.session_id);
    return answer(doneReminder(String((p.tool_input && p.tool_input.issueIdOrKey) || ''), { env }));
  }
  // jira.js's writes count as the Atlassian MCP's do: each clears the marker, and a move to Done reminds.
  // The rest of the command still counts: a merge after the write leaves its own marker and reminder.
  // ponytail: a write after a merge in the same command clears nothing of the merge's (one extra hold at most).
  const jw = SHELL_TOOLS.has(tool) ? jiraJsWrite(p.tool_input && p.tool_input.command, p.tool_response) : null;
  if (jw) clearMilestones(root, p.session_id);
  const wrote = jw ? jw.done.map((key) => doneReminder(key, { env })).filter(Boolean).join(' ') : '';
  return answer([wrote, milestoneReminder(p, tool, { env, root, now, gh })].filter(Boolean).join(' '));
}

// What this call asks as a milestone (a production merge's Jira reminder), or ''.
function milestoneReminder(p, tool, { env, root, now, gh }) {
  if (JIRA_SEARCH.test(tool)) {
    // The session's own sweep record: another session's search never clears its hold.
    if (SWEEP_JQL(String((p.tool_input && p.tool_input.jql) || '')) && features(env).has('jira')) writeSweep(root, p.session_id, { at: now });
    return '';
  }
  if (JIRA_WRITE.test(tool)) {
    clearMilestones(root, p.session_id);
    return '';
  }
  if (SHELL_TOOLS.has(tool) && features(env).has('jira') && jiraJsSweep(p.tool_input && p.tool_input.command, p.tool_response)) writeSweep(root, p.session_id, { at: now });
  const what = SHELL_TOOLS.has(tool) ? shellMilestone(p.tool_input && p.tool_input.command, root) : '';
  if (!what) return '';
  const tracked = features(env).has('jira') ? trackedTasks(p, root) : [];
  // Only a merge into the production branch moves Jira: work merged there is Done.
  const merge = SHELL_TOOLS.has(tool) && what.includes('a PR merge') ? productionMerge(tool, p.tool_input && p.tool_input.command, p.cwd || root, gh, () => tracked.length > 0) : { production: '' };
  const production = merge.production;
  if (!production) return '';
  const milestone = `a PR merge into ${production}`;
  const file = milestonePath(root, p.session_id);
  try {
    if (file && tracked.length) {
      const prior = readMilestones(root, p.session_id);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ at: now, milestones: [...((prior && prior.milestones) || []), milestone] })}\n`);
    }
  } catch {
    // no marker: the reminder below still goes, only the stop check's second look is lost
  }
  const names = tracked.map((t) => `${t.subject} (${t.jira})`).join('; ');
  return `Jira milestone: ${milestone}. In this same turn, move to Done each Jira-tracked task whose work this merge brought into ${production} (of ${names}), with its details (what, who, when), and close a parent whose last subtask that was, as the jira skill says. The developer never has to ask for it.`;
}

function main() {
  try {
    const text = fs.readFileSync(0, 'utf8');
    const out = decide(JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // never block or fail a tool call
  }
}

if (require.main === module) main();

module.exports = { readOnlyRemote, decide, shellMilestone, productionMerge };
