'use strict';
// `sync.js doctor`: what THIS machine needs for the repo's tooling to actually take effect.
// Nothing here can ship in the repo (it is per developer), so the doctor says exactly what to run.
// Read-only unless `--fix` is given. `--fix` does only what is safe and local (an agent runs the
// doctor unasked, --fix included): it adds the read-only tools to the developer's own Cursor home
// allowlist (the one thing it widens, and only to reads), turns on core.longpaths on Windows, and sets
// the scout's and verifier's pinned lines, then renders with the repo's own vendored generator. It
// never installs dependencies (npm ci asks an agent first), never writes ~/.agent-tooling, and adds
// no other permission.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, execSync } = require('node:child_process');
const { readText, toLF } = require('./fsutil.js');

// With `shell`, the command runs as one fixed command line (Node deprecates an argument list with a
// shell); only constant strings ever go through it.
function tryRun(cmd, args, cwd, { shell = false, timeout = 15000 } = {}) {
  const opts = { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout, windowsHide: true };
  try {
    return (shell ? execSync([cmd, ...args].join(' '), opts) : execFileSync(cmd, args, opts)).trim();
  } catch {
    return null;
  }
}

// Does ~/.grok/trusted_folders.toml trust exactly this folder? Each entry is a
// `[folders.'<path>']` table with `trusted = true`. A substring test read a sibling folder
// (`...\my-repo-old`) or a `trusted = false` entry as trust.
function grokTrusts(toml, root) {
  const norm = (s) => String(s).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const want = norm(root);
  const tables = String(toml || '').split(/^(?=\[)/m);
  for (const t of tables) {
    const m = /^\[folders\.(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\]/.exec(t);
    if (!m) continue;
    const p = m[1] !== undefined ? m[1] : m[2].replace(/\\(.)/g, '$1');
    if (norm(p) === want && /^\s*trusted\s*=\s*true\s*$/m.test(t)) return true;
  }
  return false;
}

// Grok 1.0.46 on Windows loads NO project hooks (neither .claude/settings.json nor .grok/hooks/)
// from a folder whose path is 187 characters or longer, and says nothing: rules and permissions
// still load, so the session looks normal while every guard is off (measured 2026-10-07: 186 loads,
// 187 does not).
const GROK_HOOK_PATH_LIMIT = 187;
function grokPathTooLong(root, platform = process.platform) {
  if (platform !== 'win32') return false;
  return path.win32.resolve(String(root)).replace(/[\\/]+$/, '').length >= GROK_HOOK_PATH_LIMIT;
}

// Grok's send_subagent_message tool is off until `[features] active_agent_messages = true` (or
// GROK_ACTIVE_AGENT_MESSAGES) turns it on. Orchestrated runs do without it: the coordinator waits with
// get_command_or_subagent_output and continues a child with resume_from.
function grokAgentMessagesOn(toml, env = {}) {
  if (/^(1|true|yes|on)$/i.test(String(env.GROK_ACTIVE_AGENT_MESSAGES || '').trim())) return true;
  const features = /^\[features\][ \t]*\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(String(toml || ''));
  return Boolean(features && /^\s*active_agent_messages\s*=\s*true\s*$/m.test(features[1]));
}

// Claude Code reads AGENTS.md (the repos have no CLAUDE.md) only when no CLAUDE.md, .claude/CLAUDE.md
// or CLAUDE.local.md sits in the working directory or above, on v2.1.277+ (Bedrock and telemetry-off
// sessions from v2.1.281), with the built-in plugin on and the Project instructions setting not
// excluding it. Each miss is silent, so the doctor names them. `~/.claude/CLAUDE.md` does not count.
const AGENTS_MD_MIN = [2, 1, 281];
const AGENTS_MD_PLUGINS = ['cc-plugin-agents-md@builtin', 'agents-md@builtin'];

function claudeAgentsMdProblems({ repoRoot, home, version, userSettings = {} }) {
  const found = [];
  const homeClaude = path.resolve(home, '.claude');
  for (let dir = path.resolve(repoRoot); ; dir = path.dirname(dir)) {
    for (const rel of ['CLAUDE.md', 'CLAUDE.local.md', path.join('.claude', 'CLAUDE.md')]) {
      const file = path.join(dir, rel);
      if (path.dirname(file) === homeClaude) continue;
      if (fs.existsSync(file)) found.push({ file, local: rel === 'CLAUDE.local.md' });
    }
    if (path.dirname(dir) === dir) break;
  }
  const opts = AGENTS_MD_PLUGINS.map((id) => ((userSettings.pluginConfigs || {})[id] || {}).options).find(Boolean) || {};
  const problems = [];
  if (opts.instructionFiles !== 'claude-md-and-agents-md') {
    for (const f of found) {
      problems.push([
        `Claude Code: ${f.file} stops Claude from reading AGENTS.md for you`,
        f.local
          ? 'Delete it, or keep it and set Project instructions to claude-md-and-agents-md (type /config in Claude Code; in the desktop app: Settings > Claude Code).'
          : 'Move what it says into AGENTS.md and delete it, or set Project instructions to claude-md-and-agents-md (type /config in Claude Code; in the desktop app: Settings > Claude Code).',
      ]);
    }
  }
  if (['claude-md', 'managed-only'].includes(opts.instructionFiles)) {
    problems.push([`Claude Code: Project instructions is "${opts.instructionFiles}", so Claude never reads AGENTS.md`, 'Type /config in Claude Code (desktop app: Settings > Claude Code) and set Project instructions back to claude-md-or-agents-md (the default).']);
  }
  if (AGENTS_MD_PLUGINS.some((id) => (userSettings.enabledPlugins || {})[id] === false)) {
    problems.push(['Claude Code: the built-in plugin that reads AGENTS.md is disabled', 'Turn it back on with /plugin in Claude Code.']);
  }
  const old = versionBelow(version, AGENTS_MD_MIN);
  if (old) problems.push([`Claude Code ${old} does not read AGENTS.md in every session (v2.1.277 reads it; Bedrock and telemetry-off sessions need ${AGENTS_MD_MIN.join('.')})`, `Update Claude Code: claude update (desktop app: ${appUpdatePath()})`]);
  return problems;
}

// The x.y.z a version text names, when it is below `min`; null otherwise, and for a text naming no
// version (an unknown version is never guessed at).
function versionBelow(version, min) {
  const v = /(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  const at = v ? v.slice(1).findIndex((n, i) => Number(n) !== min[i]) : -1;
  return at !== -1 && Number(v[at + 1]) < min[at] ? v[0] : null;
}

// The orchestrate skill runs on Claude Code's Workflow tool: 2.1.296 or later, and not switched off by
// the disableWorkflows setting or CLAUDE_CODE_DISABLE_WORKFLOWS, in the environment or in a settings
// file's `env` block. (On a Pro plan, workflows also wait for Dynamic workflows in /config (desktop app: Settings > Claude Code), which no
// file shows.) `settings` is [[where, parsed settings], ...].
const WORKFLOWS_MIN = [2, 1, 296];
const switchedOn = (v) => /^(1|true|yes|on)$/i.test(String(v == null ? '' : v).trim());
function claudeWorkflowProblems({ version, settings = [], env = {} }) {
  const problems = [];
  const old = versionBelow(version, WORKFLOWS_MIN);
  if (old) problems.push([`Claude Code ${old} has no workflows, which orchestrated runs need (${WORKFLOWS_MIN.join('.')} or later)`, `Update Claude Code: claude update (desktop app: ${appUpdatePath()})`]);
  for (const [where, s] of settings) {
    if (s && s.disableWorkflows === true) problems.push([`Claude Code: workflows are switched off (${where}), so orchestrated runs cannot start`, `Remove "disableWorkflows": true from ${where}.`]);
    if (s && s.env && typeof s.env === 'object' && switchedOn(s.env.CLAUDE_CODE_DISABLE_WORKFLOWS)) {
      problems.push([`Claude Code: CLAUDE_CODE_DISABLE_WORKFLOWS is set in the env block of ${where}, so orchestrated runs cannot start`, `Remove CLAUDE_CODE_DISABLE_WORKFLOWS from the "env" block of ${where}.`]);
    }
  }
  if (switchedOn(env.CLAUDE_CODE_DISABLE_WORKFLOWS)) {
    problems.push(['Claude Code: CLAUDE_CODE_DISABLE_WORKFLOWS is set, so orchestrated runs cannot start', 'Remove it from your environment (your shell profile, or the env block of a settings file).']);
  }
  return problems;
}

// The context autopilot steers Claude Code's automatic compaction, so it can do nothing where that is
// off. A developer's own window (the env variable or /autocompact, saved per model) outranks the
// repo's; the autopilot follows it, which is worth a note, not a fix.
function claudeCompactionProblems({ userSettings = {}, localSettings = {}, env = {} }) {
  const todos = [];
  const notes = [];
  for (const [where, s] of [['~/.claude/settings.json', userSettings], ['.claude/settings.local.json', localSettings]]) {
    if (s && s.autoCompactEnabled === false) todos.push([`Claude Code: automatic compaction is off (${where}), so the context autopilot cannot run`, `Turn it back on: remove "autoCompactEnabled": false from ${where} (or switch Auto-compact on in /config; desktop app: Settings > Claude Code).`]);
  }
  if (env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) notes.push(`Claude Code: your CLAUDE_CODE_AUTO_COMPACT_WINDOW (${env.CLAUDE_CODE_AUTO_COMPACT_WINDOW}) replaces this repo's compaction window; the autopilot's range opens where Claude Code starts compacting.`);
  const perModel = Object.entries((userSettings && userSettings.modelSettings) || {}).filter(([, v]) => v && v.autoCompactWindow != null);
  if (perModel.length) notes.push(`Claude Code: your /autocompact window (${perModel.map(([m, v]) => `${m}: ${v.autoCompactWindow}`).join(', ')}) replaces this repo's for that model; the autopilot's range opens where Claude Code starts compacting.`);
  return { todos, notes };
}

// Two engines can run Claude Code on one machine: the terminal's (`claude --version`) and the desktop
// app's own self-updating copy, whose version the app passes in AI_AGENT ("claude-code_2-1-309_agent",
// measured 2026-10-30; "claude-code/2.1.309/..." in older builds). A note names both, and says where the
// app updates. Never a todo: nothing here is wrong, it is what to look at when the two differ (a guard
// or hook written for one engine's behaviour).
function engineVersion(text) {
  const m = /(\d+)[.-](\d+)[.-](\d+)/.exec(String(text || ''));
  return m ? m.slice(1).join('.') : null;
}
// AI_AGENT names Claude Code's engine only with its own prefix; another tool's value is never read
// as one.
const appEngineVersion = (env = {}) => (/^claude-code[_/]/.test(String(env.AI_AGENT || '')) ? engineVersion(env.AI_AGENT) : null);
// The engine this session runs on decides what it can do: the app's when AI_AGENT names one, else the
// terminal's.
const activeEngineVersion = (cliVersion, env = {}) => appEngineVersion(env) || cliVersion;
// The desktop app's own update menu: Claude on macOS, Help on Windows. On Linux the app does not
// update itself: new versions come with the system's package updates (code.claude.com/docs/en/desktop-linux).
const appUpdatePath = (platform = process.platform) => (platform === 'darwin' ? 'Claude > Check for Updates' : platform === 'linux' ? 'sudo apt update && sudo apt upgrade' : 'Help > Check for Updates');
function claudeEngineNotes({ cliVersion, env = {}, platform = process.platform }) {
  const cli = engineVersion(cliVersion);
  const app = appEngineVersion(env);
  const inApp = /desktop/i.test(String(env.CLAUDE_CODE_ENTRYPOINT || ''));
  const update = appUpdatePath(platform);
  const notes = [];
  if (cli && app && cli !== app) notes.push(`Claude Code: the terminal runs ${cli} and the desktop app's own engine ${app}; they update separately (terminal: claude update; desktop app: ${update}), so check both when a guard behaves differently in one.`);
  else if (cli && inApp && !app) notes.push(`Claude Code: the terminal's engine is ${cli}; this session runs in the desktop app, which has its own engine (${update}).`);
  else if (app && !cli) notes.push(`Claude Code: this session runs in the desktop app's engine ${app} (update it with ${update}); no terminal engine was found.`);
  return notes;
}

// The developer's own settings that override this repo's: the main session's model, a model forced on
// every helper, and a compaction window set outside repo.json. Notes, never fixes: the repo's agent
// files pin the helpers (scout and verifier sonnet, lead and reviewer opus) and repo.json
// claude.compaction sets the window, and the developer's own choice outranks both where Claude Code
// lets it: .claude/settings.local.json outranks the repo's .claude/settings.json, which outranks
// ~/.claude/settings.json, and a settings file's env value outranks the shell's. Since 2.1.251
// CLAUDE_CODE_SUBAGENT_MODEL is only a default (an agent file's model wins);
// CLAUDE_CODE_SUBAGENT_MODEL_FORCE (2.1.257+) puts every helper on it, or on the main session's model
// when it is unset.
function claudeOverrideNotes({ userSettings = {}, projectSettings = {}, localSettings = {}, env = {} }) {
  const notes = [];
  for (const [where, s] of [['~/.claude/settings.json', userSettings], ['.claude/settings.json', projectSettings], ['.claude/settings.local.json', localSettings]]) {
    if (s && typeof s.model === 'string' && s.model) notes.push(`Claude Code: ${where} sets model "${s.model}" for the main session; the helpers keep the model their agent file pins (scout and verifier sonnet, lead and reviewer opus).`);
    const e = (s && s.env) || {};
    if (e.ANTHROPIC_MODEL) notes.push(`Claude Code: ${where} sets ANTHROPIC_MODEL=${e.ANTHROPIC_MODEL}, which replaces the main session's model.`);
  }
  if (localSettings && localSettings.autoCompactWindow != null) notes.push(`Claude Code: .claude/settings.local.json sets autoCompactWindow ${localSettings.autoCompactWindow}, which replaces this repo's compaction window (repo.json claude.compaction, default start 550000); the autopilot's range opens where Claude Code starts compacting.`);
  if (env.ANTHROPIC_MODEL) notes.push(`Claude Code: your ANTHROPIC_MODEL (${env.ANTHROPIC_MODEL}) replaces the main session's model.`);
  // Each variable's effective value: the first source, highest first, that sets it.
  const sources = [['.claude/settings.local.json', localSettings], ['.claude/settings.json', projectSettings], ['~/.claude/settings.json', userSettings]].map(([where, s]) => [where, (s && s.env) || {}]).concat([['your environment', env || {}]]);
  const effective = (key) => {
    const hit = sources.find(([, e]) => e[key] !== undefined);
    return hit ? { where: hit[0], value: hit[1][key] } : {};
  };
  const force = effective('CLAUDE_CODE_SUBAGENT_MODEL_FORCE');
  const model = effective('CLAUDE_CODE_SUBAGENT_MODEL').value;
  if (switchedOn(force.value)) notes.push(`Claude Code: CLAUDE_CODE_SUBAGENT_MODEL_FORCE (${force.where}) puts every helper on ${model ? `CLAUDE_CODE_SUBAGENT_MODEL (${model})` : "the main session's model"}, which overrides the models their agent files pin.`);
  return notes;
}

// One session often works across sibling repos (a toolkit checkout beside the repos it serves, a
// worktree beside its checkout), and Claude Code asks before every file outside the working directory.
// `permissions.additionalDirectories` in ~/.claude/settings.json lets a folder in, so when no entry
// covers the folder holding this repo the doctor names it. A note, never a --fix: the agent offers
// the exact entry as one ready step and writes it only on the developer's yes, since it widens what
// Claude Code may reach without asking.
function claudeSiblingDirsNote({ repoRoot, home, userSettings = {} }) {
  const parent = path.dirname(path.resolve(repoRoot));
  const dirs = ((userSettings && userSettings.permissions) || {}).additionalDirectories;
  const covers = (d) => {
    const rel = path.relative(path.resolve(String(d).replace(/^~(?=$|[\\/])/, home)), parent);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  };
  if (Array.isArray(dirs) && dirs.some(covers)) return null;
  return `Claude Code: no permissions.additionalDirectories entry in ~/.claude/settings.json covers ${parent}, so a session here asks before it reads or edits a sibling repo ("outside the working directory"). The agent offers this entry as one ready step and, on the developer's yes, adds it itself (Claude Code's prompt before it edits ~/.claude/settings.json is that yes):\n          "permissions": { "additionalDirectories": [${JSON.stringify(parent)}] }`;
}

// The recommended setup for the main session in Claude Code: Sonnet, with Opus as its advisor (a
// stronger model it consults at key decisions), set in the developer's own ~/.claude/settings.json.
// A note, never a todo or a --fix: it is the developer's choice (it needs the Anthropic API, through a
// subscription or API billing, and every advisor call re-reads the session's whole transcript).
// `userSettings` is the parsed file ({} when the file is missing or empty, since nothing is set then),
// or null when it is not valid JSON: nothing is said then, since nothing was read.
function claudeAdvisorNote({ userSettings = null } = {}) {
  if (!userSettings || typeof userSettings !== 'object' || Array.isArray(userSettings) || userSettings.advisorModel) return null;
  return `Claude Code: ~/.claude/settings.json has no advisorModel. The toolkit recommends Sonnet with Opus as its advisor for the main session (the helpers inherit the advisor); to set it up, add these two settings to ~/.claude/settings.json (/advisor opus saves the same advisor setting; claude --advisor opus tries it for one session only):
          "model": "sonnet[1m]",
          "advisorModel": "opus"
          It works with an Anthropic subscription or API billing (not Bedrock) and needs Claude Code 2.1.260 or later in the desktop app; each advisor call re-reads the session's whole transcript, so it costs more on very long sessions.`;
}

// The repos beside this one that agent-tooling serves (a folder holding .agent-tooling/repo.json): the
// ones an orchestrated run from here can reach. A run worktree (<repo>/agent-worktrees/<run>-<task>)
// has none: the folders beside it are the run's other worktrees, each a copy of the same repo, and the
// main checkout's doctor covers the real siblings.
const RUN_WORKTREES = 'agent-worktrees';
function siblingRepos(repoRoot) {
  const self = path.resolve(repoRoot);
  const parent = path.dirname(self);
  if (path.basename(parent) === RUN_WORKTREES) return [];
  try {
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(parent, d.name))
      .filter((d) => d !== self && fs.existsSync(path.join(d, '.agent-tooling', 'repo.json')));
  } catch {
    return [];
  }
}

// A run under Grok works in every repo it touches, so each must be trusted and on a path Grok loads
// hooks from (this repo's own checks come first; `siblings` are the others). Run worktrees go to
// <repo>\agent-worktrees\<run>-<task>, so on Windows a long repo path leaves little room for the name.
const WORKTREE_NAME_ROOM = 40;
function grokRepoProblems({ self, siblings = [], toml, platform = process.platform }) {
  const todos = [];
  const notes = [];
  const untrusted = siblings.filter((r) => !grokTrusts(toml, r));
  if (untrusted.length) {
    todos.push([`Grok: ${untrusted.join(', ')} ${untrusted.length > 1 ? 'are' : 'is'} not trusted, so a Grok run that reaches ${untrusted.length > 1 ? 'them' : 'it'} has no guards there`, 'In each, run once:\n  grok --trust inspect\nand check that it reports "Project trusted: yes".']);
  }
  const long = siblings.filter((r) => grokPathTooLong(r, platform));
  if (long.length) {
    todos.push([`Grok: ${long.join(', ')} ${long.length > 1 ? 'have paths' : 'has a path'} of ${GROK_HOOK_PATH_LIMIT} characters or more, where Grok on Windows loads no project hooks`, 'Clone it to a shorter path (for example C:\\src\\<repo>), then trust it there.']);
  }
  if (platform === 'win32') {
    const tight = [self, ...siblings].filter((r) => r && GROK_HOOK_PATH_LIMIT - path.win32.join(path.win32.resolve(String(r)), 'agent-worktrees', '\\').length < WORKTREE_NAME_ROOM);
    if (tight.length) notes.push(`Grok: run worktrees under ${tight.join(', ')} leave fewer than ${WORKTREE_NAME_ROOM} characters for <run>-<task> before Grok's ${GROK_HOOK_PATH_LIMIT}-character limit; keep run and task names short there.`);
  }
  return { todos, notes };
}

// Cursor marks its agents' commits and PRs as its own while Attribution is on: a `Co-authored-by: Cursor`
// trailer, which breaks the no-AI-attribution rule, and the merge guard refuses every commit that
// carries one. `cli` is ~/.cursor/cli-config.json parsed (undefined: no CLI; null: unreadable); `ide`
// is { commits, prs } from Cursor's settings store (undefined: no IDE; null: unreadable). A value
// that is not explicitly false is on, as Cursor's own default is.
function cursorAttributionProblems({ cli, ide }) {
  const todos = [];
  const notes = [];
  const admin = ', unless your Cursor team admin turned attribution off';
  if (ide === null) notes.push("Cursor: its settings store could not be read, so check by hand that Commit Attribution and PR Attribution are off (Cursor Settings, Attribution).");
  else if (ide && !(String(ide.commits).trim() === 'false' && String(ide.prs).trim() === 'false')) {
    todos.push(['Cursor: Commit Attribution or PR Attribution is on, so Cursor adds a Cursor co-author to commits and PRs, and the merge guard refuses them', `In Cursor Settings, under Attribution, switch off Commit Attribution and PR Attribution${admin}.`]);
  }
  if (cli === null) notes.push('Cursor CLI: ~/.cursor/cli-config.json is not valid JSON, so its attribution was not checked.');
  else if (cli) {
    const a = (typeof cli === 'object' && cli.attribution) || {};
    if (!(a.attributeCommitsToAgent === false && a.attributePRsToAgent === false)) {
      todos.push(['Cursor CLI: attribution is on, so the CLI adds a Cursor co-author to commits and PRs, and the merge guard refuses them', `Set this in ~/.cursor/cli-config.json${admin}:\n  "attribution": { "attributeCommitsToAgent": false, "attributePRsToAgent": false }`]);
    }
  }
  return { todos, notes };
}

// Cursor's settings store, under the given home folder (the developer's own environment is read only
// when that is the real home, so a test never reaches the machine's store).
function cursorStateDb(home, platform = process.platform) {
  const env = path.resolve(home) === path.resolve(os.homedir()) ? process.env : {};
  const base = platform === 'win32' ? env.APPDATA || path.join(home, 'AppData', 'Roaming') : platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, 'Cursor', 'User', 'globalStorage', 'state.vscdb');
}

// The IDE's two attribution toggles, read-only, as text ('true' or 'false'; a missing row is
// undefined, which means on). Null on any error: no node:sqlite (before Node 22.13), a locked or
// unreadable store. Never writes.
const ATTRIBUTION_KEYS = { commits: 'cursor/attributeCommitsToAgent', prs: 'cursor/attributePRsToAgent' };
function readCursorIdeAttribution(dbFile) {
  let db = null;
  try {
    // node:sqlite announces itself as experimental on Node 22; that warning means nothing to the developer.
    const emit = process.emitWarning;
    process.emitWarning = (w, ...rest) => ((typeof rest[0] === 'string' ? rest[0] : rest[0] && rest[0].type) === 'ExperimentalWarning' ? undefined : emit.call(process, w, ...rest));
    let sqlite;
    try {
      sqlite = require('node:sqlite');
    } finally {
      process.emitWarning = emit;
    }
    db = new sqlite.DatabaseSync(dbFile, { readOnly: true });
    const rows = db.prepare('SELECT key, CAST(value AS TEXT) AS v FROM ItemTable WHERE key IN (?, ?)').all(ATTRIBUTION_KEYS.commits, ATTRIBUTION_KEYS.prs);
    const get = (key) => {
      const row = rows.find((x) => x.key === key);
      return row ? String(row.v).trim() : undefined;
    };
    return { commits: get(ATTRIBUTION_KEYS.commits), prs: get(ATTRIBUTION_KEYS.prs) };
  } catch {
    return null;
  } finally {
    try {
      if (db) db.close();
    } catch {}
  }
}

// jira.js reads the developer's Atlassian credentials from this file under the home folder, and from
// nowhere else. The doctor checks it as jira.js will, by reading it itself (it never loads jira.js),
// and every problem is fixed text: nothing from the file is ever printed, since it holds the token.
const JIRA_CREDENTIALS = path.join('.agent-tooling', 'credentials', 'jira.json');
const JIRA_TOKEN_URL = 'https://id.atlassian.com/manage-profile/security/api-tokens';
const JIRA_SITE = /^https:\/\/[a-z0-9][a-z0-9-]*\.atlassian\.net\/?$/i;

// What stops jira.js from using the file: [] when nothing does. `text` is its content (null: there is
// no file), `readError` a failed read's code, `mode` its permission bits, and `repoSite` whether
// repo.json sets jira.site (then the file may leave "site" out).
function jiraCredentialsProblems({ text, readError = null, mode = 0o600, platform = process.platform, repoSite = false }) {
  if (readError) return [`it could not be read (${readError})`];
  if (text === null || text === undefined) return ['it does not exist'];
  const problems = [];
  if (platform !== 'win32' && mode & 0o077) problems.push('other users can read it');
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [...problems, 'it is not valid JSON'];
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [...problems, 'it is not one JSON object'];
  if (Object.keys(data).some((k) => !['email', 'token', 'site'].includes(k))) problems.push('it holds keys other than email, token and site');
  if (typeof data.email !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(data.email)) problems.push('"email" is not your Atlassian account email');
  if (typeof data.token !== 'string' || !data.token.trim()) problems.push('"token" is empty');
  if (data.site !== undefined && !(typeof data.site === 'string' && JIRA_SITE.test(data.site))) problems.push('"site" is not https://<name>.atlassian.net');
  if (data.site === undefined && !repoSite) problems.push('"site" is missing, and repo.json sets no jira.site');
  return problems;
}

// How to set the file up, every step done by the developer: no agent reads or writes that folder.
function jiraCredentialsHowTo(file) {
  return [
    `1. Create an API token: ${JIRA_TOKEN_URL}`,
    `2. Yourself, in your own terminal or editor (never through an agent: the guards keep agents out of that folder), write ${file} holding one JSON object:`,
    '     { "email": "<your Atlassian account email>", "token": "<the API token>", "site": "https://<name>.atlassian.net" }',
    '   ("site" may be left out when repo.json sets jira.site.) Never paste the token into a chat.',
    `3. On macOS and Linux, make it yours alone: chmod 600 ${file}`,
    '4. Run node .agent-tooling/sync.js doctor again.',
  ].join('\n');
}

// The guards trust a commit only when its author email, or the login in a GitHub noreply address, is
// one of the developer's ids (lib/merged.js: the gh login, user.email and agent.identity). The doctor
// reads the developer's own recent commits the same way and returns each author email the guards would
// not know, lower-cased. Co-author trailers are left out: those name other people.
function identityFindings({ commits, ids, merged }) {
  const out = new Set();
  for (const c of commits) if (merged.strangers([{ email: c.email, name: c.name, body: '' }], ids).size) out.add(c.email.trim().toLowerCase());
  return [...out];
}

// worktree.js takes a run's style from `git config agent.branchStyle` (working when unset) and refuses
// any other value. Agents never ask about the style: this setting decides.
function branchStyleLine(value) {
  const v = String(value || '').trim();
  if (!v) return ['note', 'git: agent.branchStyle is not set, so runs use the working style: each task in its own worktree, all merged into one combined branch with one PR. For a branch and a PR per task instead: git config --global agent.branchStyle per-task'];
  if (v === 'working' || v === 'per-task') return ['ok', `git: agent.branchStyle is ${v}`];
  return ['todo', `git: agent.branchStyle is "${v}", which worktree.js refuses`, 'Set it to working or per-task, for example:\n  git config --global agent.branchStyle working'];
}

// The hooks hold a reply or remind only for the features listed in the global `agent.features`
// (.claude/hooks/lib/features.js); unset, none do. The safety guards run whatever it says.
function featuresLine(value) {
  const v = String(value || '').trim();
  if (!v) return ['note', 'git: agent.features is not set, so no tooling feature is on (the safety guards still run). Your agent shows the checklist at its first reply, or say "change my tooling features"; to set it yourself: git config --global agent.features <keys, comma-separated> (or all, or none)'];
  return ['ok', `git: agent.features is ${v}`];
}

// Personal preferences (working days and hours, how replies should read) live in each person's own
// instructions, never in a repo's shared files: ~/.claude/CLAUDE.md for Claude Code (which does not
// stop AGENTS.md being read), Cursor's User Rules, Grok's user instructions. The doctor only says
// whether the Claude Code file exists; it never writes it.
function personalSettingsLine(home) {
  return fs.existsSync(path.join(home, '.claude', 'CLAUDE.md'))
    ? ['ok', 'Claude Code: your personal preferences file ~/.claude/CLAUDE.md exists']
    : ['note', 'Claude Code: no ~/.claude/CLAUDE.md. Your own preferences (working days and hours, how replies should read) go there, never in a repo file; Cursor keeps them in User Rules, Grok in its user instructions.'];
}

// What repo.json leaves to defaults that changes what an agent does: the Jira create guard asks for a
// task or story while no epics are listed, the jira skill cannot put a new task in the active sprint
// without the sprint field, and whether a merge into production is a production deploy.
function repoConfigNotes(cfg) {
  const notes = [];
  const jira = cfg && cfg.jira;
  if (jira && typeof jira === 'object') {
    if (!Array.isArray(jira.epics) || !jira.epics.length) notes.push('Jira: repo.json lists no jira.epics, so every task or story an agent creates asks first (the create guard cannot check its epic). List them as [{ "key": "ABC-1", "name": "Platform" }, ...].');
    if (!jira.sprintField) notes.push('Jira: repo.json sets no jira.sprintField, so the create guard asks before every task or story (it cannot see a sprint). Set it to the sprint field\'s id, for example "customfield_10020".');
  }
  const b = (cfg && cfg.branches) || {};
  notes.push(
    b.productionDeploysOnMerge === true
      ? `git: a merge into ${b.production || 'the production branch'} deploys production (branches.productionDeploysOnMerge is true), so an agent's merge there asks once.`
      : `git: repo.json says a merge into ${b.production || 'the production branch'} deploys nothing, so an agent merges there without asking once it is ready; if the merge itself deploys production, set branches.productionDeploysOnMerge to true (a build on merge that a separate dispatch promotes stays false).`,
  );
  return notes;
}

// Git on Windows cannot remove a path longer than 260 characters unless core.longpaths is on: a run
// worktree with deep node_modules then stays behind ("Filename too long"), still locked to its run.
function longPathsProblem(value, platform = process.platform) {
  if (platform !== 'win32' || /^(true|yes|on|1)$/i.test(String(value || '').trim())) return null;
  return ['git: core.longpaths is off, so git cannot remove a run worktree with deep paths (node_modules): it stays behind, locked to its run', 'Run once, then remove such a worktree again (worktree.js sweep):\n  git config --global core.longpaths true'];
}

// The repo reaches AWS when it has EC2 targets or keeps a secret in AWS (repo.json `secrets`): only
// then does the AWS login matter.
function needsAwsLogin(cfg) {
  const ec2 = Boolean(cfg && cfg.ec2 && cfg.ec2.targets && Object.keys(cfg.ec2.targets).length);
  return ec2 || (Array.isArray(cfg && cfg.secrets) && cfg.secrets.some((s) => s && /\baws\b/i.test(String(s.store))));
}

// The AWS region repo.json names: ec2.region, else the first one an AWS secret's store mentions.
// Only a region-shaped value: on Windows the login check runs it through the shell, so a region such
// as "x & calc" would run a command; anything else reads as no region.
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
function awsRegion(cfg) {
  const named = cfg && cfg.ec2 && cfg.ec2.region;
  if (typeof named === 'string' && AWS_REGION.test(named)) return named;
  return (((cfg && cfg.secrets) || []).map((s) => /\b[a-z]{2}(?:-[a-z]+)+-\d\b/.exec(String(s && s.store))).find(Boolean) || [])[0];
}

// The AWS CLI as ssm-run.js resolves it (AGENT_TOOLING_AWS_CLI, else `aws` on the PATH), and its
// answer to `aws sts get-caller-identity` in repo.json's region. On Windows it runs through the shell,
// which also launches a pip-installed aws.cmd (execFileSync cannot); a CLI path holding a shell
// character is not run at all.
function awsLogin(cfg, { env = process.env, platform = process.platform, run = tryRun, exists = fs.existsSync, cwd } = {}) {
  const cli = env.AGENT_TOOLING_AWS_CLI || 'aws';
  const win = platform === 'win32';
  if (win && /["%&|<>^!]/.test(cli)) return { installed: false, identity: null };
  const installed = /[\\/]/.test(cli) ? exists(cli) : Boolean(run(win ? 'where' : 'which', [cli], cwd));
  if (!installed) return { installed, identity: null };
  const region = awsRegion(cfg);
  const args = ['sts', 'get-caller-identity', '--output', 'json', ...(region ? ['--region', region] : [])];
  return { installed, identity: run(win ? `"${cli}"` : cli, args, cwd, { shell: win, timeout: 10000 }) };
}

// `aws sts get-caller-identity` answered (`identity`), or not: a missing CLI, or a login missing or
// expired. The fix in the words ssm-run.js uses, with the region repo.json names.
function awsLoginProblem(cfg, { installed, identity }) {
  if (!needsAwsLogin(cfg) || identity) return null;
  const named = awsRegion(cfg);
  const hint = `Run \`aws sso login\` (${named ? `region ${named}; ` : ''}first time: \`aws configure sso\`), then check with \`aws sts get-caller-identity\`.`;
  return installed ? ['AWS login missing or expired, so the EC2 targets and AWS secrets in repo.json cannot be reached', hint] : ['AWS CLI not found, so the EC2 targets and AWS secrets in repo.json cannot be reached', `Install AWS CLI v2, then: ${hint}`];
}

// A lock file with nothing installed beside it: every check and script would fail on it.
function installsProblem(root, exists = fs.existsSync) {
  if (!exists(path.join(root, 'package-lock.json')) || exists(path.join(root, 'node_modules'))) return null;
  return ['dependencies not installed (package-lock.json, but no node_modules)', 'Run from the repo root: npm ci'];
}

// The scout's or verifier's pinned lines behind the toolkit's pins, each one check.js fixAgentPins
// sets (model, effort, and the scout's tools and readonly), as [what, how] (check's own words).
const PIN_PROBLEM = /: needs "(effort|readonly):|: a read-only agent may only use |: frontmatter lacks "tools"$/;
function pinnedAgentProblems(repoRoot) {
  const { agentProblems } = require('./check.js');
  const out = [];
  for (const name of ['scout', 'verifier']) {
    const rel = `.claude/agents/${name}.md`;
    const text = readText(path.join(repoRoot, rel));
    for (const prob of text ? agentProblems(rel, text) : []) {
      if (prob.includes('needs "model:')) out.push([`${rel}: its model line is behind what the toolkit pins`, prob.slice(prob.indexOf('One-line fix'))]);
      // fixAgentPins adds the tools line only to the scout.
      else if (PIN_PROBLEM.test(prob) && (name === 'scout' || !prob.endsWith('lacks "tools"'))) out.push([prob, `Set that line in ${rel} to the toolkit's pin, then run node .agent-tooling/sync.js render.`]);
    }
  }
  return out;
}

// --fix for them: the pinned lines (check.js fixAgentPins), then a render so the Cursor and Grok
// copies follow, always with the repo's own vendored generator (its render.js and check.js, never
// those of the checkout running the doctor): a newer toolkit checkout would render files the repo's
// lock does not match. The render rewrites every managed block too, so it does not run when one holds
// text git does not (changed by hand since the last commit). The check comes after the pinned lines:
// the plan cannot be made while they are missing. -> { ok, fixed, error }
function fixPinnedAgents(ctx, repoRoot) {
  const fixedFiles = [];
  try {
    const render = vendoredLib(repoRoot, 'render.js', ['toolContext', 'plan', 'blockFiles', 'renderInPlace']);
    // An older vendored copy fills no array, and only returns the files it wrote.
    const changed = vendoredLib(repoRoot, 'check.js', ['fixAgentPins']).fixAgentPins(repoRoot, fixedFiles);
    for (const rel of changed) if (!fixedFiles.includes(rel)) fixedFiles.push(rel);
    const vctx = render.toolContext(path.join(repoRoot, '.agent-tooling'));
    const { gitHolds } = require('./install.js');
    const lose = render
      .blockFiles(repoRoot, render.plan(vctx, repoRoot).blocks)
      .filter((f) => toLF(readText(path.join(repoRoot, f.path)) || '') !== toLF(f.content) && !gitHolds(repoRoot, f.path))
      .map((f) => f.path);
    if (lose.length) throw new Error(`the render would replace text in the Marshal blocks of ${lose.join(', ')} that git does not hold. Commit it first, or move text of the repo's own outside those blocks`);
    render.renderInPlace(vctx, repoRoot);
    return { ok: true, fixed: fixedFiles };
  } catch (e) {
    // The pinned lines may be set already, and a later --fix would see nothing to do: say what is left.
    return { ok: false, fixed: fixedFiles, error: fixedFiles.length ? `${e.message}. ${fixedFiles.join(', ')} already ${fixedFiles.length > 1 ? 'have' : 'has'} the pinned lines: once that is fixed, run node .agent-tooling/sync.js render` : e.message };
  }
}

// A module of the repo's vendored generator (.agent-tooling/lib/), holding every function in `names`;
// it throws, naming what is missing, rather than fall back to this checkout's.
function vendoredLib(repoRoot, file, names) {
  const rel = `.agent-tooling/lib/${file}`;
  const mod = fs.existsSync(path.join(repoRoot, rel)) ? require(path.join(repoRoot, rel)) : {};
  const missing = names.filter((n) => typeof mod[n] !== 'function');
  if (missing.length) throw new Error(`${rel} has no ${missing.join(', ')}: the repo's toolkit copy is older than doctor --fix, so do the step above by hand, or update the repo's toolkit first`);
  return mod;
}

// A guard library, loaded the way render.js loads assets: from the upstream checkout, or (vendored)
// the repo's installed copy. Null when it is not there.
function assetModule(ctx, repoRoot, rel) {
  const file = path.join(ctx && ctx.upstream ? ctx.assetsDir : repoRoot, rel);
  return fs.existsSync(file) ? require(file) : null;
}

function doctor(ctx, repoRoot, opts = {}) {
  const lines = doctorLines(ctx, repoRoot, opts);
  lines.push(...summary(lines, opts.fix));
  return lines;
}

// The closing line: what is left, and what --fix would do of it.
function summary(lines, fix) {
  const todos = lines.filter((l) => l.startsWith('  TODO')).length;
  const fixable = lines.filter((l) => l.startsWith('  TODO') && l.includes(FIXABLE)).length;
  const fixed = lines.filter((l) => l.startsWith('  fixed')).length;
  const out = [''];
  if (fixed) out.push(`  Fixed ${fixed} thing${fixed > 1 ? 's' : ''} on its own.`);
  if (!todos) out.push('  Nothing left to do here.');
  else {
    const canFix = fixable === todos ? (todos > 1 ? `The doctor can do all ${todos} itself` : 'The doctor can do it itself') : `The doctor can do ${fixable} of them itself`;
    out.push(`  ${todos} TODO${todos > 1 ? 's' : ''} left: do each one's step above, then run the doctor again.${!fix && fixable ? ` ${canFix}: run it again with --fix.` : ''}`);
  }
  return out;
}

// Marks a TODO that --fix does by itself.
const FIXABLE = '(doctor --fix does this)';

function doctorLines(ctx, repoRoot, { fix = false, home = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const lines = [];
  const ok = (s) => lines.push(`  ok    ${s}`);
  const fixed = (s) => lines.push(`  fixed ${s}`);
  const todo = (s, how) => lines.push(`  TODO  ${s}\n        ${how.split('\n').join('\n        ')}`);

  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 18) ok(`node ${process.versions.node}`);
  else todo(`node ${process.versions.node} is too old`, 'Install Node 18 or newer.');

  // A Claude Code cloud session is only a helper the laptop starts: it needs its git identity and its
  // installs, and nothing of a laptop's Grok, Cursor, Jira-credentials or AWS-login setup, which would only
  // raise false alarms there.
  if (env.CLAUDE_CODE_REMOTE === 'true') {
    const email = String(tryRun('git', ['config', 'user.email'], repoRoot) || '');
    if (email && !/@anthropic\.com$/i.test(email)) ok(`Cloud: commits are authored as ${email}`);
    else todo("Cloud: git would commit as Anthropic's noreply address, which the merge guard refuses", "Add AGENT_TOOLING_GIT_NAME and AGENT_TOOLING_GIT_EMAIL to this cloud environment's variables (claude.ai/code, the environment's settings), then start a new session.");
    const installs = installsProblem(repoRoot);
    if (installs) todo(...installs);
    else if (fs.existsSync(path.join(repoRoot, 'package-lock.json'))) ok('npm: dependencies are installed');
    lines.push('  note  Cloud: this is a helper the laptop session started; Jira, chat, email, the servers and merges stay on the laptop, so they are not checked here (run the doctor there)');
    return lines;
  }

  // Claude Code: AGENTS.md is the only instruction file, so everything that silently stops it loading.
  // An npm install on Windows is a claude.cmd shim, which Node spawns only through a shell (the
  // command line is fixed, so that is safe).
  const claudeVersion = tryRun('claude', ['--version'], repoRoot, { shell: process.platform === 'win32' });
  let userSettings = {};
  let userSettingsRead = false;
  try {
    const userText = readText(path.join(home, '.claude', 'settings.json'));
    userSettings = JSON.parse(userText || '{}') || {};
    userSettingsRead = true;
  } catch {
    lines.push('  note  Claude Code: ~/.claude/settings.json is not valid JSON, so its Project instructions setting was not checked.');
  }
  if (claudeVersion || fs.existsSync(path.join(home, '.claude'))) {
    const engine = activeEngineVersion(claudeVersion, env);
    const problems = claudeAgentsMdProblems({ repoRoot, home, version: engine, userSettings });
    for (const [what, how] of problems) todo(what, how);
    if (!problems.length) ok(`Claude Code${engine ? ` ${engine.split(/\s/)[0]}` : ''}: reads AGENTS.md here`);
    const personal = personalSettingsLine(home);
    if (personal[0] === 'ok') ok(personal[1]);
    else lines.push(`  note  ${personal[1]}`);
    let localSettings = {};
    try {
      localSettings = JSON.parse(readText(path.join(repoRoot, '.claude', 'settings.local.json')) || '{}') || {};
    } catch {}
    const compaction = claudeCompactionProblems({ userSettings, localSettings, env });
    for (const [what, how] of compaction.todos) todo(what, how);
    for (const n of compaction.notes) lines.push(`  note  ${n}`);
    if (!compaction.todos.length) ok('Claude Code: automatic compaction is on, so the context autopilot can run');
    let projectSettings = {};
    try {
      projectSettings = JSON.parse(readText(path.join(repoRoot, '.claude', 'settings.json')) || '{}') || {};
    } catch {}
    const settings = [['~/.claude/settings.json', userSettings], ['.claude/settings.json', projectSettings], ['.claude/settings.local.json', localSettings]];
    const workflows = claudeWorkflowProblems({ version: engine, settings, env });
    for (const [what, how] of workflows) todo(what, how);
    if (!workflows.length) ok('Claude Code: workflows are on, so orchestrated runs can start (on a Pro plan, also switch on Dynamic workflows in /config; desktop app: Settings > Claude Code)');
    for (const n of claudeEngineNotes({ cliVersion: claudeVersion, env })) lines.push(`  note  ${n}`);
    for (const n of claudeOverrideNotes({ userSettings, projectSettings, localSettings, env })) lines.push(`  note  ${n}`);
    const siblings = claudeSiblingDirsNote({ repoRoot, home, userSettings });
    if (siblings) lines.push(`  note  ${siblings}`);
    const advisor = claudeAdvisorNote({ userSettings: userSettingsRead ? userSettings : null });
    if (advisor) lines.push(`  note  ${advisor}`);
  }
  // A hand-owned scout or verifier still on an older model than the toolkit pins (a re-sync never
  // rewrites it), whichever tools this machine has: check fails on it in CI either way. --fix sets
  // the two pinned lines and renders, the fix check names.
  for (const [what, how] of pinnedAgentProblems(repoRoot)) {
    if (!fix) {
      todo(what, `${how} ${FIXABLE}`);
      continue;
    }
    const result = fixPinnedAgents(ctx, repoRoot);
    if (result.ok) fixed(`${result.fixed.join(', ')}: set the pinned lines (model, effort; the scout's tools and readonly) to the toolkit's pins, and rendered. These are repo files: commit them in a pull request.`);
    else todo(what, `${how}\n(--fix could not: ${result.error})`);
    break;
  }

  // Grok: the folder must be trusted, or Grok loads NO project hooks, instructions or skills, silently.
  const trusted = readText(path.join(home, '.grok', 'trusted_folders.toml'));
  const grokOnPath = tryRun(process.platform === 'win32' ? 'where' : 'which', ['grok']);
  if (!grokOnPath && trusted === null) ok('Grok Build not installed (nothing to set up)');
  else {
    if (grokTrusts(trusted, repoRoot)) ok('Grok: this folder is trusted');
    else todo('Grok: this folder is not trusted, so Grok silently runs none of its hooks', `In ${repoRoot}, run once:\n  grok --trust inspect\nand check that it reports "Project trusted: yes".`);
    if (grokPathTooLong(repoRoot)) {
      todo(
        `Grok: this folder's path is ${path.win32.resolve(repoRoot).length} characters, and Grok on Windows loads no project hooks from a path of ${GROK_HOOK_PATH_LIMIT} or more`,
        'Clone the repo to a shorter path (for example C:\\src\\<repo>), then trust it there. "grok inspect" should list the hooks.',
      );
    }
    const gcfg = readText(path.join(home, '.grok', 'config.toml')) || '';
    if (/\[claude_compat\][^[]*imported\s*=\s*true/.test(gcfg)) {
      lines.push('  note  Grok: [claude_compat] imported = true is set, so Grok ignores .claude/ hooks and permissions. This repo also ships native .grok/ files, so the guards still load; never rely on the .claude/ copies under Grok.');
    }
    const others = grokRepoProblems({ self: repoRoot, siblings: siblingRepos(repoRoot), toml: trusted, platform: process.platform });
    for (const [what, how] of others.todos) todo(what, how);
    for (const n of others.notes) lines.push(`  note  ${n}`);
    if (!grokAgentMessagesOn(gcfg, env)) {
      lines.push('  note  Grok: subagent messages are off. Orchestrated runs do not need them (the coordinator waits with get_command_or_subagent_output and continues a child with resume_from); to message a running child yourself, add to ~/.grok/config.toml:\n          [features]\n          active_agent_messages = true');
    }
  }

  // Cursor: some releases read the MCP allowlist only from the home file.
  const cursorHome = path.join(home, '.cursor');
  if (fs.existsSync(cursorHome)) {
    let repoPerm = {};
    try {
      repoPerm = JSON.parse(readText(path.join(repoRoot, '.cursor', 'permissions.json')) || '{}');
    } catch {
      todo("Cursor: this repo's .cursor/permissions.json is not valid JSON", 'It is generated: run node .agent-tooling/sync.js render, and check that node .agent-tooling/sync.js check passes.');
    }
    // Only read-only tools go into the HOME file: it applies to every workspace, including ones
    // with no SQL guard or Jira create guard, so the tools that carry SQL (execute_sql, apply_migration,
    // create_notebook) and the Jira writes stay repo-scoped.
    const wanted = (repoPerm.mcpAllowlist || []).filter((e) => !/:(execute_sql|apply_migration|create_notebook|createJiraIssue|editJiraIssue|transitionJiraIssue|addCommentToJiraIssue|addOrEditJiraIssueComment)$/.test(e));
    const homeFile = path.join(cursorHome, 'permissions.json');
    let homePerm = {};
    try {
      homePerm = JSON.parse(readText(homeFile) || '{}');
    } catch {
      homePerm = null;
    }
    if (homePerm === null) todo('Cursor: ~/.cursor/permissions.json is not valid JSON', 'Fix or remove it; the doctor will not touch a file it cannot parse.');
    else {
      const have = new Set(homePerm.mcpAllowlist || []);
      const missing = wanted.filter((e) => !have.has(e));
      if (!missing.length) ok('Cursor: the read-only MCP tools are in your ~/.cursor/permissions.json');
      else if (fix) {
        homePerm.mcpAllowlist = [...(homePerm.mcpAllowlist || []), ...missing];
        fs.writeFileSync(homeFile, `${JSON.stringify(homePerm, null, 2)}\n`);
        fixed(`Cursor: added ${missing.length} read-only MCP tools to ~/.cursor/permissions.json`);
      } else todo(`Cursor: ${missing.length} read-only MCP tools are not in ~/.cursor/permissions.json, so Cursor will ask for each`, `Re-run with --fix to add them (it only adds; nothing is removed). ${FIXABLE}`);
    }
    // Attribution: read only, and --fix leaves it alone (it is the developer's own setting).
    let cli;
    const cliText = readText(path.join(cursorHome, 'cli-config.json'));
    if (cliText !== null) {
      try {
        cli = JSON.parse(cliText) || {};
      } catch {
        cli = null;
      }
    }
    const dbFile = cursorStateDb(home);
    const hasIde = fs.existsSync(dbFile);
    const attribution = cursorAttributionProblems({ cli, ide: hasIde ? readCursorIdeAttribution(dbFile) : undefined });
    for (const [what, how] of attribution.todos) todo(what, how);
    for (const n of attribution.notes) lines.push(`  note  ${n}`);
    if (!attribution.todos.length && !attribution.notes.length && (cli || hasIde)) ok('Cursor: commit and PR attribution are off');
  }

  // Jira: jira.js deletes with the developer's own credentials, from one file in their home folder.
  let repoCfg = {};
  try {
    repoCfg = JSON.parse(readText(path.join(repoRoot, '.agent-tooling', 'repo.json')) || '{}') || {};
  } catch {}
  if (repoCfg.jira || fs.existsSync(path.join(repoRoot, '.claude', 'scripts', 'jira.js'))) {
    const file = path.join(home, JIRA_CREDENTIALS);
    const read = { text: null, readError: null, mode: 0o600 };
    try {
      read.text = fs.readFileSync(file, 'utf8');
      read.mode = fs.statSync(file).mode;
    } catch (e) {
      if (!e || e.code !== 'ENOENT') read.readError = (e && e.code) || 'error';
    }
    const problems = jiraCredentialsProblems({ ...read, repoSite: Boolean(repoCfg.jira && repoCfg.jira.site) });
    if (!problems.length) ok(`Jira: ${file} is set up for jira.js deletes`);
    else todo(`Jira: jira.js cannot use ${file}: ${problems.join('; ')}`, jiraCredentialsHowTo(file));
  }
  for (const n of repoConfigNotes(repoCfg)) lines.push(`  note  ${n}`);

  // Installed dependencies, and the AWS login when the repo reaches AWS: each a TODO with its fix.
  const installs = installsProblem(repoRoot);
  if (installs) todo(...installs);
  else if (fs.existsSync(path.join(repoRoot, 'package-lock.json'))) ok('npm: dependencies are installed');
  if (needsAwsLogin(repoCfg)) {
    const aws = awsLoginProblem(repoCfg, awsLogin(repoCfg, { cwd: repoRoot }));
    if (aws) todo(...aws);
    else ok('AWS: logged in');
  }

  // Merge-guard identity: the guards know the developer by the gh login, user.email and
  // agent.identity, and trust a commit only when its author email is one of those.
  const tryGit = (args) => tryRun('git', args, repoRoot);
  const ghInstalled = Boolean(tryRun(process.platform === 'win32' ? 'where' : 'which', ['gh'], repoRoot));
  const login = ghInstalled ? tryRun('gh', ['api', 'user', '--jq', '.login'], repoRoot) : null;
  if (!ghInstalled) lines.push('  note  gh is not installed here; the merge guard will ask instead of checking authorship.');
  else if (!login) lines.push('  note  gh could not name your GitHub login (not logged in, or GitHub unreachable); the merge guard will ask instead of checking authorship.');
  const merged = assetModule(ctx, repoRoot, path.join('.claude', 'hooks', 'lib', 'merged.js'));
  if (!merged) lines.push('  note  git: .claude/hooks/lib/merged.js is not installed here, so the commit identity the merge guard reads was not checked.');
  else {
    const ids = merged.sessionIds(tryGit, login);
    const name = tryGit(['config', 'user.name']);
    if (!ids.size) lines.push('  note  git: no gh login and no user.email, so the merge guard cannot recognise any commit as yours. Set your email: git config --global user.email <your email>');
    else {
      // The developer's own recent commits, by exact author name; only their author emails are read.
      const log = name ? tryGit(['log', '--all', '-n', '300', '-F', `--author=${name}`, '--format=%ae%x1f%an%x1e']) : null;
      const unknown = identityFindings({ commits: merged.parseLog(log || '').filter((c) => c.name === name), ids, merged });
      if (unknown.length) {
        todo(
          `git: your recent commits as ${name} carry ${unknown.join(', ')}, which the merge guard does not know as yours`,
          `Only for an address that is yours (the guards then trust every commit it authors), run once:\n${unknown.map((e) => `  git config --global --add agent.identity ${e}`).join('\n')}`,
        );
      } else ok(`git: merge-guard identity ${[...ids].join(', ')}`);
    }
  }
  const style = branchStyleLine(tryGit(['config', 'agent.branchStyle']));
  if (style[0] === 'ok') ok(style[1]);
  else if (style[0] === 'note') lines.push(`  note  ${style[1]}`);
  else todo(style[1], style[2]);
  const feats = featuresLine(tryGit(['config', '--global', '--get', 'agent.features']));
  if (feats[0] === 'ok') ok(feats[1]);
  else lines.push(`  note  ${feats[1]}`);
  const longPaths = longPathsProblem(tryGit(['config', 'core.longpaths']), platform);
  if (longPaths && fix && tryRun('git', ['config', '--global', 'core.longpaths', 'true'], repoRoot) !== null && !longPathsProblem(tryGit(['config', 'core.longpaths']), platform)) fixed('git: turned on core.longpaths (global), so run worktrees with deep paths can be removed');
  else if (longPaths) todo(longPaths[0], fix ? longPaths[1] : `${longPaths[1]}\n${FIXABLE}`);
  else if (platform === 'win32') ok('git: core.longpaths is on, so run worktrees with deep paths can be removed');

  return lines;
}

module.exports = {
  doctor,
  summary,
  pinnedAgentProblems,
  FIXABLE,
  grokTrusts,
  grokPathTooLong,
  grokAgentMessagesOn,
  claudeAgentsMdProblems,
  claudeCompactionProblems,
  claudeEngineNotes,
  activeEngineVersion,
  appUpdatePath,
  claudeOverrideNotes,
  claudeSiblingDirsNote,
  claudeAdvisorNote,
  claudeWorkflowProblems,
  siblingRepos,
  grokRepoProblems,
  cursorAttributionProblems,
  readCursorIdeAttribution,
  jiraCredentialsProblems,
  identityFindings,
  branchStyleLine,
  featuresLine,
  personalSettingsLine,
  repoConfigNotes,
  longPathsProblem,
  needsAwsLogin,
  awsLoginProblem,
  awsLogin,
  awsRegion,
  installsProblem,
  GROK_HOOK_PATH_LIMIT,
  WORKFLOWS_MIN,
  JIRA_CREDENTIALS,
};
