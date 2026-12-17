#!/usr/bin/env node
// PreToolUse guard for the git and GitHub actions that are hard to undo: merging a PR, pushing,
// deleting branches, and removing worktrees or ignored files. Shell tools (Claude Code's Bash and
// PowerShell, Grok's run_terminal_command, Cursor's beforeShellExecution) plus Claude Code's
// ExitWorktree, Agent, Workflow and the cloud's session-message tools (send_message, send_later,
// create_trigger, update_trigger, fire_trigger: no live confirmation code in their text). Vendored by Marshal's sync.js; change it upstream, never in a consumer
// repo.
//
// It enforces the shared merge rule (AGENTS.md): an agent merges a PR into any base, the production
// branch included, when GitHub reports it mergeable with every protection met (merge state CLEAN, no
// review required or changes requested), every commit is the session developer's, required CI is
// green and the review loop is done. A merge into production that deploys it (repo.json
// branches.productionDeploysOnMerge) asks once. Outcomes:
//   - a confirmed violation      -> deny  ("a human merges this one", or what to fix first)
//   - anything it cannot verify  -> ask   (a human decides; under Cursor by a one-time code, see
//                                          lib/confirmations.js)
//   - a pass                     -> silent (Cursor: an explicit allow)
//
// Decision table (repo values -- production/integration branch names, required checks, temp
// prefixes -- come from .agent-tooling/repo.json at run time):
//   subagents       (any tool: lib/guard-core.js isSubagent) never push (a dry run aside), merge,
//                   reopen, retarget or ready a PR, run worktree.js beyond `list` and `suite`, or use
//                   the stash; they write refs (commit, merge, reset, rebase, cherry-pick, revert, am,
//                   pull, checkout, switch) only in a linked worktree, on a temp branch, as that
//                   worktree's one writer (lib/claim.js), and never with -C / --git-dir, `update-ref`,
//                   `checkout -B`, `switch -C`, or `branch -f/-m/-M/-c/-C`. All denies: a subagent
//                   reports READY, and the main agent lands and ships its work.
//   gh pr merge     deny a subagent, --admin, --auto, a foreign --repo with no sibling checkout (a sibling
//                   checkout carrying the toolkit judges its own repository's merge by its own repo.json), --rebase, a
//                   missing method or --match-head-commit; then, in order: PR open, not draft,
//                   not a fork, not conflicting, no changes requested, no required approval missing
//                   (the developer gets the PR's link); squash only for a temp head
//                   nothing is stacked on; --match-head-commit == the PR head; --delete-branch only for
//                   a temp head nothing is stacked on, whose local copy holds nothing the PR does not;
//                   every author and co-author is the session developer; required CI green; the
//                   CodeRabbit helper's `--merge-ready` says ready; GitHub's merge state is CLEAN
//                   (UNSTABLE, a check that is not required failing or pending, denies everywhere:
//                   every check on the head is green, required or not; HAS_HOOKS and UNKNOWN ask). A
//                   Cursor cloud agent that passes all of that still asks: its identity is the agent
//                   itself, so the authorship check cannot run. A merge into production asks once when
//                   it deploys production (productionDeploysOnMerge).
//   gh pr close     ask with --delete-branch (it deletes the head unmerged).
//   gh api          deny the REST merge endpoints, ref mutations and the GraphQL merge/ref mutations,
//                   and opening or reopening a PR (REST POST .../pulls, GraphQL createPullRequest or
//                   reopenPullRequest), which would skip the PR checks: `gh pr create` is judged.
//   git push        deny production as a target or deletion, --mirror, --all, --prune; deny deleting
//                   a long-lived branch (no temp prefix), one an open PR targets, or one a worktree has
//                   checked out; ask a force push, a push to another remote or another person's
//                   branch, tags, and deleting a temp branch that is not provably merged and yours
//                   (lib/merged.js reads origin's live tip). The integration branch takes only a
//                   fast-forward whose new commits are all on production (the back-merge); anything else
//                   there asks. Creating a temp branch origin does not have yet runs unasked. Any other
//                   branch that is not the current one, temp branches included, takes a fast-forward
//                   unasked when its tip and every commit added are the session developer's (the merge
//                   rule's identity check); anything unverifiable there asks.
//   git branch -D   the same deletion rules, locally; so do `git branch -M/-C` onto an existing branch
//                   (it is overwritten) and `git update-ref -d refs/heads/<b>`. `update-ref --stdin`
//                   asks: the guard cannot see its updates.
//   rm, rmdir, Remove-Item (and aliases) aimed at agent-worktrees/ or one of its worktrees ask:
//                   `worktree.js remove` checks ignored files, a running agent's claim and detached
//                   commits first.
//   Agent           Claude Code only: a lead spawns only the scout and verifier helpers, and no caller
//                   overrides a helper's pinned model.
//   Workflow        Claude Code only: deny a subagent, `isolation`, a helper given a model, and an
//                   orchestrate-run build or fix in plan mode or without `args.approval` = the sha256
//                   of the session's last approved run plan (with no plan run since); orchestrate-run
//                   is the synced script, or a copy of it at any path (a run's own, from worktree.js
//                   new-run) that differs only in its meta name and description, each one string
//                   literal; where the copy sits is not checked. Ask about any other
//                   workflow unless every agent it starts is a literal read-only type the guard can see;
//                   a built-in or plugin one by name (no file here) is left to Claude Code's dialog.
//   git worktree remove, git clean -x/-X, ExitWorktree remove
//                   ask when gitignored files that are neither rebuildable nor already copied to the
//                   main checkout would be lost (the 2026-09-30 data-loss lesson).
//   ssm-run.js      Cursor and Claude Code: ask on a target repo.json does not mark non-production
//                   (Claude Code's own ask rule only knows the main checkout's targets), but a
//                   `--read` check runs unasked on any target: the synced script's own allowlist of
//                   read-only forms judges it. Raw `aws ssm`: Cursor only; Claude Code and Grok ask
//                   through their permission lists. A command that names the script in a spelling the
//                   finder never reads (behind `env -i`, `sudo -E`, `exec` or `xargs`, by a path to node,
//                   a quoted runtime, the script itself, another case, no extension) asks too (a
//                   subagent: a HAND BACK), unless it only names it on a line of read-only commands
//                   (a heredoc an interpreter reads is code, as is a git alias that starts with !).
//   aws             any tool: ask on a raw `aws` call unless it only reads (describe-, list-, get-
//                   and the like, s3 ls, an s3 cp or sync whose one S3 path is its source) or only
//                   touches the CLI's own settings (configure, history); a subagent gets a HAND BACK.
//                   Commands on a box go through ssm-run.js, which the hook never sees.
//   main session    ask on a commit or merge it makes in a run worktree (agent-worktrees/) it moved
//                   into by a cd or -C, when a lead has worked there (its claim) or the worktree is not
//                   on a temp branch: a lead of a fix-mode run makes it, so a review sees it. Its own
//                   lane (a Solo task: no claim, a temp branch) runs unasked.
//   any tool        deny a command that runs the confirmation scripts (a runtime whose own words or
//                   input name one), writes them, touches their store (~/.agent-tooling/confirmations)
//                   or carries a live code: only the developer confirms, by replying `confirm <code>`
//                   in the chat.
//   any tool        deny a command that names the developer's ~/.agent-tooling folder (the store and
//                   the Jira credentials): `.agent-tooling` next to `credentials`, or any path that
//                   resolves inside it (~, $HOME, %USERPROFILE%, the literal path, a relative path
//                   after a cd); a path under a variable it cannot resolve is denied too, and a
//                   relative one after a cd it cannot follow only when the command names a home.
//   Grok files      deny Grok's file tools (read_file, list_dir, grep, search_replace, write) a path
//                   inside that folder, and grep one above it; its native Read and Edit denies match
//                   only a literal `~` path. A call whose path cannot be read asks.
//   production workflows (repo.json productionWorkflows; with no list, nothing changes)
//                   `gh workflow run`, `gh run rerun` and the dispatch and rerun API calls ask when the
//                   workflow is listed, calls a listed one through `uses:`, or cannot be told (an id,
//                   an unknown name, a variable, another repository, any rerun or repository
//                   dispatch); a broken repo.json asks too. A subagent gets a HAND BACK, in every tool.
//   jira.js         only the synced .claude/scripts/jira.js runs (its lock.json hash); a search only
//                   reads, so it runs unasked for every agent, a subagent included; a delete (and
//                   any run but help, a search or a write) asks, since it deletes for good; its
//                   writes (comment, move, create, edit) run unasked, a create judged as the Jira
//                   create guard judges an MCP one; a subagent gets a HAND BACK; a Claude Code cloud
//                   session is denied a write or a delete (it has no Jira credentials: Jira stays on
//                   the laptop). A command that names it in a spelling the finder never reads asks.
// Cursor cloud agents follow the same rules as every other agent (one ruleset in every tool); where
// a rule asks, they cannot collect a confirmation, so that step waits for the developer. A Claude Code
// cloud session (CLAUDE_CODE_REMOTE=true) runs in auto mode, where no prompt reaches the developer:
// every ask there is a one-time code bound to the session (lib/guard-core.js cloudAsk).
//
// Every check that needs the network runs under one 20 s deadline (the hook is registered with a
// 30 s timeout), so a hung `gh` produces an ask, not a fail-open timeout.

'use strict';

// If the shared core is missing nothing can be parsed, and a hook that throws fails OPEN. So ask
// (deny under Cursor) on anything that mentions what this guard judges.
function fallback(reason) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    const cursor = /"hook_event_name"\s*:\s*"before(Shell|MCP)Execution"/.test(raw);
    if (/\bgh\b[\s\S]*\b(merge|api|close|workflow|rerun)\b|\bgit\b[\s\S]*\b(push|branch|worktree|clean|update-ref)\b|ExitWorktree|ssm|\baws\b|agent-worktrees|jira\b|[.]agent-tooling|"tool_name"\s*:\s*"(Agent|Workflow)"/.test(raw)) {
      const msg = `The git-policy guard cannot run (${reason}), so it cannot check this command. Confirm it by hand, and restore the guard with Marshal's sync.`;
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

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
let core;
let repoConfig;
let wtFiles;
let merged;
let claims;
let ghRest;
try {
  core = require('./lib/guard-core.js');
  repoConfig = require('./lib/repo-config.js');
  wtFiles = require('./lib/worktree-files.js');
  merged = require('./lib/merged.js');
  claims = require('./lib/claim.js');
  ghRest = require('./lib/gh-rest.js');
} catch (e) {
  core = null;
  if (require.main === module) fallback(`its shared module is missing: ${String(e && e.message).slice(0, 80)}`);
}

const DEADLINE_MS = 20000;
// The confirmation store (lib/confirmations.js) and its override: any mention is denied.
const CONFIRMATION_STORE = /\.agent-tooling[\\/]+confirmations|AGENT_TOOLING_CONFIRMATIONS_DIR/i;
// The confirmation scripts are denied only when a command RUNS or WRITES them. Reading, diffing or
// staging them, or running their suite (confirm-ask.test.js), is ordinary work. The name counts only
// as a path piece (after the start, a space, a quote, a slash, `=`, `<` or `>`), so a word that
// merely contains it (touchesConfirmations) is no mention.
const CONFIRMATION_SCRIPT = String.raw`(?<![^\s"'\x60\\/=<>])(?:confirm-ask|confirmations)(?:\.js)?(?![\w.-])`;
const SCRIPT_NAMED = new RegExp(CONFIRMATION_SCRIPT, 'i');
// A JavaScript runtime at a command position, by name or by an unquoted path to it.
const JS_RUNTIME = String.raw`(?:[^\s"'\x60;&|()<>]*[\\/])?(?:node|nodejs|bun|deno)(?:[.]exe)?(?![\w.-])`;
// The hook run as a program, from the start of any simple command.
const SCRIPT_EXECUTED = /(?:^|[;&|(\n]\s*)["']?[^\s"';&|]*confirm-ask\.js(?=["'\s]|$)/i;
// A write to one: a redirection, tee, a copy or move onto it, a PowerShell write.
const SCRIPT_WRITTEN = new RegExp(
  String.raw`(?:>{1,2}\s*|\btee\b(?:\s+-\S+)*\s+|\b(?:cp|mv|install|Copy-Item|Move-Item|Set-Content|Add-Content|Out-File)\b[^|;&\n]*)["']?[^\s"';&|]*${CONFIRMATION_SCRIPT}`,
  'i',
);
// An in-place sed anywhere in the command: its expression can hold any character, `|` included.
const SED_IN_PLACE = /\bsed\b[\s\S]*?\s(?:-[A-Za-z]*i[A-Za-z]*|--in-place)(?![\w-])/i;

// The agent sees every code (Cursor shows the deny to the model), so a command that runs or writes
// the confirmation scripts, touches their store or merely carries a live code is the agent
// confirming its own ask.
function touchesConfirmations(raw, dialects) {
  if (CONFIRMATION_STORE.test(raw)) return true;
  // A heredoc that only feeds a file write is that file's content (a report naming the scripts).
  const cmd = withoutFileWrites(raw);
  if (SCRIPT_NAMED.test(cmd) && (runsConfirmationScript(cmd, dialects) || SCRIPT_EXECUTED.test(cmd) || SCRIPT_WRITTEN.test(cmd) || SED_IN_PLACE.test(cmd))) return true;
  return carriesLiveCode(raw);
}

// The cloud's tools that put text into a session: a message, a reminder, a scheduled task's prompt.
const SESSION_MESSAGE = /__(send_message|send_later|create_trigger|update_trigger|fire_trigger)$/;
// Every string in a tool input, however deep.
const stringsIn = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(stringsIn) : []);

// Whether text names a live confirmation code (pending or approved), word-bounded.
function carriesLiveCode(text) {
  let live = [];
  try {
    live = require('./lib/confirmations.js').liveCodes();
  } catch {
    return false; // no store module: no codes to carry
  }
  return live.some((code) => new RegExp(`(?:^|[^A-Za-z0-9])${code}(?:$|[^A-Za-z0-9])`, 'i').test(text));
}

// A runtime runs a confirmation script when its own words name one (`node path/confirm-ask.js`,
// `node -e "require('…/confirmations.js')"`), or its input does: a heredoc on its pipeline, or what
// an earlier command of the pipeline prints. A heredoc any other command reads may be a script (bash
// <<EOF), so its body is judged the same way. A command that only names the script (a grep, a git
// add, a `node -e …; grep x confirm-ask.js`) runs nothing.
// ponytail: text matching, not a sandbox: a runtime named by a quoted path, or a file written by one
// command and run by the next, is not followed.
function runsConfirmationScript(cmd, dialects, depth = 0) {
  const docs = heredocs(cmd);
  // Each heredoc's opener and body blanked, but not the rest of the opener's line, where a `| node`
  // may sit (core.stripHeredocs blanks that too).
  let flat = cmd;
  for (const d of docs) flat = blank(blank(flat, d.opener, d.openerEnd), d.start, d.termEnd);
  const masked = core.scanQuotes(flat).masked;
  for (const f of core.findAllInDialects(flat, JS_RUNTIME, dialects)) {
    const from = pipelineStart(masked, f.start);
    const input = docs.filter((d) => d.opener >= from && d.opener < f.end).map((d) => cmd.slice(d.start, d.end));
    if (SCRIPT_NAMED.test([cmd.slice(from, f.end), ...input].join('\n'))) return true;
  }
  return depth < 2 && docs.some((d) => runsConfirmationScript(cmd.slice(d.start, d.end), dialects, depth + 1));
}
// Positions [from, to) as spaces, newlines kept, so every index still means the same place.
const blank = (s, from, to) => s.slice(0, from) + s.slice(from, to).replace(/[^\n]/g, ' ') + s.slice(to);

// Where the pipeline holding position `at` starts: after the last unquoted `;`, `&&`, `||`, `&`,
// newline or opening bracket before it (a single `|` continues the pipeline).
function pipelineStart(masked, at) {
  for (let k = at - 1; k >= 0; k--) {
    const c = masked[k];
    if ('\n;({`'.includes(c)) return k + 1;
    if (c === '|' && (masked[k - 1] === '|' || masked[k + 1] === '|')) return k + 1;
    if (c === '&' && masked[k - 1] !== '|' && masked[k - 1] !== '>' && masked[k + 1] !== '>') return k + 1;
  }
  return 0;
}

// Each heredoc: its opener (`<<'EOF'`, from `opener` to `openerEnd`), its body (the lines before its
// terminator, from `start` to `end`) and the end of its terminator line (`termEnd`), read with
// core.stripHeredocs's rules: a `<<` body ends at a line that is exactly its delimiter, a `<<-` one
// may indent that line with tabs. Two openers on one line take their bodies in turn; an opener
// inside a body is text.
function heredocs(cmd) {
  const out = [];
  const opener = /(?<!<)<<(?!<)(-?)[ \t]*\\?(['"]?)([A-Za-z0-9_-]+)\2/g;
  let next = 0; // where the next body starts: past every body before it
  let line = -1; // the end of the line holding the last opener
  let m;
  while ((m = opener.exec(cmd))) {
    if (m.index > line && m.index < next) {
      opener.lastIndex = next;
      continue;
    }
    line = cmd.indexOf('\n', m.index);
    if (line === -1) break;
    const start = Math.max(line + 1, next);
    const t = new RegExp(String.raw`^${m[1] ? String.raw`\t*` : ''}${m[3]}\r?$`, 'm').exec(cmd.slice(start));
    if (!t) continue; // no terminator: no heredoc
    out.push({ opener: m.index, openerEnd: opener.lastIndex, start, end: start + t.index, termEnd: start + t.index + t[0].length });
    next = start + t.index + t[0].length + 1;
  }
  return out;
}

// The command with the body of every heredoc that only feeds a file write (`cat > f <<'EOF'`,
// `cat <<EOF >> f`, `tee f <<EOF`) blanked.
function withoutFileWrites(cmd) {
  let out = cmd;
  for (const d of heredocs(cmd)) if (feedsFileWrite(cmd, d.opener)) out = blank(out, d.start, d.end);
  return out;
}

// Whether the simple command holding a heredoc's opener writes it to a file, and nothing reads it
// after that (no pipe onward).
function feedsFileWrite(cmd, opener) {
  const lineStart = cmd.lastIndexOf('\n', opener - 1) + 1;
  const line = cmd.slice(lineStart).split('\n')[0];
  const at = opener - lineStart;
  const after = /^[^;&|)]*/.exec(line.slice(at))[0];
  if (/^\|(?!\|)/.test(line.slice(at + after.length))) return false;
  const simple = line.slice(0, at).split(/[;&|(]/).pop() + after;
  if (/^\s*tee\s+(?:-\S+\s+)*[^\s-]/.test(simple)) return true;
  return /^\s*cat\s/.test(simple) && /(?:^|[^<>&\d])\d?>>?\s*[^\s<>&]/.test(simple);
}

// The developer's own folder, ~/.agent-tooling, holds the confirmation store and the Jira
// credentials; jira.js reads the credentials itself, so no agent needs to touch the folder. Two
// checks on the raw command: `.agent-tooling` next to `credentials` (a path, or path.join pieces),
// and every word naming `.agent-tooling` read as a path, its home reference (~, $HOME,
// %USERPROFILE%, ...) expanded and a relative one taken from where a `cd` left the command. A word
// the guard cannot resolve (a variable it does not know) is denied, since it may point there.
// ponytail: text matching, not a sandbox: a program that builds the path piece by piece still gets
// there. It stops mistakes, not sabotage, as the store's own protection does.
const DEV_FOLDER = "This command names the developer's ~/.agent-tooling folder, which holds the confirmation store and the Jira credentials. No agent reads, lists or writes it: jira.js reads the credentials itself, and nothing else needs them.";
const CREDENTIALS_NAMED = /[.]agent-tooling\W{0,12}credentials/i;
// From a word's start only: a scan that tried every position inside a long word was quadratic.
const DEV_FOLDER_WORD = /(?<![^\s"'`;&|()<>,])[^\s"'`;&|()<>,]*[.]agent-tooling(?![\w-])[^\s"'`;&|()<>,]*/gi;
// A home reference joined with a bare `.agent-tooling` piece, where no one word holds the path:
// path.join(os.homedir(), '.agent-tooling'), Join-Path $HOME .agent-tooling,
// os.path.join(os.path.expanduser('~'), '.agent-tooling'), Path.home() / '.agent-tooling'.
const PATH_JOIN = /[.](?:join|resolve|joinpath)\s*\(|\bJoin-Path\b|::Combine\s*\(|\bPath[.]home\(\)\s*\//i;
const HOME_NAMED = /\bhomedir\b|\bexpanduser\b|\bPath[.]home\b|\$\{?HOME\b|\$\{?env:(?:USERPROFILE|HOME)\b|%USERPROFILE%|%HOMEPATH%|\bGetFolderPath\b|(?:^|[\s(,])["']?~["']?(?=[\s),]|$)/i;
const FOLDER_PIECE = /(?:^|[\s,(])(["'`]?)[.]agent-tooling\1(?=[\s,)]|$)/i;
const HOME_REF = /^(?:~(?=[\\/]|$)|\$\{?HOME\}?(?!\w)|\$\{?env:(?:USERPROFILE|HOME)\}?(?!\w)|%USERPROFILE%|%HOME%|%HOMEDRIVE%%HOMEPATH%|%HOMEPATH%)/i;
// A home named anywhere in a command, in any shell's spelling: a `~` word, $HOME, $USERPROFILE,
// $env:USERPROFILE, %USERPROFILE%, %HOMEPATH%.
const HOME_HINT = /(?:^|[\s"'=(:])~(?![\w.-])|\$\{?(?:env:)?(?:HOME|USERPROFILE)\b|%(?:USERPROFILE|HOME|HOMEDRIVE|HOMEPATH)%/i;
// The project's own folder, where the autopilot's handoff notes live (.agent-tooling/handoff/).
const PROJECT_REF = /^\$\{?(?:env:)?CLAUDE_PROJECT_DIR\}?(?!\w)/i;
// A quoted piece with no space or separator in it is just part of its word.
const QUOTED_PIECE = /(["'])([^\s"'`;&|()<>,]*)\1/g;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function touchesDeveloperFolder(cmd, dialects, deps) {
  // The shell reads "$HOME"/.agent-tooling, $HOME'/.agent-tooling', ~/".agent-tooling" or
  // ~/.agent''-tooling as one word, which the word scan would cut at the quote: the command is read
  // again with those quotes off.
  const joined = cmd.replace(QUOTED_PIECE, '$2');
  // Every rule below needs the folder's name, so a command without it costs no scan. Judged with
  // the quotes off: `.agent''-tooling` names the folder only once they are gone.
  if (!/agent-tooling/i.test(joined)) return '';
  if (CREDENTIALS_NAMED.test(cmd)) return DEV_FOLDER;
  if (PATH_JOIN.test(cmd) && HOME_NAMED.test(cmd) && FOLDER_PIECE.test(cmd)) return DEV_FOLDER;
  return namesDeveloperFolder(cmd, dialects, deps) || (joined === cmd ? '' : namesDeveloperFolder(joined, dialects, deps));
}

// The developer's folder as this machine spells paths: `inside(p)` when p is the folder or under it,
// `holds(p)` when the folder is under p (a search rooted there reads it).
function devFolder(deps) {
  // deps.home and deps.platform stand in for this machine's in the suite.
  const home = deps.home || os.homedir();
  const platform = deps.platform || process.platform;
  // Windows and macOS (APFS, HFS+) compare paths without case, so ~/.Agent-Tooling is the folder too.
  const fold = platform === 'win32' || platform === 'darwin';
  const key = (p) => (fold ? path.resolve(p).toLowerCase() : path.resolve(p));
  const folder = key(path.join(home, '.agent-tooling'));
  const inside = (p, f = folder) => key(p) === f || key(p).startsWith(f + path.sep);
  const holds = (p, f = folder) => inside(p, f) || f.startsWith(key(p).replace(/[\\/]+$/, '') + path.sep);
  return { home, fold, key, inside, holds };
}

// Grok Build's file tools, which its native Read and Edit deny rules cover only when the path is
// written with a literal `~` (Grok anchors no pattern at the home folder). Which field holds the
// path is not verified live: Grok's docs show read_file with `path`, its binary holds `target_file`,
// `file`, `target_directory` and `path` variants, so every one present is judged, and a call with
// none asks. grep's path is optional and defaults to the working directory.
const GROK_FILE_TOOLS = new Set(['read_file', 'list_dir', 'grep', 'search_replace', 'write']);
const GROK_PATH_FIELDS = ['target_file', 'file_path', 'path', 'file', 'target_directory', 'directory'];
function judgeFileTool(payload, deps) {
  const input = payload.input || {};
  const paths = GROK_PATH_FIELDS.filter((f) => input[f] !== undefined).map((f) => input[f]);
  if (!paths.length && payload.toolName === 'grep') paths.push('.');
  if (!paths.length || paths.some((p) => typeof p !== 'string' || !p.trim())) return verdict('ask', `The guard could not read the path of this ${payload.toolName} call, so it cannot tell whether it reaches the developer's ~/.agent-tooling folder; confirm it.`);
  const { home, key, inside, holds } = devFolder(deps);
  // The folder as the file system names it, for a home that is itself a short name or a link.
  const realFolder = key(realPath(path.resolve(home, '.agent-tooling'), deps));
  for (const p of paths) {
    // The folder's name beside credentials or confirmations is enough, however the rest is spelled.
    if (CREDENTIALS_NAMED.test(p) || CONFIRMATION_STORE.test(p)) return verdict('deny', DEV_FOLDER);
    const local = withoutDevicePrefix(p.replace(HOME_REF, () => home.replace(/[\\/]+$/, '')), deps.hostname);
    // An admin share left after the local spellings come off (\\<name>\C$\...) may still be this
    // machine under a name the guard does not know (another alias, an address of its own).
    if (ADMIN_SHARE.test(local)) return verdict('ask', `This ${payload.toolName} call reaches ${p}, a drive's admin share, which may be this machine's and so the developer's ~/.agent-tooling folder; confirm it.`);
    const abs = resolveAsOs(deps.cwd, core.msysToNative(local), deps);
    // The same path as the file system names it: an 8.3 short name (C:\Users\DEVELO~1), a
    // junction or a link reaches the folder under another spelling. A network path is judged as
    // written: realpath on one can wait on the network well past the hook's timeout.
    const real = /^[\\/]{2}/.test(local) ? abs : realPath(abs, deps);
    // A search reads every file under its path, so one rooted above the folder reaches it too.
    const reaches = payload.toolName === 'grep' ? holds : inside;
    if (reaches(abs) || reaches(real) || reaches(abs, realFolder) || reaches(real, realFolder)) return verdict('deny', DEV_FOLDER);
  }
  return ALLOW;
}

// Windows' device and loopback-share spellings of a local path: \\?\C:\x, \\.\C:\x, the NT form
// \??\C:\x, \\?\UNC\host\C$\x and \\localhost\C$\x (or any 127.x address, ::1, the IPv6-literal
// loopback 0--1.ipv6-literal.net, or this machine's own name, `hostname`) all name C:\x.
const ADMIN_SHARE = /^[\\/]{2}[^\\/]+[\\/][A-Za-z]\$(?:[\\/]|$)/;
function withoutDevicePrefix(p, hostname = os.hostname()) {
  const own = [...new Set([hostname, String(hostname || '').split('.')[0]])].filter(Boolean).map(escapeRe);
  const local = [String.raw`localhost`, String.raw`127(?:\.\d+){1,3}`, String.raw`\[?::1\]?`, String.raw`0--1\.ipv6-literal\.net`, ...own].join('|');
  return p
    .replace(/^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]UNC[\\/]/i, '\\\\')
    .replace(/^(?:[\\/]{2}[?.]|[\\/]\?\?)[\\/]/, '')
    .replace(new RegExp(String.raw`^[\\/]{2}(?:${local})[\\/]([A-Za-z])\$(?=[\\/]|$)`, 'i'), '$1:');
}

// path.resolve(base, p) as the OS resolves it. path.resolve folds `..` as text, as Windows does; a
// POSIX system resolves it through a link (`link/..` is the parent of the link's target), so there
// each `..` applies to the real path of what precedes it.
function resolveAsOs(base, p, deps) {
  if ((deps.platform || process.platform) === 'win32') return path.resolve(base, p);
  const real = deps.realpath || require('node:fs').realpathSync.native;
  let cur = path.isAbsolute(p) ? path.parse(path.resolve(p)).root : path.resolve(base);
  // A backslash is a file name's own character on POSIX (the suite runs this on Windows too).
  for (const part of p.split(path.sep === '/' ? /\/+/ : /[\\/]+/)) {
    if (!part || part === '.') continue;
    if (part === '..') {
      try {
        cur = real(cur);
      } catch {
        // a missing or unreadable part: the OS fails there too, so text is as good
      }
      cur = path.dirname(cur);
    } else {
      cur = path.join(cur, part);
    }
  }
  return cur;
}

// The path as the file system resolves it: the deepest part that exists through realpath (which
// expands 8.3 short names, junctions and links), the missing rest appended. deps.realpath stands in
// for the file system in the suite.
function realPath(p, deps) {
  const real = deps.realpath || require('node:fs').realpathSync.native;
  const tail = [];
  for (let head = p; ; ) {
    try {
      return path.join(real(head), ...tail);
    } catch {
      // a missing or unreadable part: try its parent
    }
    const up = path.dirname(head);
    if (up === head) return p;
    tail.unshift(path.basename(head));
    head = up;
  }
}

function namesDeveloperFolder(cmd, dialects, deps) {
  const { home, fold, inside } = devFolder(deps);
  // The literal home path in any slash style (C:\, C:/, Git Bash's /c/), even one holding a space
  // that the word split below would cut. A home at the root (HOME=/) is a path that STARTS there:
  // without that, every `<anything>/.agent-tooling` read as the home's.
  const h = home.replace(/\\/g, '/').replace(/\/+$/, '');
  const drive = /^([A-Za-z]):(\/.*)?$/.exec(h);
  const homeRe = drive ? `(?:${drive[1]}:|/${drive[1]}:?)${escapeRe(drive[2] || '')}` : h ? escapeRe(h) : String.raw`(?<![^\s"'=])`;
  if (new RegExp(`${homeRe}/+\\.agent-tooling(?![\\w-])`, fold ? 'i' : '').test(cmd.replace(/\\+/g, '/'))) return DEV_FOLDER;
  // ~ and $HOME expand to the home without its trailing slash, so HOME=/ gives /.agent-tooling.
  const homeText = home.replace(/[\\/]+$/, '');
  for (const m of cmd.matchAll(DEV_FOLDER_WORD)) {
    // `--file=<path>` or `X=<path>`: the path is after the `=`.
    let word = m[0].replace(/^-*[\w.-]*=/, '').replace(HOME_REF, () => homeText).replace(PROJECT_REF, () => deps.root || deps.cwd);
    if (/[$%`]/.test(word)) return DEV_FOLDER;
    word = core.msysToNative(word);
    let abs = word;
    if (!path.isAbsolute(word) && !/^[A-Za-z]:/.test(word)) {
      const where = core.effectiveCwd(cmd, dialects, deps.cwd, m.index);
      if (where.unknown) {
        // After a `cd "$W"` the guard cannot follow, a relative .agent-tooling is the repo's own,
        // unless the command names a home on the way there (`cd "$HOME"`, `cd ~`, %USERPROFILE%).
        if (HOME_HINT.test(cmd.slice(0, m.index))) return DEV_FOLDER;
        continue;
      }
      abs = path.resolve(where.cwd, word);
    }
    if (inside(abs)) return DEV_FOLDER;
  }
  return '';
}
const GIT_GLOBAL = String.raw`(?:\s+(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix|--config-env)(?:=\S+|\s+\S+)|\s+--?[A-Za-z][\w-]*(?:=\S+)?)*`;
const GIT = String.raw`git(?:\.exe)?`;
const GH = String.raw`gh(?:\.exe)?`;
// gh also reads options written before its subcommand (`gh -R o/r pr merge 5`, `gh pr --repo o/r
// merge 5`, `gh -X PUT api …`): its command lookup skips them and the subcommand parses them as its
// own. So options, each with an optional value, may sit between `gh`, `pr` and the subcommand.
const GH_OPTS = String.raw`(?:\s+-\S+(?:\s+[^\s-]\S*)?)*?`;
const PROGRAMS = {
  merge: String.raw`${GH}${GH_OPTS}\s+pr${GH_OPTS}\s+merge\b`,
  close: String.raw`${GH}${GH_OPTS}\s+pr${GH_OPTS}\s+close\b`,
  prWrite: String.raw`${GH}${GH_OPTS}\s+pr${GH_OPTS}\s+(?:reopen|ready|edit)\b`,
  api: String.raw`${GH}${GH_OPTS}\s+api\b`,
  workflowRun: String.raw`${GH}${GH_OPTS}\s+workflow${GH_OPTS}\s+run\b`,
  runRerun: String.raw`${GH}${GH_OPTS}\s+run${GH_OPTS}\s+rerun\b`,
  push: String.raw`${GIT}${GIT_GLOBAL}\s+push\b`,
  branch: String.raw`${GIT}${GIT_GLOBAL}\s+branch\b`,
  // `(?![\w-])`, not `\b`: `git merge-base` and `git commit-tree` write no ref.
  refWrite: String.raw`${GIT}${GIT_GLOBAL}\s+(?:commit|merge|reset|rebase|cherry-pick|revert|am|pull|stash|checkout|switch|update-ref)(?![\w-])`,
  worktreeRemove: String.raw`${GIT}${GIT_GLOBAL}\s+worktree\s+remove\b`,
  clean: String.raw`${GIT}${GIT_GLOBAL}\s+clean\b`,
  // POSIX and PowerShell spellings (PowerShell's rm, rmdir, rd, ri, del and erase are Remove-Item).
  rm: String.raw`(?:rm|rmdir|rd|ri|del|erase|[Rr]emove-[Ii]tem)(?:\.exe)?(?![\w.-])`,
  // Matched broadly and narrowed by the judges, which read the words: a quoted script path or an aws
  // global option (`aws --region x ssm …`) would otherwise slip past a narrow pattern. Every
  // JavaScript runtime counts (`bun run x.js`, `deno run x.js`): the judges find the script by name.
  node: String.raw`(?:node|nodejs|bun|deno)(?:[.]exe)?\b`,
  aws: String.raw`aws(?:\.exe)?\b`,
};

const RANK = { allow: 0, ask: 1, deny: 2 };
const verdict = (decision, reason = '') => ({ decision, reason });
const ALLOW = verdict('allow');

// ---- Small parsers (exported for the suite) ------------------------------------------------------

// The words after `gh`, without the subcommand words: options may come before them (GH_OPTS).
function ghArgs(words, ...subcommands) {
  const out = words.slice(1);
  for (const s of subcommands) {
    const i = out.indexOf(s);
    if (i !== -1) out.splice(i, 1);
  }
  return out;
}

// Skip git's global options; report the ones that move the repository elsewhere.
function splitGitGlobal(words) {
  let i = 1;
  let foreignDir = false;
  const config = [];
  while (i < words.length && words[i].startsWith('-')) {
    const w = words[i];
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'].includes(w)) {
      if (w === '-C' || w === '--git-dir' || w === '--work-tree') foreignDir = true;
      if (w === '-c' || w === '--config-env') config.push(words[i + 1] || '');
      i += 2;
      continue;
    }
    if (/^--(git-dir|work-tree)=/.test(w)) foreignDir = true;
    if (w.startsWith('--config-env=')) config.push(w.slice('--config-env='.length));
    i++;
  }
  // A one-off `-c push.default=…` / `-c remote.…` changes where a push goes without the repo's config
  // saying so.
  const pushOverride = config.some((c) => /^(push|remote|branch)\./i.test(c));
  return { sub: i, foreignDir, pushOverride };
}

// git takes any unambiguous prefix of a long option (`--del` is --delete, `--mir` is --mirror), so a
// long option is read as the guarded name it abbreviates. A prefix of two guarded names stays as
// written: git refuses an ambiguous one.
function gitLong(arg, names) {
  const name = arg.split('=')[0].slice(2);
  if (!name || names.includes(name)) return name;
  const hits = names.filter((n) => n.startsWith(name));
  return hits.length === 1 ? hits[0] : name;
}

const PUSH_LONG = ['force', 'force-with-lease', 'force-if-includes', 'delete', 'mirror', 'all', 'branches', 'tags', 'follow-tags', 'prune', 'dry-run', 'repo', 'push-option', 'receive-pack', 'exec'];
function parsePush(args) {
  const r = { force: false, del: false, mirror: false, all: false, tags: false, prune: false, dryRun: false, positional: [] };
  let onlyPositional = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (onlyPositional || !a.startsWith('-') || a === '-') {
      r.positional.push(a);
      continue;
    }
    if (a === '--') {
      onlyPositional = true;
      continue;
    }
    if (a === '-o') {
      i++;
      continue;
    }
    if (a.startsWith('--')) {
      const name = gitLong(a, PUSH_LONG);
      const value = () => (a.includes('=') ? a.slice(a.indexOf('=') + 1) : i + 1 < args.length ? args[++i] : '');
      if (name === 'force' || name === 'force-with-lease' || name === 'force-if-includes') r.force = true;
      else if (name === 'delete') r.del = true;
      else if (name === 'mirror') r.mirror = true;
      else if (name === 'all' || name === 'branches') r.all = true;
      else if (name === 'tags' || name === 'follow-tags') r.tags = true;
      else if (name === 'prune') r.prune = true;
      else if (name === 'dry-run') r.dryRun = true;
      else if (name === 'repo') r.positional.unshift(value());
      else if (name === 'push-option' || name === 'receive-pack' || name === 'exec') value();
      continue;
    }
    // A cluster of short flags: -fu, -dn ...
    if (/^-o./.test(a)) continue; // attached push option
    for (const ch of a.slice(1)) {
      if (ch === 'f') r.force = true;
      else if (ch === 'd') r.del = true;
      else if (ch === 'n') r.dryRun = true;
    }
  }
  return r;
}

function parseRefspec(spec) {
  let s = spec;
  let force = false;
  if (s.startsWith('+')) {
    force = true;
    s = s.slice(1);
  }
  const i = s.indexOf(':');
  if (i === -1) return { src: s, dst: null, force, del: false };
  return { src: s.slice(0, i), dst: s.slice(i + 1), force, del: s.slice(0, i) === '' };
}

// A ref as the guard reasons about it: { kind: 'branch'|'tag'|'other', name }.
function refKind(ref) {
  if (ref.startsWith('refs/heads/')) return { kind: 'branch', name: ref.slice('refs/heads/'.length) };
  if (ref.startsWith('refs/tags/')) return { kind: 'tag', name: ref.slice('refs/tags/'.length) };
  if (ref.startsWith('refs/')) return { kind: 'other', name: ref };
  return { kind: 'branch', name: ref };
}

// gh pr merge's options, read as gh's flag library reads them: `--name value` or `--name=value`, and
// short flags alone or in a cluster, where the booleans (-m -s -r -d) count one by one and a value
// flag (-b -F -t -A -R) takes the rest of the word (`-Rowner/x`, `-R=owner/x`) or the next word.
// Reading a cluster as one unknown word hid the `-d` in `-db "msg"`.
const MERGE_SHORT_BOOL = { m: 'merge', s: 'squash', r: 'rebase', d: 'delete' };
const MERGE_SHORT_VALUE = new Set(['b', 'F', 't', 'A', 'R']);
function parseMerge(args) {
  const r = { selector: null, methods: [], admin: false, auto: false, disableAuto: false, deleteBranch: false, matchHead: null, repo: null };
  const valueNext = new Set(['--body', '--body-file', '--subject', '--author-email']);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) {
      if (r.selector === null) r.selector = a;
      continue;
    }
    if (!a.startsWith('--')) {
      for (let j = 1; j < a.length; j++) {
        const flag = MERGE_SHORT_BOOL[a[j]];
        if (flag === 'delete') r.deleteBranch = true;
        else if (flag) r.methods.push(flag);
        else {
          if (MERGE_SHORT_VALUE.has(a[j])) {
            const v = a.slice(j + 1).replace(/^=/, '') || (i + 1 < args.length ? args[++i] : '');
            if (a[j] === 'R') r.repo = v;
          }
          break; // a value flag ends the cluster; anything else is a flag gh refuses
        }
      }
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq === -1 ? a : a.slice(0, eq);
    const value = () => (eq !== -1 ? a.slice(eq + 1) : args[++i]);
    if (name === '--merge') r.methods.push('merge');
    else if (name === '--squash') r.methods.push('squash');
    else if (name === '--rebase') r.methods.push('rebase');
    else if (name === '--admin') r.admin = true;
    else if (name === '--auto') r.auto = true;
    else if (name === '--disable-auto') r.disableAuto = true;
    else if (name === '--delete-branch') r.deleteBranch = true;
    else if (name === '--match-head-commit') r.matchHead = value() || '';
    else if (name === '--repo') r.repo = value() || '';
    else if (valueNext.has(name)) value();
  }
  return r;
}

// owner/name from a GitHub remote URL, or from a Claude Code cloud session's origin, which goes through
// its git proxy (http://local_proxy@127.0.0.1:<port>/git/<owner>/<name>), lower-cased; null otherwise.
function repoSlug(url) {
  const s = String(url || '').trim();
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(s) || /^https?:\/\/(?:[^/@\s]+@)?127\.0\.0\.1:\d+\/git\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(s);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

// ---- The decision --------------------------------------------------------------------------------

// deps: { cwd, config, configOk, host, git(args) -> string (throws), gh(args) -> Promise<string>
//         (rejects), mergeReady(pr, sha) -> Promise<{ ready, reasons }> (rejects), atRisk(dir) ->
//         { atRisk, truncated, error }, sessionList() -> the session repo's productionWorkflows,
//         withCwd(dir) -> deps there, dialects?, deadlineMs? }. Injected so the suite can drive
// every row of the table with fake git and gh.
async function decide(payload, deps) {
  if (payload.kind === 'unreadable') {
    return verdict('ask', 'The git-policy guard could not read this tool call (unrecognised hook payload shape), so it cannot tell whether it merges, pushes or deletes anything. Confirm it yourself.');
  }
  if (!payload.isShell) {
    // A message to a session (another one, or this one later: a message, a reminder or a scheduled task)
    // that names a live code could confirm it with no developer: a code is confirmed only by the
    // developer typing it in that session's chat. Each string value is read as it is, so a newline or a
    // tab before the code is still a separator. ponytail: the store is this machine's, so only codes
    // issued here are seen; another session's code relayed through this one is the policy's rule alone.
    if (SESSION_MESSAGE.test(payload.toolName || '') && carriesLiveCode(stringsIn(payload.input).join('\n'))) {
      return verdict('deny', 'This session message carries a live confirmation code. Only the developer confirms, by typing it in the chat of the session that asked; agents never forward, relay or schedule a code.');
    }
    if (payload.toolName === 'ExitWorktree') return exitWorktree(payload, deps);
    if (payload.toolName === 'Agent') return judgeSpawn(payload);
    if (payload.toolName === 'Workflow') return judgeWorkflow(payload, deps);
    if (GROK_FILE_TOOLS.has(payload.toolName)) return judgeFileTool(payload, deps);
    return ALLOW;
  }
  const cmd = payload.command;
  const dialects = deps.dialects || core.dialectsFor(payload);
  // Only the developer confirms, by replying in the chat; no agent does it for them, in any tool.
  if (touchesConfirmations(cmd, dialects)) {
    return verdict('deny', 'This command runs the confirmation scripts, touches their store (~/.agent-tooling/confirmations) or carries a live confirmation code. Only the developer confirms, by replying in the chat; agents never do it for them.');
  }
  const devFolder = touchesDeveloperFolder(cmd, dialects, deps);
  if (devFolder) return verdict('deny', devFolder);
  const sub = core.isSubagent(payload);
  const found = [];
  for (const [kind, program] of Object.entries(PROGRAMS)) {
    for (const f of core.findAllInDialects(cmd, program, dialects)) {
      const words = core.tokenize(cmd.slice(f.start, f.end), f.dialect);
      // What only subagents are held to is ordinary work for the main session: no git reads for it,
      // except a commit or merge it makes in a run worktree, which is a lead's to make.
      if (!sub && kind === 'refWrite' && !words.includes('update-ref')) {
        const dir = runWorktreeWrite(words, cmd, dialects, deps, f.start);
        if (dir) found.push({ kind: 'runWrite', start: f.start, words, dir });
        continue;
      }
      if (!sub && kind === 'prWrite') continue;
      found.push({ kind, start: f.start, end: f.end, words });
    }
  }
  // The scripts the judges guard are also named in spellings the finder never reads: see judgeUnlocated.
  const unlocated = () => judgeUnlocated(cmd, dialects, found, { sub, handBack: (reason) => core.handBack(payload, reason) }, deps);
  if (!found.length) return unlocated();

  // ONE deadline for every network wait of this decision, so several checks cannot add up past the
  // hook's own timeout (a killed hook gives the runtime no decision at all).
  const deadline = withDeadline(deps.deadlineMs || DEADLINE_MS);
  try {
    const verdicts = [];
    const contexts = new Map();
    for (const f of found.sort((a, b) => a.start - b.start)) {
      // Judge the checkout the command really runs in: a `cd` before it moves it.
      const where = core.effectiveCwd(cmd, dialects, deps.cwd, f.start);
      // A directory the guard cannot resolve matters only to a judgment that reads the checkout; any
      // other is judged from the session's directory.
      const bound = where.unknown ? checkoutBound(f) : '';
      if (bound) {
        f.hit = { ssm: true, jira: true }; // asked here already: the catch-all adds nothing
        verdicts.push(verdict('ask', `This command changes directory first (${where.unknown}), so the guard cannot tell which checkout ${bound} runs in. Run the directory change and ${bound} as separate commands.`));
        continue;
      }
      const d = where.moved && deps.withCwd ? deps.withCwd(where.cwd) : deps;
      if (!contexts.has(d.cwd)) {
        // A subagent's ask, decided here so every tool hands it back (the emitter does it for Claude
        // Code alone; a Grok child would get a prompt, a Cursor subagent a dead-end deny).
        contexts.set(d.cwd, { ...(await context(d)), deadline, sub, agentId: core.subagentId(payload), transcript: payload.transcriptPath, command: cmd, env: deps.env || process.env, handBack: (reason) => core.handBack(payload, reason) });
      }
      const fn = { merge: judgeMerge, close: judgeClose, prWrite: judgePrWrite, api: judgeApi, workflowRun: judgeWorkflowStart, runRerun: judgeRunRerun, push: judgePush, branch: judgeBranch, refWrite: judgeRefWrite, runWrite: judgeRunWrite, worktreeRemove: judgeWorktreeRemove, clean: judgeClean, rm: judgeRm, node: judgeNode, aws: judgeAws }[f.kind];
      verdicts.push(await fn(f.words, contexts.get(d.cwd), d, f));
    }
    verdicts.push(unlocated());
    return combine(verdicts);
  } finally {
    deadline.clear();
  }
}

// The program a found command's judgment reads the checkout for, named for a message, or '' when it
// reads none: an aws call, or a node script no judge looks at (`cd "$DIR" && node build.js`).
// worktree.js is judged by who runs it, wherever it runs.
const JUDGED_SCRIPT = /(?:^|[\\/])(?:jira|jira[.]js|ssm-run[.]js)(?:[\\/]|::[$]data)?$/i;
function checkoutBound(f) {
  if (f.kind === 'aws') return '';
  if (f.kind === 'node') {
    const script = f.words.find((w) => JUDGED_SCRIPT.test(w));
    return script ? `\`${path.basename(script.replace(/(?:[\\/]|::[$]data)$/i, ''))}\`` : '';
  }
  if (f.kind === 'rm') return `\`${f.words[0]}\``;
  return ['merge', 'close', 'prWrite', 'api', 'workflowRun', 'runRerun'].includes(f.kind) ? '`gh`' : '`git`';
}

// A commit or merge the main session makes in a run worktree it moved into (a cd, or -C): the
// coordinator coordinates, and a lead of a fix-mode run makes it, so a review sees it. A session
// opened in a worktree writes there as its own; a directory the guard cannot resolve is judged as
// before (the main session's commits run unasked). Returns the directory written in, or ''.
const COMMIT_WRITERS = new Set(['commit', 'merge', 'cherry-pick', 'revert', 'am', 'pull', 'rebase']);
function runWorktreeWrite(words, cmd, dialects, deps, at) {
  const { sub } = splitGitGlobal(words);
  if (!COMMIT_WRITERS.has(words[sub]) || words.slice(sub + 1).some((a) => a === '--abort' || a === '--quit')) return '';
  const where = core.effectiveCwd(cmd, dialects, deps.cwd, at);
  if (where.unknown) return '';
  let dir = where.cwd;
  for (let i = 1; i < sub; i++) {
    if (words[i] === '-C' || words[i] === '--work-tree') dir = path.resolve(dir, core.msysToNative(words[++i] || ''));
    else if (/^--work-tree=/.test(words[i])) dir = path.resolve(dir, core.msysToNative(words[i].slice('--work-tree='.length)));
  }
  const target = runWorktreeRoot(dir);
  return target && target.toLowerCase() !== runWorktreeRoot(deps.cwd).toLowerCase() ? dir : '';
}
// The run worktree a directory is in (its agent-worktrees/<name> folder), or ''.
function runWorktreeRoot(dir) {
  const parts = path.resolve(dir).split(/[\\/]+/);
  const at = parts.map((s) => s.toLowerCase()).lastIndexOf('agent-worktrees');
  return at !== -1 && parts[at + 1] ? parts.slice(0, at + 2).join(path.sep) : '';
}
// A worktree no lead has written in (no claim there, lib/claim.js), on a temp branch of its own, is the
// main session's own lane (a Solo task, the Grok exception's commits): its commits run unasked from any
// directory (`git -C <worktree> commit`). A lead's lane, or one on a long-lived branch or a detached
// HEAD, still asks.
function judgeRunWrite(words, ctx, deps, f) {
  const { sub } = splitGitGlobal(words);
  const there = deps.withCwd ? deps.withCwd(f.dir) : deps;
  const tryThere = (args) => {
    try {
      return there.git(args);
    } catch {
      return null;
    }
  };
  const branch = tryThere(['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const gitDir = tryThere(['rev-parse', '--absolute-git-dir']);
  const why = !branch || !gitDir ? 'its branch could not be read' : !ctx.isTemp(branch) ? `it has ${branch} checked out, a long-lived branch` : claims.readClaim(gitDir) ? "a lead has worked there (its claim is in the worktree's git dir)" : '';
  if (!why) return ALLOW;
  return verdict('ask', `This \`git ${words[sub]}\` writes in a run worktree (${f.dir}) from the main session, and ${why}. The coordinator coordinates: route this through a fix-mode run, whose lead commits it and whose review sees it, or confirm it. In Grok Build, where you commit each lead's work yourself (the Grok exception), confirm it.`);
}

function combine(verdicts) {
  const worst = verdicts.reduce((a, v) => (RANK[v.decision] > RANK[a] ? v.decision : a), 'allow');
  if (worst === 'allow') return ALLOW;
  const reasons = [...new Set(verdicts.filter((v) => v.decision === worst).map((v) => v.reason))];
  return verdict(worst, reasons.join(' Also: '));
}

// Facts every judge may need, read once. Local git only; nothing here touches the network.
async function context(deps) {
  const tryGit = (args) => {
    try {
      return deps.git(args);
    } catch {
      return null;
    }
  };
  const cfg = deps.config;
  const originHead = (tryGit(['rev-parse', '--abbrev-ref', 'origin/HEAD']) || '').replace(/^origin\//, '') || null;
  // repo.json names the production branch (and `main` is always one). origin/HEAD stands in only when
  // there is no repo.json: a clone of a local checkout points it at whatever that checkout had out,
  // which once made a working branch read as production.
  const production = new Set([cfg.branches.production, 'main', ...(deps.configOk ? [] : [originHead])].filter(Boolean));
  const current = tryGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const email = (tryGit(['config', 'user.email']) || '').toLowerCase();
  return {
    deps,
    cfg,
    production,
    integration: cfg.branches.integration || null,
    current: current && current !== 'HEAD' ? current : null,
    // A detached HEAD reads "HEAD"; a lookup that failed (a timeout, a broken repository) reads
    // nothing, and is no evidence of a detached HEAD.
    currentUnknown: current === null,
    email,
    cloudAgent: email === core.CLOUD_AGENT_EMAIL,
    // A Claude Code cloud session (CLAUDE_CODE_REMOTE): its asks are one-time codes (the emitter), it
    // merges and opens PRs over REST (GitHub's GraphQL is closed to it), and it never deletes Jira issues.
    cloud: core.isCloud(deps.env || process.env),
    host: deps.host,
    originSlug: repoSlug(tryGit(['remote', 'get-url', 'origin'])),
    tryGit,
    isTemp: (b) => repoConfig.isTempBranch(cfg, b),
  };
}

const HUMAN = 'so a human merges this one';

// What a merge state other than CLEAN means (GitHub's mergeStateStatus).
const MERGE_STATES = {
  BLOCKED: 'a branch rule is unmet (a required check, a code owner, a ruleset)',
  BEHIND: 'its head is behind its base, which must be up to date: run the pre-PR sync',
  UNSTABLE: 'a check on its head is failing or still pending',
  DIRTY: 'it has merge conflicts',
  DRAFT: 'it is a draft',
  HAS_HOOKS: 'GitHub runs pre-receive hooks on it, which the guard cannot judge',
};
const ALIAS_HINT = '(If one of those is you under another name, add it once: git config --global --add agent.identity <name-or-email>.)';

// The session developer (lib/merged.js): the merge rule, the own-branch push rule and the deletion
// rule all read authorship against it.
const sessionIds = (ctx, login) => merged.sessionIds(ctx.tryGit, login);

// The gh login, as the merge rule reads it, for when the local identity alone does not cover a commit.
async function ghLogin(ctx, deps) {
  try {
    return String(await ctx.deadline.one(deps.gh(['api', 'user', '--jq', '.login']))).trim();
  } catch {
    return ''; // no login: the local identity stands alone
  }
}

// Who may spawn which subagent. Claude Code's PreToolUse inside a subagent names the caller
// (`agent_type`), and frontmatter `tools: Agent(scout)` is not enforced (spike, 2.1.295), so this is
// where a lead's helpers are limited to the cheap ones. The Agent tool's `model` parameter outranks
// the helper's own pinned model, so nobody passes one to a helper.
const HELPERS = new Set(['scout', 'verifier']);
function judgeSpawn(payload) {
  if (payload.host !== 'claude') return ALLOW;
  const input = payload.input || {};
  const type = typeof input.subagent_type === 'string' && input.subagent_type ? input.subagent_type : 'general-purpose';
  if (HELPERS.has(type) && input.model) {
    return verdict('deny', `The ${type} runs on the model its own file pins (.claude/agents/${type}.md); spawn it again without a model parameter.`);
  }
  if (payload.agentType === 'lead' && !HELPERS.has(type)) {
    return verdict('deny', `A lead spawns only the scout and verifier helpers, which run on cheaper models (this asked for "${type}"). Do that part yourself, or report it to the orchestrator.`);
  }
  return ALLOW;
}

// Claude Code's Workflow tool. Its PreToolUse carries the script (`script`, or a file by `scriptPath`
// or `name`), its `args`, and the session's permission mode, and a deny stops the run (spike S7,
// 2.1.296). Run worktrees come from worktree.js, which checks what it removes, so no workflow passes
// `isolation`; a helper runs on the model its file pins, so none gets one. orchestrate-run's build and
// fix modes write code across a whole run, so they start only from the run plan the developer
// approved: never in plan mode, and `args.approval` must be the sha256 of the plan text in this
// session's last approved ExitPlanMode, with no plan run since; `args.planFile` must be the absolute
// path of that very plan, and every task it launches must be one the plan names. orchestrate-run is
// the .claude/workflows/orchestrate-run.js synced beside this guard, unchanged since the sync,
// launched by its path or its name, or a copy of it at any path (a run's own, which worktree.js
// new-run writes beside its manifest) whose body is byte-identical and differs only in its meta
// name and description, each one literal string (runCopyMatches); the approval checks above still
// run for it. Never an inline script that names itself so. Any other workflow whose agents can write (a lead, a default general-purpose agent, any type
// not known to be read-only) writes code with no approved plan behind it, so it asks; so does one
// whose agents the guard cannot see (no agent( call, a nested workflow, or agent used other than as a
// direct call). A built-in or plugin workflow, by a name with no file here, is left to Claude
// Code's own dialog.
const ORCHESTRATE_REL = '.claude/workflows/orchestrate-run.js';
const READ_ONLY_AGENTS = new Set(['scout', 'verifier', 'reviewer', 'Plan', 'Explore']);
function judgeWorkflow(payload, deps) {
  if (payload.host !== 'claude') return ALLOW;
  if (core.isSubagent(payload)) return verdict('deny', 'A subagent never starts a workflow: report what you need, and the main agent runs it.');
  const input = payload.input || {};
  const args = input.args && typeof input.args === 'object' ? input.args : {};
  const { script, file, error } = workflowScript(input, deps);
  if (error) return verdict('ask', `The guard could not read this workflow's script (${error}), so it cannot check it; confirm it.`);
  // A built-in or plugin workflow by name (deep-research), no file of ours to judge: silence defers to
  // Claude Code's own dialog, which still asks. A hook's ask opens the dialog from the raw input, with
  // no script for a name, and its approval sends `script: ''`, which the tool prefers over the name's
  // own script (2.1.296), so the run fails. The name the approved-plan rules bind is never passed.
  if (!file && typeof input.script !== 'string' && !input.scriptPath && typeof input.name === 'string' && input.name && input.name !== 'orchestrate-run') return ALLOW;
  if (/\bisolation\s*:/.test(script)) {
    return verdict('deny', 'Workflows never pass `isolation`: run worktrees come from `worktree.js`, which checks what it removes. Drop the option.');
  }
  if ((script.match(/\{[^{}]*\}/g) || []).some((o) => /agentType\s*:\s*['"`](?:scout|verifier)['"`]/.test(o) && /\bmodel\s*:/.test(o))) {
    return verdict('deny', 'A helper (scout, verifier) runs on the model its own file pins: drop the model option.');
  }
  // Judged by the file that runs, as workflowScript reads it: an inline script's own meta name proves
  // nothing, and would take the plan-run pass with any agents. A file counts when it is the synced
  // script itself, or a copy at any path whose body is the synced script byte for byte but for its
  // literal meta name and description; where the copy sits is not checked.
  const orchestrate = Boolean(file) && vendoredOrchestrate(file, deps);
  if (!orchestrate) {
    // Any quoted 'lead', not only `agentType: 'lead'`: the type can come through a variable.
    if (/['"`]lead['"`]/.test(script)) return verdict('ask', 'This workflow spawns leads, so it writes code, outside orchestrate-run: nothing ties it to an approved run plan. Confirm it.');
    // Fail closed: agents the guard cannot see may write.
    const hidden = hiddenAgents(script);
    if (hidden) return verdict('ask', `This workflow ${hidden}, so the guard cannot see which agents it starts, outside orchestrate-run: nothing ties it to an approved run plan. Confirm it.`);
    const calls = agentCalls(script);
    if (!calls.length) return verdict('ask', "The guard sees no agent( call in this workflow's script, so it cannot tell whether its agents write files. Confirm it.");
    // A default agent is general-purpose, with edit tools: only a literal read-only type runs unasked.
    const writer = calls.flat().find((type) => !READ_ONLY_AGENTS.has(type));
    if (writer !== undefined) return verdict('ask', `This workflow starts an agent that can write files (${writer ? `agent type ${writer}` : 'no read-only agentType named'}), outside orchestrate-run: nothing ties it to an approved run plan. Confirm it.`);
    return ALLOW;
  }
  if (args.mode !== 'build' && args.mode !== 'fix') return ALLOW; // a plan run writes nothing
  if (payload.permissionMode === 'plan') {
    return verdict('deny', `An orchestrate-run ${args.mode} run writes code, which plan mode forbids: get the run plan approved (ExitPlanMode) first, then launch it.`);
  }
  const approved = approvedPlan(payload.transcriptPath);
  if (approved.error) return verdict('deny', `The guard could not read this session's transcript (${approved.error}), so it cannot tell which run plan was approved; launch the build from the session that got the approval.`);
  if (!approved.plan) return verdict('deny', 'No run plan has been approved in this session: write it, get it approved with ExitPlanMode, then launch with args.approval set to its sha256.');
  if (approved.planRunAfter) return verdict('deny', 'A plan run ran after the last approved run plan, so the plan may have changed: get the new run plan approved, then launch.');
  if (String(args.approval || '').toLowerCase() !== approved.sha) {
    return verdict('deny', 'args.approval is not the sha256 of the run plan the developer last approved (its text with LF line ends, trimmed): launch with the approved plan, or get this one approved.');
  }
  // The hash alone binds nothing the run reads: the plan file its leads are pointed at, and the tasks.
  const planFile = readText(args.planFile, deps);
  if (planFile.error) return verdict('deny', `The guard could not read args.planFile (${planFile.error}), so it cannot tie the run to the approved plan: launch with the absolute path of the approved plan file.`);
  if (planSha(planFile.text) !== approved.sha) {
    return verdict('deny', 'args.planFile is not the run plan the developer last approved (its sha256 differs): launch with the approved plan file, or get this one approved.');
  }
  const unnamed = (Array.isArray(args.tasks) ? args.tasks : []).map((t) => (t && typeof t.id === 'string' ? t.id : '')).filter((id) => !namesTask(approved.plan, id));
  if (unnamed.length) {
    return verdict('deny', `args.tasks launches ${unnamed.map((id) => id || '(a task with no id)').join(', ')}, which the approved run plan never names: launch only the plan's tasks, or get a plan that names them approved.`);
  }
  return ALLOW;
}

// Whether a workflow file is the orchestrate-run.js synced beside this guard (the same file, links
// followed), in the session's repo, not the one a `cd` reached (the orchestrate skill launches it by
// that absolute path from any directory), and unchanged since the sync (its hash in that repo's
// .agent-tooling/lock.json), as jira.js is bound.
function vendoredOrchestrate(file, deps) {
  const real = (p) => {
    try {
      return require('node:fs').realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const base = deps.guardRoot || deps.root || deps.cwd;
  const got = real(file);
  const want = real(path.join(base, ...ORCHESTRATE_REL.split('/')));
  const same = process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;
  if ((deps.lockedAsset ? deps.lockedAsset(ORCHESTRATE_REL, base) : 'unlocked') !== 'match') return false;
  if (same) return true;
  // Any other path: a copy counts when its body is the synced script byte for byte, but for its
  // literal meta name and description (runCopyMatches). Its location is not checked; a run's own copy
  // (worktree.js new-run writes one beside the run's manifest) is the one this is for.
  const fs = require('node:fs');
  try {
    return runCopyMatches(fs.readFileSync(got, 'utf8'), fs.readFileSync(want, 'utf8'));
  } catch {
    return false;
  }
}

// Whether `copy` is `vendored` with only the meta header's `name:` and `description:` changed, each
// still one plain string literal on its own line (meta stays a pure literal: no code can ride in it).
const META_LITERAL = /^ {2}(name|description): (?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'),(\r?)$/;
function runCopyMatches(copy, vendored) {
  const header = (text) => {
    const lines = text.split('\n');
    const end = lines.findIndex((l) => /^\};\r?$/.test(l));
    if (!/^export const meta = \{\r?$/.test(lines[0] || '') || end < 0) return null;
    const seen = new Set();
    const head = lines.slice(0, end + 1).map((l) => {
      const m = META_LITERAL.exec(l);
      if (!m || seen.has(m[1])) return l;
      seen.add(m[1]);
      return `  ${m[1]}: <literal>,${m[2]}`;
    });
    return seen.size === 2 ? head.concat(lines.slice(end + 1)).join('\n') : null;
  };
  const a = header(copy);
  return a !== null && a === header(vendored);
}

// The sha256 the approval is: the text with LF line ends, trimmed (worktree.js approval hashes the same).
function planSha(text) {
  return require('node:crypto').createHash('sha256').update(text.replace(/\r\n/g, '\n').trim()).digest('hex');
}
function readText(file, deps) {
  if (typeof file !== 'string' || !file.trim()) return { error: 'none given' };
  // Every lead reads it from its own worktree: a relative path names another file in each.
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(file)) return { error: `${file}: not an absolute path` };
  try {
    return { text: require('node:fs').readFileSync(path.resolve(deps.cwd, core.msysToNative(file)), 'utf8') };
  } catch (e) {
    return { error: `${file}: ${e.code || e.message}` };
  }
}
// A task id the plan names as a whole word, case aside (plans write "T-run" for the id t-run).
function namesTask(plan, id) {
  if (!id) return false;
  const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_.-])${esc}(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])`, 'i').test(plan);
}

// The agent types each agent( call in a workflow script names, one list per call: a literal type, or
// null for an option that names none (a default general-purpose agent) or names it through a variable.
// String contents are masked first, so a prompt that merely quotes an agentType decides nothing.
function agentCalls(script) {
  const calls = [];
  const start = /(?<![\w$.])agent\s*\(/g;
  for (let m; (m = start.exec(script)); ) {
    let depth = 0;
    let code = '';
    const literals = [];
    for (let i = m.index + m[0].length - 1; i < script.length; i++) {
      const ch = script[i];
      if (ch === "'" || ch === '"' || ch === '`') {
        let j = i + 1;
        let text = '';
        for (; j < script.length && script[j] !== ch; j++) {
          if (script[j] === '\\') j++;
          text += script[j] || '';
        }
        code += `\u0000${literals.length}\u0000`;
        literals.push(text);
        i = j;
        continue;
      }
      code += ch;
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) break;
    }
    const keys = [...code.matchAll(/\bagentType\s*:\s*(?:\u0000(\d+)\u0000)?/g)];
    calls.push(keys.length ? keys.map((k) => (k[1] !== undefined ? literals[Number(k[1])] : null)) : [null]);
  }
  return calls;
}

// Why the script may start agents agentCalls cannot see, or '': a nested workflow( (its agents are
// another script's), or `agent` used other than as a direct agent( call (aliased, passed on, called
// through .call or ?.(), or reached as a property). Words in strings and comments decide nothing.
function hiddenAgents(script) {
  const code = codeOf(script);
  if (/(?<![\w$])workflow(?![\w$])/.test(code)) return 'runs a nested workflow';
  for (const m of code.matchAll(/(?<![\w$])agent(?![\w$])/g)) {
    if (/\.\s*$/.test(code.slice(Math.max(0, m.index - 16), m.index)) || !/^\s*\(/.test(code.slice(m.index + 5, m.index + 64))) return 'uses agent other than as a direct agent( call';
  }
  return '';
}
// The script with the text of every string, template and comment blanked; a template's ${...} stays
// code. ponytail: a regex literal reads as code, so a quote inside one can blank real code; a JS
// parser is the upgrade.
function codeOf(script) {
  let out = '';
  let depth = 0;
  const opens = []; // the brace depth of each template ${ still open
  // Template text from i to its closing backtick or its next ${; returns the index to resume after.
  const text = (i) => {
    let j = i;
    while (j < script.length && script[j] !== '`' && !(script[j] === '$' && script[j + 1] === '{')) j += script[j] === '\\' ? 2 : 1;
    if (script[j] === '$') {
      opens.push(depth++);
      out += '${';
      return j + 1;
    }
    out += '`';
    return j;
  };
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (ch === '/' && script[i + 1] === '/') {
      const end = script.indexOf('\n', i);
      i = end < 0 ? script.length : end - 1;
    } else if (ch === '/' && script[i + 1] === '*') {
      const end = script.indexOf('*/', i + 2);
      i = end < 0 ? script.length : end + 1;
      out += ' ';
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < script.length && script[j] !== ch && script[j] !== '\n') j += script[j] === '\\' ? 2 : 1;
      out += ch + ch;
      i = j;
    } else if (ch === '`') {
      out += '`';
      i = text(i + 1);
    } else if (ch === '}' && opens.length && opens[opens.length - 1] === depth - 1) {
      opens.pop();
      depth--;
      out += '}';
      i = text(i + 1);
    } else {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      out += ch;
    }
  }
  return out;
}

// The workflow's script text: inline, a file by path, or a saved workflow by name (the project's
// .claude/workflows/, then the user's), with the file it was read from. A name found in neither is
// one of Claude Code's own: its text is not ours to check, so it reads as empty.
function workflowScript(input, deps) {
  const fs = require('node:fs');
  if (typeof input.script === 'string') return { script: input.script };
  const candidates = [];
  if (typeof input.scriptPath === 'string' && input.scriptPath) candidates.push(path.resolve(deps.cwd, core.msysToNative(input.scriptPath)));
  else if (typeof input.name === 'string' && /^[\w.-]+$/.test(input.name)) {
    candidates.push(path.join(deps.root || deps.cwd, '.claude', 'workflows', `${input.name}.js`), path.join(require('node:os').homedir(), '.claude', 'workflows', `${input.name}.js`));
  } else return { script: '' };
  for (const file of candidates) {
    try {
      return { script: fs.readFileSync(file, 'utf8'), file };
    } catch (e) {
      if (input.scriptPath) return { error: `${input.scriptPath}: ${e.code || e.message}` };
    }
  }
  return { script: '' };
}

// The plan text of this session's last approved ExitPlanMode, its sha256, and whether an
// orchestrate-run plan run came after it. Read from the transcript, where only Claude Code writes:
// an approval counts only as the result of an ExitPlanMode call, so text quoting the approval
// message (a file read, a grep) proves nothing. Claude Code moves a large result out of the
// transcript: its content becomes a <persisted-output> stub naming the saved file and previewing the
// result's start, while toolUseResult.plan still holds the whole plan, so the preview is read as the
// result (live: the approval of a 55 KB plan refused the very launch it approved).
const PERSISTED = /^<persisted-output>\r?\n[^\n]*\r?\n\r?\nPreview \([^)\n]*\):\r?\n/;
function approvedPlan(transcriptPath) {
  let text;
  try {
    text = require('node:fs').readFileSync(transcriptPath, 'utf8');
  } catch (e) {
    return { error: transcriptPath ? String(e.code || e.message) : 'no transcript path in the hook payload' };
  }
  const exits = new Set();
  let plan = null;
  let planRunAfter = false;
  for (const line of text.split('\n')) {
    if (!/ExitPlanMode|User has approved your plan|orchestrate-run/.test(line)) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    for (const c of (e.message && Array.isArray(e.message.content) && e.message.content) || []) {
      if (c.type === 'tool_use' && c.name === 'ExitPlanMode') exits.add(c.id);
      if (c.type === 'tool_use' && c.name === 'Workflow' && c.input && c.input.args && c.input.args.mode === 'plan' && plan !== null) planRunAfter = true;
      if (c.type === 'tool_result' && exits.has(c.tool_use_id) && !c.is_error && e.toolUseResult && typeof e.toolUseResult.plan === 'string') {
        const said = (typeof c.content === 'string' ? c.content : (Array.isArray(c.content) ? c.content : []).map((p) => (p && p.text) || '').join('')).replace(PERSISTED, '');
        if (/^User has approved your plan/.test(said)) {
          plan = e.toolUseResult.plan;
          planRunAfter = false;
        }
      }
    }
  }
  if (plan === null) return { plan: null };
  return { plan, sha: planSha(plan), planRunAfter };
}

// A merge in another repository (--repo, -R or a PR URL) is judged by THAT repository's own checkout
// when one sits beside this one (same parent folder, origin matching, repo.json present): its
// repo.json (required checks, productionDeploysOnMerge, temp prefixes) and its own review helper
// decide, through the same conditions as a merge here. Null when there is no such checkout.
async function foreignMerge(slug, named, words, ctx, deps) {
  const dir = deps.findCheckout ? deps.findCheckout(slug) : null;
  if (!dir || !deps.withCwd) return null;
  const d2 = deps.withCwd(dir);
  if (!d2.configOk) return null;
  const c2 = { ...(await context(d2)), deadline: ctx.deadline, sub: ctx.sub, agentId: ctx.agentId, transcript: ctx.transcript, command: ctx.command, env: ctx.env, handBack: ctx.handBack };
  if (c2.originSlug !== slug) return null;
  return judgeMerge(words, c2, d2);
}

// The deny when no checkout of that repository carries the toolkit beside this one: names the
// alternative, running the merge from that repository's own checkout.
function noCheckout(slug, named, deps) {
  const parent = path.dirname(path.resolve(deps.root || deps.cwd));
  const dir = path.join(parent, slug.split('/').pop());
  return verdict('deny', `This merges a PR in another repository (${named}), and no checkout of it with the toolkit (a folder beside this one holding .agent-tooling/repo.json, whose origin is ${slug}) was found. Run the merge from that repository's own checkout instead (${dir}: cd there, and run gh pr merge <n> --merge --match-head-commit <head sha> without --repo), or clone it there; otherwise ${HUMAN}.`);
}

async function judgeMerge(words, ctx, deps) {
  // words: gh [options] pr [options] merge ...
  if (ctx.sub) return verdict('deny', 'A subagent never merges a PR: report READY, and the main agent merges it.');
  const m = parseMerge(ghArgs(words, 'pr', 'merge'));
  if (m.disableAuto && !m.methods.length && !m.admin) return ALLOW; // turning auto-merge OFF is safe
  if (m.admin) return verdict('deny', `\`gh pr merge --admin\` bypasses branch protection; agents never use it, ${HUMAN}.`);
  if (m.auto) return verdict('deny', '`gh pr merge --auto` would merge later, after these checks have run; merge only when it is ready, with `--merge --match-head-commit <head sha>`.');
  // A PR URL names its repository itself (`gh pr merge https://github.com/<owner>/<repo>/pull/5` merges
  // there, whatever the checkout), and --repo names one too: two that disagree are refused before any
  // delegation to a sibling checkout (which would judge one repository and merge in the other).
  const url = /^https?:\/\/(?:www\.)?([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/\d+/i.exec(m.selector || '');
  // --repo may carry a scheme and the github.com host (`github.com/o/r`, `https://github.com/o/r`):
  // reduced once to `owner/repo` for both comparisons below.
  const repoSlug = m.repo === null ? null : (m.repo || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^(?:www\.)?github\.com\//, '').replace(/\.git$/, '');
  if (m.repo !== null && url) {
    const named = repoSlug;
    if (url[1].toLowerCase() !== 'github.com' || named !== `${url[2]}/${url[3]}`.toLowerCase()) {
      return verdict('deny', `This merge names two repositories (--repo ${m.repo} and the PR URL ${m.selector}); name only one, with the repository's own checkout as the working directory.`);
    }
  }
  if (m.repo !== null) {
    const slug = repoSlug;
    if (!ctx.originSlug || slug !== ctx.originSlug) return (await foreignMerge(slug, m.repo, words, ctx, deps)) || noCheckout(slug, m.repo, deps);
  }
  // GH_REPO or GH_HOST points gh at another repository, while the checks below would read this
  // one's PR of the same number.
  const ghRepo = ghRepoSet(ctx);
  if (ghRepo) return verdict('deny', `${ghRepo}, so gh may merge a PR in another repository while these checks read this one; the merge rule only covers this repository: drop the variable to merge here, otherwise a human merges it.`);
  if (url) {
    const slug = `${url[2]}/${url[3]}`.toLowerCase();
    if (url[1].toLowerCase() !== 'github.com') return verdict('deny', `This merges a PR in another repository (${url[1]}/${url[2]}/${url[3]}), on another host; the merge rule only covers github.com, ${HUMAN}.`);
    // gh runs in this checkout, and with --delete-branch it may delete a same-named local branch or
    // worktree here: a PR URL for another repository never carries it.
    if ((!ctx.originSlug || slug !== ctx.originSlug) && m.deleteBranch) {
      return verdict('deny', `This merges a PR in another repository (${url[2]}/${url[3]}) by its URL with --delete-branch, and gh may delete a same-named local branch or worktree in this checkout: run the merge from that repository's own checkout (${path.join(path.dirname(path.resolve(deps.root || deps.cwd)), url[3])}), or merge without --delete-branch.`);
    }
    if (!ctx.originSlug || slug !== ctx.originSlug) return (await foreignMerge(slug, `${url[2]}/${url[3]}`, words, ctx, deps)) || noCheckout(slug, `${url[2]}/${url[3]}`, deps);
  }
  if (m.methods.includes('rebase')) return verdict('deny', 'Rebase merges rewrite every commit; the policy merges with `--merge` (or `--squash` for a temp branch nothing is stacked on).');
  if (m.methods.length !== 1) return verdict('deny', 'Name exactly one merge method: `--merge` (or `--squash` for a temp branch nothing is stacked on), plus `--match-head-commit <head sha>`.');
  if (!m.matchHead) return verdict('deny', 'Add `--match-head-commit <head sha>`: it makes GitHub refuse the merge if the PR head moved after these checks ran.');
  if (/[$`(%]/.test(m.matchHead)) return verdict('deny', 'Pass the literal head SHA to `--match-head-commit`: a variable or command substitution cannot be checked against the PR head.');

  const deadline = ctx.deadline;
  try {
    const viewArgs = ['pr', 'view'];
    if (m.selector) viewArgs.push(m.selector);
    if (m.repo) viewArgs.push('--repo', m.repo);
    viewArgs.push('--json', 'number,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,mergeable,mergeStateStatus,reviewDecision,url,commits,statusCheckRollup');
    const [viewRaw, loginRaw, openRaw] = await deadline.all([
      deps.gh(viewArgs),
      deps.gh(['api', 'user', '--jq', '.login']),
      deps.gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,baseRefName,headRefName'].concat(m.repo ? ['--repo', m.repo] : [])),
    ]);
    const pr = JSON.parse(viewRaw);
    const login = String(loginRaw || '').trim().toLowerCase();
    const open = JSON.parse(openRaw);

    if (pr.state !== 'OPEN') return verdict('deny', `PR #${pr.number} is ${String(pr.state).toLowerCase()}, not open.`);
    if (pr.isDraft) return verdict('deny', `PR #${pr.number} is a draft; mark it ready first, ${HUMAN} or do it once it is.`);
    if (pr.isCrossRepository) return verdict('deny', `PR #${pr.number} comes from a fork, ${HUMAN}.`);
    if (pr.mergeable === 'CONFLICTING') return verdict('deny', `PR #${pr.number} has merge conflicts; resolve them on its head branch first.`);
    // A review only a person can give: the agent never stands in for it, and the developer gets the link.
    if (pr.reviewDecision === 'CHANGES_REQUESTED') return verdict('deny', `PR #${pr.number} has changes requested by a reviewer; work them first, ${HUMAN.replace('so ', 'or ')}.`);
    if (pr.reviewDecision === 'REVIEW_REQUIRED') return verdict('deny', `PR #${pr.number} awaits a required approval: give the developer only its link (${pr.url || `PR #${pr.number}`}), and merge once it is approved.`);
    const headIsTemp = ctx.isTemp(pr.headRefName);
    const stacked = open.some((p) => p.baseRefName === pr.headRefName);
    if (m.methods[0] === 'squash' && (!headIsTemp || stacked)) {
      return verdict('deny', `Squash only for a temp branch nothing is stacked on (${pr.headRefName} ${headIsTemp ? 'has a PR stacked on it' : 'is long-lived'}); use \`--merge\`.`);
    }
    if (String(m.matchHead).toLowerCase() !== String(pr.headRefOid).toLowerCase()) {
      return verdict('deny', `--match-head-commit ${m.matchHead} is not PR #${pr.number}'s head (${pr.headRefOid}); re-run the checks on the current head.`);
    }
    if (m.deleteBranch && !headIsTemp) {
      return verdict('deny', `--delete-branch would delete ${pr.headRefName}, a long-lived branch; only temp branches are deleted after a merge.`);
    }
    if (m.deleteBranch && stacked) {
      return verdict('deny', `--delete-branch would delete ${pr.headRefName}, which another open PR is stacked on, and GitHub would close that PR; merge without it, and delete the branch once the stack is in.`);
    }
    if (m.deleteBranch) {
      // gh deletes the local branch too, with -D: commits only it holds would go with it.
      const local = ctx.tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${pr.headRefName}`]);
      if (local && ctx.tryGit(['merge-base', '--is-ancestor', local, pr.headRefOid]) === null) {
        return verdict('deny', `Your local ${pr.headRefName} holds commits PR #${pr.number} does not, and --delete-branch would delete them; push or drop them first, or merge without --delete-branch.`);
      }
    }

    // Authorship: every author and co-author must be the session developer (sessionIds). A cloud
    // agent's identity is the agent itself, so there the check means nothing; it asks at the end
    // instead.
    if (!ctx.cloudAgent) {
      const ids = sessionIds(ctx, login);
      if (!login && !ctx.email) return verdict('ask', 'Could not establish who the session developer is (no gh login, no git user.email), so authorship cannot be checked.');
      // gh lists at most 100 commits per PR, so beyond that some would go unchecked.
      if ((pr.commits || []).length >= 100) return verdict('ask', `PR #${pr.number} has 100 or more commits, more than the guard can read, so their authorship cannot all be checked.`);
      const strangers = new Set();
      for (const c of pr.commits || []) {
        for (const a of c.authors || []) {
          const keys = [a.login, a.email].map((s) => String(s || '').toLowerCase()).filter(Boolean);
          if (!keys.some((k) => ids.has(k))) strangers.add(a.login || a.email || a.name || 'unknown');
        }
        for (const t of String(c.messageBody || '').matchAll(merged.CO_AUTHOR)) {
          if (!ids.has(t[2].toLowerCase())) strangers.add(t[1] || t[2]);
        }
      }
      if (strangers.size) {
        return verdict('deny', `PR #${pr.number} has commits by ${[...strangers].slice(0, 5).join(', ')}, not only the session developer, ${HUMAN}. ${ALIAS_HINT}`);
      }
    }

    const required = ctx.cfg.ci.requiredChecks || [];
    if (!deps.configOk || !required.length) {
      return verdict('ask', `Required CI checks are not configured (.agent-tooling/repo.json ci.requiredChecks), so "CI is green" cannot be verified for PR #${pr.number}.`);
    }
    const rollup = pr.statusCheckRollup || [];
    const notGreen = [];
    for (const name of required) {
      const runs = rollup.filter((c) => (c.name || c.context) === name);
      const ok = runs.length && runs.every((c) => String(c.conclusion || c.state || '').toUpperCase() === 'SUCCESS');
      if (!ok) notGreen.push(`${name}: ${runs.length ? runs.map((c) => c.conclusion || c.status || c.state).join('/') : 'missing'}`);
    }
    if (notGreen.length) return verdict('deny', `Required CI is not green on PR #${pr.number}'s head (${notGreen.join('; ')}). Merge once it is.`);

    const ready = await deadline.one(deps.mergeReady(pr.number, pr.headRefOid));
    if (!ready.ready) {
      // Still reviewing is "not yet", which a human may judge; open findings are a confirmed "no".
      // Unverified is what a cloud session cannot read (its review threads, GraphQL only): asked, never
      // denied, so the developer can look at the PR page and confirm.
      const unverified = Array.isArray(ready.kinds) && ready.kinds.includes('unverified');
      const inProgress = Array.isArray(ready.kinds) && ready.kinds.length > 0 && ready.kinds.every((k) => k === 'in-progress' || k === 'unverified');
      return verdict(inProgress ? 'ask' : 'deny', `The review loop is not done on PR #${pr.number} (${(ready.reasons || ['not ready']).join('; ')}). ${inProgress ? (unverified ? 'Its review threads cannot be read from here: check on the PR page that none is open, then confirm (or wait for CodeRabbit to finish and retry).' : 'Wait for CodeRabbit to finish, then retry.') : `Finish it, or ${HUMAN.replace('so ', '')}.`}`);
    }
    // GitHub's own word that every branch protection is met: CLEAN. UNSTABLE is a check CI does not
    // require failing or still pending (required CI is green above): an agent merges only with every
    // check green, so it denies, into any base. UNKNOWN (or none) is GitHub still working it out;
    // anything else is a protection still unmet.
    const state = String(pr.mergeStateStatus || '').toUpperCase();
    if (state !== 'CLEAN') {
      if (!state || state === 'UNKNOWN') return verdict('ask', `GitHub has not worked out yet whether PR #${pr.number} can merge (merge state ${state || 'missing'}); retry in a minute, or confirm.`);
      if (state === 'HAS_HOOKS') {
        return verdict('ask', `GitHub reports PR #${pr.number} as ${state}: ${MERGE_STATES[state]}; confirm the merge into ${pr.baseRefName}.`);
      } else {
        return verdict('deny', `GitHub reports PR #${pr.number} as ${state}, not CLEAN: ${MERGE_STATES[state] || 'a branch protection is not met'}. ${state === 'UNSTABLE' ? 'Retry once every check on the head is green.' : 'Merge once it reads CLEAN.'}`);
      }
    }
    if (ctx.cloudAgent) {
      return verdict('ask', `PR #${pr.number} passes every check the guard can run, but this session is a Cursor cloud agent (cursoragent@cursor.com), so it cannot check that the commits are only the developer's; confirm the merge.`);
    }
    // A merge that deploys production is a production deploy: it asks, once.
    if (ctx.production.has(pr.baseRefName) && ctx.cfg.branches.productionDeploysOnMerge === true) {
      return verdict('ask', `PR #${pr.number} merges into ${pr.baseRefName}, and a merge there deploys production (repo.json branches.productionDeploysOnMerge); confirm the deploy. This prompt is the one confirmation it needs: answering it merges.`);
    }
    return ALLOW;
  } catch (e) {
    return verdict('ask', `Could not verify the merge rule for this PR (${String((e && e.message) || e).slice(0, 160)}). Check it yourself: only your commits, CI green, review loop done, GitHub's merge state CLEAN.`);
  }
}

// `gh pr close` deletes the head branch with -d / --delete-branch, unmerged by definition. Short flags
// are read as gh reads them: -d alone or in a cluster, and -c (a comment) takes the rest of its word or
// the next one, so the d in `-cd` is the comment's text.
function closeDeletes(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a.startsWith('--')) {
      const name = a.split('=')[0];
      if (name === '--delete-branch') return true;
      if ((name === '--comment' || name === '--repo') && !a.includes('=')) i++;
      continue;
    }
    if (!/^-[A-Za-z]/.test(a)) continue;
    for (let j = 1; j < a.length; j++) {
      if (a[j] === 'd') return true;
      if (a[j] === 'c' || a[j] === 'R') {
        if (j === a.length - 1) i++;
        break;
      }
    }
  }
  return false;
}

function judgeClose(words) {
  if (!closeDeletes(ghArgs(words, 'pr', 'close'))) return ALLOW;
  return verdict('ask', '`gh pr close --delete-branch` deletes the head branch with its work unmerged; close the PR without it, and delete the branch separately once you are sure.');
}

// Reopening a PR, marking it ready or retargeting it (`gh pr edit --base`) ships work, which is the
// main agent's job (opening one is denied by the PR guard, merging one above).
function judgePrWrite(words, ctx) {
  if (!ctx.sub) return ALLOW;
  const verb = words.slice(words.indexOf('pr') + 1).find((w) => ['reopen', 'ready', 'edit'].includes(w));
  if (verb === 'edit' && !words.some((w) => /^(?:--base(?:=|$)|-B)/.test(w))) return ALLOW;
  return verdict('deny', `A subagent never ${verb === 'edit' ? 'retargets' : verb === 'ready' ? 'marks ready' : 'reopens'} a PR: report READY, and the main agent ships it.`);
}

// gh api's options: lib/gh-rest.js parseApi, shared with the PR guard.
const parseApi = (args) => ghRest.parseApi(args);

const API_OPENS_PR = 'This API call opens or reopens a PR, which skips the PR checks; use `gh pr create` (or `gh pr reopen`) so they are judged.';
const API_SUB_PR = 'A subagent never changes a PR through the API (open, reopen, retarget, ready, merge or close): report READY, and the main agent ships it.';

function judgeApi(words, ctx, deps) {
  const text = words.join(' ');
  const api = parseApi(ghArgs(words, 'api'));
  const effective = api.method || (api.fields.length || api.input !== null ? 'POST' : 'GET');
  // The endpoint is the one positional argument, however it is spelled (`graphql`, `/graphql`, a full
  // URL). A word "graphql" anywhere else once switched the REST checks off.
  const endpoint = (api.positional[0] || '').replace(/[?#].*$/, '');
  // gh sends an absolute URL as written, with the host's stored token: over http:// that is the token in cleartext.
  if (/^http:\/\//i.test(endpoint)) return verdict('deny', 'This API call names an http:// URL, so gh would send your token in cleartext; use https:// or a path such as repos/{owner}/{repo}/...');
  if (/^(?:https?:\/\/[^/\s]+)?\/?(?:api\/)?graphql\/?$/i.test(endpoint)) {
    if (/\b(createPullRequest|reopenPullRequest)\b/.test(text)) return verdict('deny', API_OPENS_PR);
    if (ctx.sub && /\bmutation\b/.test(text) && /PullRequest/.test(text)) return verdict('deny', API_SUB_PR);
    if (/\b(mergePullRequest|enablePullRequestAutoMerge|enqueuePullRequest|mergeBranch|createCommitOnBranch|createRef|updateRef|updateRefs|deleteRef)\b/.test(text)) {
      return verdict('deny', 'This GraphQL call merges a PR, commits to a branch or moves a ref, which skips the merge and push checks; use `gh pr merge` / `git push` so they are judged.');
    }
    if (/\b(createBranchProtectionRule|updateBranchProtectionRule|deleteBranchProtectionRule)\b/.test(text)) {
      return verdict('ask', 'This GraphQL call changes branch protection; confirm it.');
    }
    if (api.input !== null || api.fields.some((f) => /^query=@/.test(f)) || words.some((w) => /^@/.test(w))) {
      return verdict('ask', 'This GraphQL call reads its query from a file the guard cannot inspect; confirm it does not merge a PR or move a ref.');
    }
    return ALLOW;
  }
  if (effective !== 'GET') {
    const started = apiWorkflowStart(endpoint, ctx, deps);
    if (started) return started;
    // A Claude Code cloud session has no GraphQL, so no `gh pr create`: it opens a PR over REST, judged
    // exactly as that is (the PR guard judges the open). It never merges, so a REST merge stays denied
    // there as on a laptop (below); on a laptop the open stays denied too.
    const pulls = ghRest.pullsEndpoint(endpoint);
    if (ctx.cloud && !ctx.sub && pulls && pulls.rest === '' && effective === 'POST') return ALLOW;
    if (/(?:^|\/)pulls\/?$/.test(endpoint)) return verdict('deny', API_OPENS_PR);
    if (ctx.sub && /(?:^|\/)pulls(?:\/|$)/.test(endpoint)) return verdict('deny', API_SUB_PR);
    if (/\/pulls\/[^/\s]+\/merge\b/.test(text) || /\/merges\b/.test(text)) {
      return verdict('deny', 'This API call merges, which skips the merge checks; use `gh pr merge <n> --merge --match-head-commit <sha>` so it is judged.');
    }
    if (/\/git\/refs\b/.test(text)) {
      return verdict('deny', 'This API call creates, moves or deletes a ref, which skips the push checks; use `git push` so it is judged.');
    }
    if (/\/contents\//.test(text)) {
      return verdict('ask', 'This API call commits a file straight to a branch, which skips the push checks; confirm which branch it writes to.');
    }
    if (/\/(branches\/[^/\s]+\/protection|rulesets)\b/.test(text) || words.some((w) => /^\/?repos\/[^/\s]+\/[^/\s]+\/?$/.test(w))) {
      return verdict('ask', 'This API call changes repository settings or branch protection; confirm it.');
    }
  }
  return ALLOW;
}

// ---- Production workflows ------------------------------------------------------------------------
// repo.json `productionWorkflows` names the workflow files that reach production (a deploy, a
// rollback, infrastructure). Starting one, or anything the guard cannot tell apart from one, asks in
// every tool (Cursor: a one-time code), and a subagent hands it back. With no list, nothing changes.

// Where the main agent would be asked, a subagent hands the action back to it, in every tool.
const askOrHandBack = (ctx, reason) => (ctx.sub ? verdict('deny', ctx.handBack(reason)) : verdict('ask', reason));

// The list, lower-cased: { list }, { none } (no list, or no repo.json at all: nothing changes), or
// { broken } when repo.json exists but cannot be read, so a typo there cannot switch the guard off.
// Where the command runs has no list (a `cd` out of the session's repo, to a parent folder or a
// sibling repo), the session repo's list still holds: its production workflows can be started from
// there with -R or the API, and the folder's own workflows cannot tell them apart, so they ask.
function productionList(deps) {
  if (deps.configOk) {
    const list = (deps.config.productionWorkflows || []).map((f) => f.toLowerCase());
    if (list.length) return { list };
  } else if (!deps.configMissing) return { broken: deps.configError || 'it could not be read' };
  // A broken session repo.json reads { broken }: a typo there must not switch the list off after a cd.
  const s = deps.sessionList ? deps.sessionList() : [];
  if (!Array.isArray(s)) return { broken: (s && s.broken) || 'it could not be read' };
  const session = s.map((f) => f.toLowerCase());
  return session.length ? { list: session } : { none: true };
}
const brokenConfig = (why) => `.agent-tooling/repo.json cannot be read (${why}), so the guard cannot tell whether this starts a production workflow; confirm it, and fix repo.json.`;

// gh workflow run's options (and gh run rerun's -R), read as gh's flag library reads them: a value
// flag (-r/--ref, -f/--raw-field, -F/--field, -R/--repo) attached (`-Rx`, `-R=x`, `--ref=x`) or
// separate, the booleans (--json, -h/--help), and `--` ending the options. The selector is the first
// other word. A boolean takes a value only after `=` (`--help=false`, `-h=0` run the command), read
// as Go's strconv.ParseBool reads it, and the last one counts; a value gh refuses is not help.
const RUN_SHORT_VALUE = new Set(['r', 'f', 'F', 'R']);
const RUN_LONG_VALUE = new Set(['--ref', '--raw-field', '--field', '--repo']);
const GO_TRUE = new Set(['1', 't', 'T', 'TRUE', 'true', 'True']);
function parseWorkflowRun(args) {
  const r = { selector: null, repo: null, help: false };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const next = () => (i + 1 < args.length ? args[++i] : '');
    if (a === '--') {
      if (r.selector === null && i + 1 < args.length) r.selector = args[i + 1];
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq === -1 ? a : a.slice(0, eq);
      if (name === '--help') r.help = eq === -1 || GO_TRUE.has(a.slice(eq + 1));
      if (!RUN_LONG_VALUE.has(name)) continue;
      const value = eq !== -1 ? a.slice(eq + 1) : next();
      if (name === '--repo') r.repo = value;
      continue;
    }
    if (/^-[A-Za-z]/.test(a)) {
      for (let j = 1; j < a.length; j++) {
        if (!RUN_SHORT_VALUE.has(a[j]) && a[j + 1] === '=') {
          if (a[j] === 'h') r.help = GO_TRUE.has(a.slice(j + 2));
          break; // a boolean given a value takes the rest of the word
        }
        if (a[j] === 'h') r.help = true;
        if (!RUN_SHORT_VALUE.has(a[j])) continue; // a boolean (or one gh refuses)
        const value = a.slice(j + 1).replace(/^=/, '') || next();
        if (a[j] === 'R') r.repo = value;
        break; // a value flag takes the rest of the word
      }
      continue;
    }
    if (r.selector === null) r.selector = a;
  }
  return r;
}

// GH_REPO or GH_HOST, set in the command or already in the environment gh inherits from the hook's
// process, or ''. Any case: Windows' variable names are case-insensitive, so `$env:gh_repo=...`,
// `set gh_repo=...` and Git Bash's `gh_repo=...` all set GH_REPO there.
function ghRepoSet(ctx) {
  if (/\bGH_(?:REPO|HOST)\b/i.test(ctx.command || '')) return 'GH_REPO or GH_HOST is set in the command';
  const env = ctx.env || {};
  if (Object.keys(env).some((k) => /^GH_(?:REPO|HOST)$/i.test(k) && env[k])) return 'GH_REPO or GH_HOST is set in the environment gh inherits';
  return '';
}

// -R, GH_REPO or GH_HOST naming another repository: this repo's list says nothing about its
// workflows. '' when the command stays in this one.
function otherRepoNamed(ctx, repo) {
  const ghRepo = ghRepoSet(ctx);
  if (ghRepo) return ghRepo;
  if (repo === null) return '';
  const slug = String(repo).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^github\.com\//, '').replace(/\.git$/, '').replace(/\/+$/, '');
  return ctx.originSlug && slug === ctx.originSlug ? '' : `-R ${repo} names another repository`;
}

// The workflow files that reach production: the listed ones, plus every local workflow that calls
// one through `uses: ./.github/workflows/<file>`, followed transitively (a rollback that runs the
// deploy, a nightly that runs the rollback).
function productionFiles(list, workflows) {
  const prod = new Set(list);
  for (let grew = true; grew; ) {
    grew = false;
    for (const w of workflows) {
      const f = w.file.toLowerCase();
      if (!prod.has(f) && w.calls.some((c) => prod.has(c.toLowerCase()))) {
        prod.add(f);
        grew = true;
      }
    }
  }
  return prod;
}

// What a selector starts, as gh resolves it: a number is a workflow id, a name ending in .yml or
// .yaml a file (its basename), anything else a display name (case-insensitive, as gh compares).
// { production, why }, { unknown, why } when the guard cannot tell, or {} for a workflow that does
// not reach production.
function classifyWorkflow(selector, list, workflows) {
  const s = String(selector || '').trim();
  if (!s) return { unknown: true, why: 'it names no workflow, so gh would choose one' };
  if (/[$%`]/.test(s)) return { unknown: true, why: `${s} is a variable` };
  if (/^\d+$/.test(s)) return { unknown: true, why: `${s} is a workflow id` };
  const prod = productionFiles(list, workflows);
  if (/[.]ya?ml$/i.test(s)) {
    const file = s.split(/[\\/]/).pop().toLowerCase();
    if (prod.has(file)) return { production: true, why: file };
    if (workflows.some((w) => w.file.toLowerCase() === file)) return {};
    return { unknown: true, why: `.github/workflows/ here has no ${file}` };
  }
  const named = workflows.filter((w) => w.name && w.name.trim().toLowerCase() === s.toLowerCase());
  if (!named.length) return { unknown: true, why: `no workflow here is named "${s}"` };
  const hit = named.find((w) => prod.has(w.file.toLowerCase()));
  return hit ? { production: true, why: `"${s}" (${hit.file})` } : {};
}

function startVerdict(selector, list, ctx, deps) {
  const c = classifyWorkflow(selector, list, deps.workflows ? deps.workflows() : []);
  if (c.production) return askOrHandBack(ctx, `This starts ${c.why}, a production workflow (.agent-tooling/repo.json productionWorkflows, or a workflow that calls one); confirm it.`);
  if (c.unknown) return askOrHandBack(ctx, `This starts a workflow the guard cannot tell apart from a production one (${c.why}); confirm it.`);
  return ALLOW;
}

function judgeWorkflowStart(words, ctx, deps) {
  const pl = productionList(deps);
  if (pl.none) return ALLOW;
  const run = parseWorkflowRun(ghArgs(words, 'workflow', 'run'));
  if (run.help) return ALLOW;
  if (pl.broken) return askOrHandBack(ctx, brokenConfig(pl.broken));
  const elsewhere = otherRepoNamed(ctx, run.repo);
  if (elsewhere) return askOrHandBack(ctx, `This starts a workflow, and ${elsewhere}, whose production workflows this repo's list does not cover; confirm it.`);
  return startVerdict(run.selector, pl.list, ctx, deps);
}

// A rerun repeats a run whose workflow the guard cannot see offline, so with a list every one asks.
function judgeRunRerun(words, ctx, deps) {
  const pl = productionList(deps);
  if (pl.none) return ALLOW;
  if (parseWorkflowRun(ghArgs(words, 'run', 'rerun')).help) return ALLOW;
  if (pl.broken) return askOrHandBack(ctx, brokenConfig(pl.broken));
  return askOrHandBack(ctx, '`gh run rerun` runs a workflow run again, and the guard cannot tell offline whether it is one of the production workflows this repo lists (repo.json productionWorkflows); confirm it.');
}

// The same starts through the REST API: a workflow dispatch, a repository dispatch (it starts every
// workflow listening for it) and the rerun endpoints. Null when the call is none of those.
function apiWorkflowStart(endpoint, ctx, deps) {
  const ep = endpoint.replace(/^https?:\/\/[^/]+/i, '').replace(/^\/+/, '').replace(/^api\/v3\//i, '');
  const dispatch = /^repos\/([^/]+)\/([^/]+)\/actions\/workflows\/([^/]+)\/dispatches\/?$/i.exec(ep);
  const repoDispatch = /^repos\/[^/]+\/[^/]+\/dispatches\/?$/i.test(ep);
  const rerun = /(?:^|\/)actions\/(?:runs\/[^/]+\/(?:rerun|rerun-failed-jobs)|jobs\/[^/]+\/rerun)\/?$/i.test(ep);
  if (!dispatch && !repoDispatch && !rerun) return null;
  const pl = productionList(deps);
  if (pl.none) return null;
  if (pl.broken) return askOrHandBack(ctx, brokenConfig(pl.broken));
  if (rerun) return askOrHandBack(ctx, 'This API call reruns a workflow run, and the guard cannot tell offline whether it is one of the production workflows this repo lists (repo.json productionWorkflows); confirm it.');
  if (repoDispatch) return askOrHandBack(ctx, 'This API call sends a repository dispatch, which starts every workflow listening for it, production ones included (repo.json productionWorkflows); confirm it.');
  const slug = `${dispatch[1]}/${dispatch[2]}`.toLowerCase();
  const elsewhere = /^[{:]owner\}?\/[{:]repo\}?$/.test(slug) ? otherRepoNamed(ctx, null) : slug === ctx.originSlug ? '' : `${slug} is another repository`;
  if (elsewhere) return askOrHandBack(ctx, `This API call starts a workflow, and ${elsewhere}, whose production workflows this repo's list does not cover; confirm it.`);
  let wf = dispatch[3];
  try {
    wf = decodeURIComponent(wf);
  } catch {
    // a malformed escape: judged as written (an unknown file asks)
  }
  return startVerdict(wf, pl.list, ctx, deps);
}

// The repo's own workflows, [{ file, name, calls }], from .github/workflows/*.yml|*.yaml, read lightly
// (no YAML parser): `name` is the first top-level `name:` (quotes and a trailing comment dropped; a
// block scalar reads as null), `calls` the local workflows its jobs run (`uses: ./.github/workflows/x`).
// ponytail: only a file's first 256 KB is read, so a `uses:` past that is missed (none comes close).
const WORKFLOW_READ_MAX = 256 * 1024;
function readWorkflows(root) {
  const fs = require('node:fs');
  const dir = path.join(root, '.github', 'workflows');
  let files;
  try {
    files = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && /[.]ya?ml$/i.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
  return files.map((file) => {
    let text = '';
    try {
      const fd = fs.openSync(path.join(dir, file), 'r');
      try {
        const buf = Buffer.alloc(WORKFLOW_READ_MAX);
        text = buf.subarray(0, fs.readSync(fd, buf, 0, WORKFLOW_READ_MAX, 0)).toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // unreadable: no name and no calls, so a selector by name asks
    }
    const calls = [...text.matchAll(/^[ \t]*(?:-[ \t]+)?uses:[ \t]*['"]?\.\/\.github\/workflows\/([^'"\s#@]+)/gm)].map((m) => m[1]);
    return { file, name: workflowName(text), calls };
  });
}

function workflowName(text) {
  const m = /^name:[ \t]*(.*?)[ \t]*\r?$/m.exec(text);
  if (!m) return null;
  const quoted = /^(['"])(.*?)\1/.exec(m[1]);
  const v = quoted ? quoted[2] : m[1].replace(/\s+#.*$/, '').trim();
  return !v || /^[|>]/.test(v) ? null : v;
}

async function judgePush(words, ctx, deps) {
  const { sub, foreignDir, pushOverride } = splitGitGlobal(words);
  const p = parsePush(words.slice(sub + 1));
  // The main agent lands a subagent's work by the sha the verifier passed; a subagent's own push
  // could land something nobody verified.
  if (ctx.sub && !p.dryRun) return verdict('deny', 'A subagent never pushes: report READY with your head sha, and the main agent pushes the verified sha.');
  if (foreignDir) return verdict('ask', 'This push runs against another directory (-C / --git-dir / --work-tree), which the guard cannot judge from here.');
  if (pushOverride) return verdict('ask', 'This push overrides push/remote configuration with -c, so the guard cannot tell where it goes; confirm it.');
  if (p.dryRun) return ALLOW;
  if (p.mirror || p.all) return verdict('deny', 'Pushing every ref (--mirror / --all) can overwrite production and long-lived branches; push the one branch you mean.');
  if (p.prune) return verdict('deny', '`git push --prune` deletes remote branches that have no local copy, long-lived ones included; delete temp branches one by one.');

  const remote = p.positional[0] || null;
  const specs = p.positional.slice(1);
  if (remote && remote !== 'origin') {
    return verdict('ask', `This pushes to "${remote}", not origin; the guard only knows origin's branches.`);
  }

  // The destinations: explicit refspecs, or the current branch under push.default.
  const targets = [];
  if (!specs.length) {
    if (p.tags) return verdict('ask', 'This pushes tags (a release action); confirm it.');
    if (!ctx.current && ctx.currentUnknown) {
      return verdict('ask', 'Could not read which branch is checked out, so the guard cannot tell where a bare `git push` goes; name the branch (`git push origin <branch>`), or confirm it.');
    }
    if (!ctx.current) return ALLOW; // detached with no refspec: git itself refuses
    let dst = ctx.current;
    const mode = (ctx.tryGit(['config', 'push.default']) || 'simple').trim();
    // Configuration that sends a bare `git push` somewhere other than the current branch on origin.
    if (mode === 'matching') return verdict('ask', 'push.default is "matching", so a bare `git push` updates every branch that has a same-named branch on origin; name the branch instead.');
    const pushRemote = ctx.tryGit(['config', `branch.${ctx.current}.pushRemote`]) || ctx.tryGit(['config', 'remote.pushDefault']);
    if (pushRemote && pushRemote.trim() !== 'origin') return verdict('ask', `A bare \`git push\` here goes to "${pushRemote.trim()}", not origin; the guard only knows origin's branches.`);
    if (ctx.tryGit(['config', '--get-all', 'remote.origin.push'])) return verdict('ask', 'origin has custom push refspecs (remote.origin.push), so a bare `git push` may update other branches; name the branch instead.');
    if (mode === 'upstream' || mode === 'tracking') {
      const merge = ctx.tryGit(['config', `branch.${ctx.current}.merge`]);
      if (merge) dst = refKind(merge).name;
    }
    targets.push({ src: 'HEAD', dst, force: p.force, del: p.del });
  } else {
    for (const s of specs) {
      const r = parseRefspec(s);
      if (p.del) targets.push({ src: '', dst: r.src, force: false, del: true });
      else targets.push({ src: r.src, dst: r.dst === null ? (r.src === 'HEAD' ? ctx.current : r.src) : r.dst, force: p.force || r.force, del: r.del });
    }
  }
  if (p.tags) targets.push({ tag: true });

  const verdicts = [];
  for (const t of targets) verdicts.push(await judgePushTarget(t, ctx, deps));
  return combine(verdicts);
}

async function judgePushTarget(t, ctx, deps) {
  if (t.tag) return verdict('ask', 'This pushes tags (a release action); confirm it.');
  if (!t.dst) return verdict('ask', 'Could not tell which branch this push updates; confirm it.');
  const ref = refKind(t.dst);
  if (ref.kind === 'tag') return verdict('ask', `This pushes the tag ${ref.name} (a release action); confirm it.`);
  if (ref.kind === 'other') return verdict('ask', `This pushes ${ref.name}, which is not a branch; confirm it.`);
  const dst = ref.name;
  if (/^\$|%|\{/.test(dst)) return verdict('ask', `The push destination "${dst}" is a variable the guard cannot resolve; confirm which branch it is.`);
  // A bare source name that is a tag, not a branch, pushes the tag.
  if (!t.del && t.src && t.src !== 'HEAD' && !t.src.startsWith('refs/') && ctx.tryGit(['show-ref', '--verify', '--quiet', `refs/tags/${t.src}`]) !== null && ctx.tryGit(['show-ref', '--verify', '--quiet', `refs/heads/${t.src}`]) === null) {
    return verdict('ask', `This pushes the tag ${t.src} (a release action); confirm it.`);
  }

  if (ctx.production.has(dst)) {
    return verdict('deny', `This ${t.del ? 'deletes' : 'pushes to'} ${dst}, the production branch. Agents never push to or delete it; changes reach it only through a merged PR.`);
  }
  // Every deletion form, `:branch` refspecs included.
  if (t.del) return judgeDeletion(dst, ctx, deps, 'remote');
  if (t.force) return verdict('ask', `This force-pushes ${dst}, which rewrites its history on origin; confirm it.`);

  const src = t.src === 'HEAD' || !t.src ? 'HEAD' : t.src;
  if (ctx.integration && dst === ctx.integration) {
    // Only the back-merge: a fast-forward whose new commits are all already on production.
    const prod = [...ctx.production].find((b) => ctx.tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${b}`]) !== null);
    const ff = ctx.tryGit(['merge-base', '--is-ancestor', `refs/remotes/origin/${dst}`, src]) !== null;
    const extra = prod ? ctx.tryGit(['rev-list', '--count', src, '--not', `refs/remotes/origin/${dst}`, `refs/remotes/origin/${prod}`]) : null;
    if (ff && extra !== null && Number(extra) === 0) return ALLOW;
    return verdict('ask', `This pushes to ${dst}, the integration branch, with commits that are not ${ff ? 'all on production' : 'a fast-forward'}. Only the production back-merge goes there directly (a fast-forward runs unasked; a merge-commit one is confirmed once); everything else goes through a PR.`);
  }
  if (dst === ctx.current) return ALLOW;
  // A temp branch origin does not have yet: creating it overwrites nobody's work.
  if (ctx.isTemp(dst) && ctx.tryGit(['ls-remote', 'origin', `refs/heads/${dst}`]) === '') return ALLOW;
  // Every other branch, a temp one included (feature/, fix/ and chore/ are people's branches too).
  const why = await notOwnFastForward(src, dst, ctx, deps);
  if (!why) return ALLOW;
  return verdict('ask', `This pushes to ${dst}, which is not your current branch, and is not a fast-forward the guard can confirm is only yours (${why}); confirm it is yours to update.`);
}

// A fast-forward of the developer's own branch runs unasked: the routine post-merge sync of a
// working branch from another worktree, for one. It needs no force (asked above), origin's tip (as
// last fetched) an ancestor of what is pushed, and that tip and every commit the push adds authored
// and co-authored only by the session developer. A stale remote-tracking ref costs nothing: if origin
// moved, git refuses a push that is not a fast-forward of its real tip, and one that is adds only
// commits read here. Returns why the push does not qualify, or null when it does.
const MAX_PUSH_COMMITS = 200;
async function notOwnFastForward(src, dst, ctx, deps) {
  if (ctx.cloudAgent) return "a cloud agent's identity is the agent itself, so authorship cannot be checked";
  const tip = `refs/remotes/origin/${dst}`;
  if (ctx.tryGit(['rev-parse', '--verify', '--quiet', tip]) === null) return `origin/${dst} is not known here`;
  // A shallow clone's history stops at its graft, so `git log` could miss commits the push adds.
  const shallow = ctx.tryGit(['rev-parse', '--is-shallow-repository']);
  if (shallow !== 'false') return shallow === 'true' ? 'this is a shallow clone, so not every commit the push adds can be read' : 'could not tell whether this clone is shallow';
  if (ctx.tryGit(['merge-base', '--is-ancestor', tip, src]) === null) return `not a fast-forward of origin/${dst}`;
  const count = ctx.tryGit(['rev-list', '--count', `--max-count=${MAX_PUSH_COMMITS + 1}`, src, '--not', tip]);
  if (count !== null && Number(count) > MAX_PUSH_COMMITS) return `it adds more than ${MAX_PUSH_COMMITS} commits, more than the guard reads`;
  const added = ctx.tryGit(['log', merged.LOG_FORMAT, `--max-count=${MAX_PUSH_COMMITS + 1}`, src, '--not', tip]);
  const head = ctx.tryGit(['log', merged.LOG_FORMAT, '-1', tip]);
  if (count === null || added === null || head === null) return 'its commits could not be read';
  const commits = merged.parseLog(added);
  // A separator byte inside a commit message splits its record, and a co-author could hide in the
  // second half; git's own count says whether the records are the commits.
  if (commits.length !== Number(count)) return 'a commit message holds a field-separator byte, so its commits could not be read unambiguously';
  commits.push(...merged.parseLog(head));
  let who = merged.strangers(commits, sessionIds(ctx, ''));
  // The gh login too, as the merge rule reads it, only when the local identity is not enough.
  if (who.size) who = merged.strangers(commits, sessionIds(ctx, await ghLogin(ctx, deps)));
  if (who.size) return `it carries commits by ${[...who].slice(0, 5).join(', ')}, not only yours. ${ALIAS_HINT}`;
  return null;
}

// Deleting a branch, remote (`push --delete` / `:b`) or local (`branch -D`). Only a temp branch, and
// only once lib/merged.js proves its work merged into a lasting branch (or a PR merged into production
// or integration). Remotely, origin's LIVE tip is what gets deleted, so that is what is judged, and
// every commit the branch carries must be the developer's: a teammate's merged branch is theirs to
// delete, even with the developer's commit on top.
async function judgeDeletion(name, ctx, deps, where, force = true) {
  if (ctx.production.has(name)) return verdict('deny', `Agents never delete ${name}, the production branch.`);
  if (ctx.integration && name === ctx.integration) return verdict('deny', `Agents never delete ${name}, the integration branch.`);
  if (!ctx.isTemp(name)) {
    return verdict('deny', `${name} is a long-lived branch (no temp prefix: ${ctx.cfg.branches.tempPrefixes.join(', ')}); agents never delete those.`);
  }
  const worktrees = ctx.tryGit(['worktree', 'list', '--porcelain']) || '';
  if (worktrees.split(/\r?\n/).includes(`branch refs/heads/${name}`)) {
    // A refusal stops the whole command, its harmless steps too (a `git worktree remove` before it).
    return verdict('deny', `${name} is checked out in a worktree; remove the worktree first (worktree.js remove checks its ignored files). Nothing in this command ran: run each step as its own command; \`worktree.js remove\` deletes the branch when safe.`);
  }
  if (where === 'remote') {
    try {
      const raw = await ctx.deadline.one(deps.gh(['pr', 'list', '--state', 'open', '--base', name, '--json', 'number', '--limit', '5']));
      const prs = JSON.parse(raw);
      if (prs.length) return verdict('deny', `${name} is the base of open PR #${prs[0].number}; deleting it would close that PR.`);
    } catch (e) {
      return verdict('ask', `Could not check whether an open PR targets ${name} (${String((e && e.message) || e).slice(0, 120)}); confirm before deleting it.`);
    }
  }
  if (!force) return ALLOW; // `git branch -d` refuses an unmerged branch by itself
  let tip;
  if (where === 'remote') {
    const live = ctx.tryGit(['ls-remote', 'origin', `refs/heads/${name}`]);
    if (live === null) return verdict('ask', `Could not read ${name}'s tip on origin, so the guard cannot tell what the deletion would lose; confirm it.`);
    tip = (live.split(/\s+/)[0] || '').trim();
    if (!tip) return ALLOW; // not on origin: nothing to lose (git will say so)
    if (ctx.tryGit(['cat-file', '-e', `${tip}^{commit}`]) === null) {
      return verdict('ask', `${name} on origin is at ${tip.slice(0, 12)}, which this clone has not fetched, so its work cannot be checked; run git fetch, then retry.`);
    }
  } else {
    tip = ctx.tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
    if (tip === null) return ALLOW; // nothing to lose (git will say so)
  }
  const refs = merged.lastingRefs({ production: [...ctx.production], integration: ctx.integration, current: ctx.current, isTemp: ctx.isTemp });
  // Locally, the checked-out branch counts as it stands, pushed or not.
  if (where === 'local' && ctx.current && !ctx.isTemp(ctx.current)) refs.push(`refs/heads/${ctx.current}`);
  let m;
  try {
    m = await merged.provablyMerged(tip, {
      tryGit: ctx.tryGit,
      refs,
      bases: [...ctx.production, ctx.integration].filter(Boolean),
      mergedPrs: async () => JSON.parse(await ctx.deadline.one(deps.gh(['pr', 'list', '--head', name, '--state', 'merged', '--json', 'headRefOid,baseRefName', '--limit', '20']))),
    });
  } catch (e) {
    return verdict('ask', `Could not check whether ${name}'s work is merged (${String((e && e.message) || e).slice(0, 120)}); confirm it can be deleted.`);
  }
  if (!m.merged) return verdict('ask', `${name}'s work is not merged into production, the integration branch or your working branch on origin, nor by a merged PR into either; confirm it can be deleted.`);
  if (where === 'remote') {
    // Every commit the branch carries, its tip included (lib/merged.js branchCommits): the
    // developer's fix or merge on top of a teammate's branch does not make it theirs.
    const commits = merged.branchCommits(ctx.tryGit, tip, refs);
    let who = commits && merged.strangers(commits, sessionIds(ctx, ''));
    if (who && who.size) who = merged.strangers(commits, sessionIds(ctx, await ghLogin(ctx, deps)));
    if (who === null) return verdict('ask', `Could not read who made ${name}'s commits; confirm it is yours to delete.`);
    if (who.size) return verdict('ask', `${name} carries commits by ${[...who].slice(0, 3).join(', ')}, not you; a teammate's branch is theirs to delete. ${ALIAS_HINT}`);
  }
  return ALLOW;
}

async function judgeBranch(words, ctx, deps) {
  const { sub } = splitGitGlobal(words);
  const args = words.slice(sub + 1);
  let del = false;
  let force = false;
  let remoteTracking = false;
  let moveOrCopy = false;
  const names = [];
  for (const a of args) {
    const long = a.startsWith('--') ? gitLong(a, ['delete', 'force', 'remotes', 'move', 'copy']) : null;
    if (long === 'delete') del = true;
    else if (long === 'force') force = true;
    else if (long === 'remotes') remoteTracking = true;
    else if (long === 'move' || long === 'copy') moveOrCopy = true;
    else if (/^-[A-Za-z]+$/.test(a)) {
      if (a.includes('d')) del = true;
      if (a.includes('D')) {
        del = true;
        force = true;
      }
      if (a.includes('f')) force = true;
      if (a.includes('r')) remoteTracking = true;
      if (/[mc]/.test(a)) moveOrCopy = true;
      if (/[MC]/.test(a)) {
        moveOrCopy = true;
        force = true;
      }
    } else if (!a.startsWith('-')) names.push(a);
  }
  // Forcing, renaming or copying a branch moves a ref the run did not create: the main agent's job.
  if (ctx.sub && (moveOrCopy || (force && !del))) {
    return verdict('deny', 'A subagent never forces, renames or copies a branch (`git branch -f/-m/-M/-c/-C`): commit on your own branch, and report anything else to the main agent.');
  }
  // A forced rename or copy onto an existing branch overwrites it: that branch is deleted, in effect.
  if (moveOrCopy) {
    const dest = names[names.length - 1];
    if (!force || !dest || ctx.tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${dest}`]) === null) return ALLOW;
    return judgeDeletion(dest, ctx, deps, 'local', true);
  }
  if (!del || remoteTracking) return ALLOW; // listing / creating, or a local tracking ref
  const verdicts = [];
  for (const n of names) verdicts.push(await judgeDeletion(n, ctx, deps, 'local', force));
  return combine(verdicts);
}

// Commands that write refs or move HEAD. A subagent writes refs only inside its own run worktree, on
// a temp branch, as that worktree's one writer: never in a main checkout (the developer's), never on
// a long-lived branch, never forcing a branch to a new place, and never through the stash, which
// every worktree of a repository shares. The main session is judged only on `update-ref` here (a
// commit or merge it makes in a run worktree is judgeRunWrite's).
async function judgeRefWrite(words, ctx, deps) {
  const { sub, foreignDir } = splitGitGlobal(words);
  const verb = words[sub];
  const args = words.slice(sub + 1);
  if (!ctx.sub) return verb === 'update-ref' ? judgeUpdateRef(args, ctx, deps) : ALLOW;
  if (verb === 'update-ref') return verdict('deny', 'A subagent never moves refs with `git update-ref`: commit on your own branch, and report anything else to the main agent.');
  if (foreignDir) return verdict('deny', 'A subagent runs git inside its own worktree: `cd` there first instead of using -C / --git-dir / --work-tree, so the guard can tell which checkout this writes to.');
  if (verb === 'stash') {
    if (['list', 'show'].includes(args[0])) return ALLOW; // reading it writes nothing
    return verdict('deny', 'Every worktree of a repository shares one stash, so another agent could pop your entry or you theirs: commit work in progress on your own branch instead.');
  }
  if (verb === 'checkout' || verb === 'switch') {
    const why = checkoutTarget(verb, args, ctx);
    if (why) return verdict('deny', why);
  }
  const dirs = (ctx.tryGit(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']) || '').split(/\r?\n/);
  if (dirs.length !== 2) return verdict('deny', 'Could not tell whether this is a main checkout or a run worktree, and a subagent writes refs only in its own worktree; run it from inside that worktree.');
  const same = (a, b) => (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b));
  if (same(dirs[0], dirs[1])) {
    return verdict('deny', `A subagent never writes refs in a main checkout (${deps.cwd}): that one is the developer's. Work only inside your own run worktree, and report anything that must happen here to the main agent.`);
  }
  if (ctx.currentUnknown) return verdict('deny', 'Could not read which branch this worktree has checked out, and a subagent writes only on its own temp branch; check the worktree, then retry.');
  if (ctx.current && !ctx.isTemp(ctx.current)) {
    return verdict('deny', `A subagent writes only on its own temp branch, and ${ctx.current} is long-lived. Report READY with your branch, and the main agent lands it.`);
  }
  // One writer per worktree: the first subagent to write here claims it, and another one is refused
  // while that claim is fresh (a relaunched lead must not write over one still running). A claim ends
  // with its owner (lib/claim.js): a finished workflow agent, or one gone quiet.
  if (ctx.agentId) {
    const held = claims.readClaim(dirs[0]);
    if (held && held.agent !== ctx.agentId && claims.isFresh(held, Date.now(), ctx.transcript)) {
      const mins = Math.max(1, Math.round((Date.now() - held.at) / 60000));
      let lock = '';
      try {
        lock = require('node:fs').readFileSync(path.join(dirs[0], 'locked'), 'utf8');
      } catch {}
      const m = /agent-run (\S+) task (\S+)/.exec(lock);
      const release = m ? `runs \`node .claude/scripts/worktree.js release ${m[1]} ${m[2]}\`` : `runs \`node .claude/scripts/worktree.js release --worktree "${deps.cwd}"\` from its repo's main checkout (this worktree is outside a run)`;
      return verdict('deny', `HAND BACK: Another agent (${held.agent}) holds this worktree's claim (its last ref write was ${mins} min ago), and two writers would overwrite each other's work. Do not retry, and do not ask the main agent to run this command for you. Report it: the main agent stops that agent's run if it is still live, ${release}, and relaunches this lane, whose next lead commits the work.`);
    }
    try {
      claims.writeClaim(dirs[0], ctx.agentId, Date.now(), ctx.transcript);
    } catch {
      // A claim that cannot be written protects nothing, but blocks nothing either.
    }
  }
  return ALLOW;
}

// Why a subagent's checkout or switch is refused, or ''. Forcing a branch to a new place
// (`checkout -B`, `switch -C`) is; so is checking out an existing long-lived branch, which would make
// the rest of the same command write there. A new branch's start point (`switch -c wt/x main`) and
// the paths after `--` are not checkouts of a branch.
function checkoutTarget(verb, args, ctx) {
  const create = verb === 'checkout' ? ['-b', '--orphan'] : ['-c', '--create', '--orphan'];
  let creating = false;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    const long = a.startsWith('--') ? gitLong(a, ['create', 'force-create', 'orphan', 'detach', 'force']) : null;
    if ((verb === 'checkout' && /^-[A-Za-z]*B/.test(a)) || (verb === 'switch' && (/^-[A-Za-z]*C/.test(a) || long === 'force-create'))) {
      return `A subagent never resets a branch to a new place (\`git ${verb} ${verb === 'checkout' ? '-B' : '-C'}\`): create a new temp branch, or report it to the main agent.`;
    }
    if (long === 'detach' || (verb === 'switch' && a === '-d')) return '';
    if (create.includes(a) || (long && create.includes(`--${long}`))) {
      creating = true;
      if (!a.includes('=')) i++; // the new branch's name
      continue;
    }
    if (!a.startsWith('-')) positional.push(a);
  }
  if (creating) return '';
  const branch = positional.find(
    (w) => !ctx.isTemp(w) && (ctx.tryGit(['rev-parse', '--verify', '--quiet', `refs/heads/${w}`]) !== null || (verb === 'switch' && ctx.tryGit(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${w}`]) !== null)),
  );
  return branch ? `A subagent works only on its own temp branch, and ${branch} is long-lived; stay on yours, and report anything that needs ${branch} to the main agent.` : '';
}

// `git update-ref -d refs/heads/<b>` deletes a branch, so it meets the deletion rules; `--stdin` reads
// updates (deletions included) the guard cannot see.
function judgeUpdateRef(args, ctx, deps) {
  if (args.includes('--stdin')) return verdict('ask', '`git update-ref --stdin` reads its ref updates from input the guard cannot see, deletions included; confirm it.');
  if (!args.includes('-d')) return ALLOW;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-m') i++;
    else if (!args[i].startsWith('-')) positional.push(args[i]);
  }
  const ref = positional[0] || '';
  return ref.startsWith('refs/heads/') ? judgeDeletion(ref.slice('refs/heads/'.length), ctx, deps, 'local', true) : ALLOW;
}

function atRiskVerdict(dir, ctx, deps, what) {
  const r = deps.atRisk(dir);
  if (r.error) {
    // A path that does not exist: `git worktree remove` refuses it by itself. Anything else that
    // could not be checked is a question for a human, never a silent pass.
    if (what.startsWith('Removing the worktree') && !require('node:fs').existsSync(dir)) return ALLOW;
    return verdict('ask', `${what}: the guard could not check its gitignored files (${r.error}); confirm nothing there is lost.`);
  }
  if (!r.atRisk.length && !r.truncated) return ALLOW;
  const list = r.atRisk.slice(0, 10).join(', ') + (r.atRisk.length > 10 || r.truncated ? ', …' : '');
  return verdict('ask', `${what} would delete gitignored files that are not rebuildable and not already in the main checkout: ${list}. Copy them to the same paths in the main checkout first (\`node .claude/scripts/worktree.js remove\` checks this), then retry.`);
}

function judgeWorktreeRemove(words, ctx, deps) {
  const { sub } = splitGitGlobal(words);
  const args = words.slice(sub + 2);
  // `-f` in any cluster: `-ff` (force twice) also removes a locked worktree.
  if (args.some((a) => (a.startsWith('--') && gitLong(a, ['force']) === 'force') || /^-[A-Za-z]*f/.test(a))) {
    return verdict('ask', '`git worktree remove --force` discards uncommitted work and ignored files; confirm it.');
  }
  const target = args.find((a) => !a.startsWith('-'));
  if (!target) return ALLOW;
  return atRiskVerdict(path.resolve(deps.cwd, target), ctx, deps, `Removing the worktree ${target}`);
}

function judgeClean(words) {
  const { sub } = splitGitGlobal(words);
  const args = words.slice(sub + 1);
  // The short flags, read as git reads them: `-e` takes the rest of its word, or the next word, as an
  // exclude pattern, so the `n` in `-enode` is no dry run. `--exclude` takes the next word too.
  let short = '';
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break; // the rest are paths, whatever they look like
    if (a.startsWith('--')) {
      const long = gitLong(a, ['dry-run', 'exclude']);
      if (long === 'dry-run') dryRun = true;
      if (long === 'exclude' && !a.includes('=')) i++;
      continue;
    }
    if (!/^-[A-Za-z]/.test(a)) continue;
    for (let j = 1; j < a.length; j++) {
      if (a[j] === 'e') {
        if (j === a.length - 1) i++;
        break;
      }
      short += a[j];
    }
  }
  if (/n/.test(short) || dryRun) return ALLOW;
  if (/[xX]/.test(short)) {
    return verdict('ask', '`git clean -x/-X` deletes gitignored files (.env files, local data), which git status never shows. Run it with -n first to see the list, then confirm.');
  }
  return ALLOW;
}

function exitWorktree(payload, deps) {
  const input = payload.input || {};
  if (input.action !== 'remove') return ALLOW;
  if (input.discard_changes) return verdict('ask', 'ExitWorktree with discard_changes deletes uncommitted work in this worktree; confirm it.');
  return atRiskVerdict(deps.cwd, null, deps, 'Removing this worktree');
}

// Deleting a run worktree's directory by hand skips worktree.js's checks (gitignored files, a running
// agent's claim, commits on a detached HEAD). So a delete aimed at agent-worktrees/ itself or at one
// worktree in it asks; deleting INSIDE a worktree (its dist/ or node_modules/) is ordinary work.
function judgeRm(words, ctx, deps) {
  for (const t of words.slice(1).filter((w) => !w.startsWith('-'))) {
    if (/[*?$%`{]/.test(t)) {
      if (!/agent-worktrees/i.test(t)) continue;
      return verdict('ask', `This deletes ${t}, a pattern under agent-worktrees/ the guard cannot resolve; remove run worktrees with \`node .claude/scripts/worktree.js remove <run> <task>\` (or sweep), which checks them first, or confirm.`);
    }
    // Resolved, so a relative target that names a worktree's root (`rm -rf .` inside one) counts too.
    const parts = path.resolve(deps.cwd, core.msysToNative(t)).split(/[\\/]+/).filter(Boolean);
    const at = parts.map((s) => s.toLowerCase()).lastIndexOf('agent-worktrees');
    if (at !== -1 && parts.length - at <= 2) {
      return verdict('ask', `This deletes ${t}, ${parts.length - at === 1 ? 'every run worktree' : 'a run worktree'} under agent-worktrees/, by hand: that skips the checks for gitignored files, a running agent's claim and commits on a detached HEAD. Use \`node .claude/scripts/worktree.js remove <run> <task>\` (or sweep), or confirm.`);
    }
  }
  return ALLOW;
}

// The word a JavaScript runtime runs as its main module (`node x.js`, `node -r m x.js`, `bun run
// x.js`), or -1 when it runs none: `-e`, `-p` and `--check` run no file of theirs (`node --check
// worktree.js` only parses it), and every word after the main module is that script's argument.
// ponytail: node's value-taking options are a list; a value-taking option it does not know reads
// its value as the main module. Add the option here when one bites.
const NODE_NO_MAIN = new Set(['-e', '--eval', '-p', '--print', '-pe', '-c', '--check', '-h', '--help', '-v', '--version', '-i', '--interactive', '--v8-options']);
const NODE_VALUE = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--env-file-if-exists', '--input-type', '--title', '--inspect-port', '--watch-path', '--disable-warning', '--redirect-warnings', '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--test-skip-pattern']);
function mainModule(words) {
  let i = 1;
  if (/^(?:bun|deno)(?:[.]exe)?$/i.test(path.basename(words[0] || '')) && words[1] === 'run') i = 2;
  for (; i < words.length; i++) {
    const w = words[i];
    if (w === '--') return i + 1 < words.length ? i + 1 : -1;
    if (!w.startsWith('-') || w === '-') return w === '-' ? -1 : i;
    if (NODE_NO_MAIN.has(w.split('=')[0])) return -1;
    if (NODE_VALUE.has(w)) i++;
  }
  return -1;
}

// worktree.js changes worktrees, branches and the run manifest for a whole run, so only the main agent
// runs it; a subagent may list a run and take the suite lock. Only a runtime running it as its main
// module counts, with the word after it as the subcommand: a command that merely names the file
// (`node --check worktree.js`, an argument of another script) runs nothing of it.
const WORKTREE_SUBAGENT_OK = new Set(['list', 'suite']);
const WORKTREE_SCRIPT = /(?:^|[\\/])worktree(?:[.]js)?(?:[\\/]|::[$]data)?$/i;
function judgeWorktreeJs(words, ctx) {
  if (!ctx.sub) return ALLOW;
  const i = mainModule(words);
  if (i === -1 || !WORKTREE_SCRIPT.test(words[i]) || WORKTREE_SUBAGENT_OK.has(words[i + 1])) return ALLOW;
  return verdict('deny', `A subagent never runs \`worktree.js ${words[i + 1] || ''}\`: worktrees, branches and the run manifest are the main agent's. Report what you need, and it runs it.`);
}

// jira.js deletes Jira issues for good (Jira keeps no trash), with the developer's own credentials.
// Only the synced copy runs (this checkout's .claude/scripts/jira.js, as lock.json hashed it), so an
// edited one, say one that logs the token, never does; and every run but help, a search (a read) or a
// write is confirmed. The
// script is found the way Node resolves a main module, not by its spelling: `jira` without .js, a
// trailing slash and Windows' `::$DATA` stream suffix all load the same file.
const JIRA_REL = '.claude/scripts/jira.js';
const JIRA_HELP = new Set(['-h', '--help', 'help']);
function judgeJiraJs(words, ctx, deps, f) {
  const fs = require('node:fs');
  // Real paths, so a Windows short name (C:\Users\NAME~1\...) and the long one git reports agree.
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const isFile = (p) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const want = real(path.join(deps.root || deps.cwd, ...JIRA_REL.split('/')));
  const isWant = (p) => (process.platform === 'win32' ? real(p).toLowerCase() === want.toLowerCase() : real(p) === want);
  // The jira.js file a word makes Node load, or null. A bare `jira` that loads no such file is just a
  // word (an argument to some other script).
  const script = (w) => {
    const abs = path.resolve(deps.cwd, core.msysToNative(w)).replace(/::[$]data$/i, '');
    if (/^jira[.]js$/i.test(path.basename(abs))) return abs; // jira.test.js does not match
    if (!/^jira$/i.test(path.basename(abs))) return null;
    if (isFile(abs)) return abs; // Node loads an extensionless file before trying .js
    return isFile(`${abs}.js`) || isWant(`${abs}.js`) ? `${abs}.js` : null;
  };
  const files = words.map(script);
  const i = files.findIndex(Boolean);
  if (i === -1) return ALLOW; // some other script
  f.hit.jira = true; // located, so judged below whatever its verdict: the catch-all counts it
  const same = isWant(files[i]);
  if (!same || (deps.lockedAsset ? deps.lockedAsset(JIRA_REL) : 'unlocked') !== 'match') {
    return verdict('deny', `Only this checkout's synced ${JIRA_REL}, unchanged since the sync (its hash in .agent-tooling/lock.json), runs: it works with the developer's Jira credentials. Run \`node ${JIRA_REL} ...\` from the repo, and restore an edited copy with Marshal's sync.`);
  }
  const args = words.slice(i + 1);
  if (args.every((a) => JIRA_HELP.has(a))) return ALLOW;
  // A search only reads (one plain line per issue): unasked for every agent, a subagent included.
  if (args[0] === 'search') return ALLOW;
  if (JIRA_WRITES.has(args[0])) return judgeJiraWrite(args, ctx, deps);
  // A cloud session has no Jira credentials, and a delete is for good: it stays a laptop step.
  if (ctx.cloud) return verdict('deny', `Jira deletes stay on the laptop: \`jira.js ${args.join(' ')}\` works with the developer's own Jira credentials, which a cloud session never has. Note the keys to delete in the task, and run it from a laptop session.`);
  return askOrHandBack(ctx, `\`jira.js ${args.join(' ')}\` deletes Jira issues for good (Jira keeps no trash), with the developer's own credentials; confirm the keys first.`);
}

// jira.js's writes (a comment, a move, a create, an edit) run unasked for the main agent, as the
// Atlassian connector's routine writes do: a "Track it in Jira?" yes covers them. A create is judged
// exactly as the Jira create guard judges an MCP create (check-jira-create.js judgeJiraJsCreate, on
// the fields jira.js itself parses). A subagent's write is handed back, as the Jira guard hands back
// its MCP writes, and a cloud session has no Jira credentials.
const JIRA_WRITES = new Set(['comment', 'move', 'create', 'edit']);
function judgeJiraWrite(args, ctx, deps) {
  const call = `jira.js ${args.join(' ')}`.slice(0, 300);
  if (ctx.cloud) return verdict('deny', `Jira writes stay on the laptop: \`${call}\` works with the developer's own Jira credentials, which a cloud session never has. Note what Jira needs for the laptop session.`);
  if (ctx.sub) return verdict('deny', `HAND BACK: Jira is the main agent's job: a subagent never writes to Jira, so this did not run. Report to the main agent the exact command (\`${call}\`); it runs it unasked only on an issue its own task tracks, and asks the developer otherwise.`);
  if (args[0] !== 'create') return ALLOW;
  let judged;
  try {
    const parsed = require('../scripts/jira.js').parse(args);
    if (parsed.error || parsed.help) return ALLOW; // jira.js refuses it before any request
    const read = (a) => {
      try {
        return String(deps.git(['config', ...a]) || '').trim();
      } catch {
        return ''; // not set
      }
    };
    const loaded = { ok: deps.configOk !== false, missing: Boolean(deps.configMissing), error: deps.configError || null, config: deps.config };
    const dev = { name: read(['user.name']), ids: [read(['user.email']), ...read(['--get-all', 'agent.identity']).split(/\r?\n/)].filter(Boolean) };
    judged = require('./check-jira-create.js').judgeJiraJsCreate(parsed.opts, { loaded, dev });
  } catch (e) {
    return verdict('ask', `The Jira create guard could not judge \`${call}\` (${String((e && e.message) || e).slice(0, 80)}); confirm it.`);
  }
  return judged.decision === 'allow' ? ALLOW : verdict(judged.decision, judged.reason);
}

// `f.hit` records which of the two scripts a judge located in this call, for judgeUnlocated.
const judgeNode = (words, ctx, deps, f) => {
  f.hit = {};
  return combine([judgeSsmRun(words, ctx, deps, f), judgeWorktreeJs(words, ctx), judgeJiraJs(words, ctx, deps, f)]);
};

function judgeSsmRun(words, ctx, deps, f) {
  const i = words.findIndex((w) => /ssm-run\.js$/.test(w));
  if (i === -1) return ALLOW; // some other node script
  f.hit.ssm = true; // located, so judged here (or left to Grok's list below): the catch-all counts it
  // Grok gates prod with its permission list. Claude Code's ask rule is built from the MAIN checkout's
  // repo.json, so a target that exists only in a worktree's (or a script path spelled another way) would
  // run unasked in every mode: the hook asks for any target repo.json does not mark non-production.
  if (ctx.host !== 'cursor' && ctx.host !== 'claude') return ALLOW;
  if (!ctx.sub && ssmReadCheck(words, i, ctx, deps, f)) return ALLOW; // a subagent never touches production EC2
  // A --read check that is not allowed above is judged by its target, as the same call without --read.
  const alias = (words[i + 1] === '--read' ? words[i + 2] : words[i + 1]) || '';
  const targets = (ctx.cfg.ec2 && ctx.cfg.ec2.targets) || {};
  const t = Object.prototype.hasOwnProperty.call(targets, alias) ? targets[alias] : null;
  if (t && t.tier && t.tier !== 'prod') return ALLOW;
  const why = `ssm-run.js ${alias || '<target>'} runs on a production box (or one the repo config does not mark as non-production); confirm it.`;
  return ctx.host === 'claude' ? askOrHandBack(ctx, why) : verdict('ask', why);
}

// A `--read` check runs unasked on any target, production included (read-only checks on
// production are fine), because ssm-run.js itself refuses, before it sends
// anything, every command but its fixed read-only forms (READ_FORMS). So the guard only makes sure that
// script is what judges it: --read is the first argument of this checkout's synced ssm-run.js (its
// lock.json hash, as jira.js is bound, so a widened allowlist never runs unasked), the script is the
// runtime's first word (an option such as -e or -r runs other code first), every word after --read is
// plain text (PowerShell runs a `(...)` argument, and a quote or escape hides what the shell sees),
// nothing comes before the call on the line (a variable such as NODE_OPTIONS or the AWS CLI's path, an
// `export`, a `sudo`, a function named node or a wrapper changes what runs), and
// the line holds no $, backtick or process substitution: each can run another command before the script
// does, in a place the tokenizer drops (a redirection's target) or reads as plain words (`<(...)`).
// Anything else is judged as before, and each other ssm-run.js call on a compound line on its own.
const SSM_REL = '.claude/scripts/ssm-run.js';
const SSM_READ_WORD = /^[A-Za-z0-9 ._:+\/-]*$/;
function ssmReadCheck(words, i, ctx, deps, f) {
  if (!f || (ctx.command || '').slice(0, f.start).trim() !== '') return false;
  if (i !== 1 || words[i + 1] !== '--read' || !words.slice(i + 2).every((w) => SSM_READ_WORD.test(w)) || /[$`]|[<>]\(/.test(ctx.command || '')) return false;
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const want = real(path.join(deps.root || deps.cwd, ...SSM_REL.split('/')));
  const got = real(path.resolve(deps.cwd, core.msysToNative(words[i])));
  const same = process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;
  return same && (deps.lockedAsset ? deps.lockedAsset(SSM_REL) : 'unlocked') === 'match';
}

// A call no judge located. The finder reads a call to ssm-run.js or jira.js only as a JavaScript
// runtime at a command position, past the wrappers guard-core's PREFIX lists. Spelled any other way
// the call runs with no judge looking: behind a wrapper PREFIX does not know (`env -i node ...`,
// `sudo -E ...`, `exec`, `setsid`, `ionice`, `xargs`), by a path to the runtime or a quoted runtime
// (`/usr/bin/node ...`, `"node" ...`), as the script itself (`./.claude/scripts/ssm-run.js ...`),
// without its extension, in another case, or in a command substitution inside the arguments of a
// call that was judged. So every mention of a script that the command carries, beyond one per call a
// judge located (judgeNode marks it in `f.hit`; each such call takes away the first mention in its
// own text), asks, or is handed back for a subagent: a call the guard cannot read is judged as an
// unrecognised production call. A mention left on a line made only of read-only and git or gh
// commands (`git add`, `git diff`, `cat`, a commit message), with no `$`, backtick or process
// substitution on it, only names the script, and runs nothing: the toolkit's own work is full of those.
// ponytail: text matching, not a sandbox. A name that is built (`s=ssm; node .../$s-run.js`) holds
// a `$` and so asks, one built without any is not seen, and the reader list is a list: another
// command that only names the script asks until it is added here.
const NAMES_ONLY = new Set(['git', 'gh', 'cat', 'grep', 'rg', 'ls', 'head', 'tail', 'wc', 'diff', 'echo', 'printf', 'stat', 'cd', 'get-content', 'select-string', 'get-childitem', 'write-output', 'write-host', 'test-path', 'set-location']);
const UNLOCATED = [
  {
    key: 'ssm',
    // `ssm-run`, `ssm-run.js`, `ssm-run.js/`, `ssm-run.js::$DATA`: not ssm-run.test.js or ssm-run-x.
    mention: /ssm-run(?:\.js)?(?![\w.-])/i,
    hosts: ['cursor', 'claude'], // as judgeSsmRun: Grok gates production with its permission list
    verdict: (who, deps) => {
      const why = 'This command names ssm-run.js, but not as a call the guard can read (behind a wrapper such as env, sudo or xargs, through a path to node or a quoted runtime, as the script itself, or inside a command substitution), so it cannot tell which box it reaches. It may run on a production box: confirm it, or run it as `node .claude/scripts/ssm-run.js <target> ...` at the start of a command.';
      return deps.host === 'claude' ? askOrHandBack(who, why) : verdict('ask', why);
    },
  },
  {
    key: 'jira',
    // `jira.js` and the script's own path without its extension, but not jira.test.js, jira-milestones.js
    // or a skills/jira folder.
    mention: /(?<![\w-])jira\.js(?![\w.-])|[\\/]scripts[\\/]jira(?![\w.-])/i,
    verdict: (who, deps) =>
      core.isCloud(deps.env || process.env)
        ? verdict('deny', "Jira deletes stay on the laptop: this command names jira.js, which works with the developer's own Jira credentials, which a cloud session never has. Note the keys to delete in the task, and run it from a laptop session.")
        : askOrHandBack(who, 'This command names jira.js, but not as a call the guard can read (behind a wrapper such as env, sudo or xargs, through a path to node or a quoted runtime, as the script itself, or inside a command substitution), and jira.js deletes Jira issues for good (Jira keeps no trash), with the developer\'s own credentials; confirm it, or run it as `node .claude/scripts/jira.js ...` at the start of a command.'),
  },
];

function judgeUnlocated(cmd, dialects, found, who, deps) {
  const verdicts = [];
  for (const spec of UNLOCATED) {
    if (spec.hosts && !spec.hosts.includes(deps.host)) continue;
    let text = cmd;
    for (const f of found) {
      const m = f.kind === 'node' && f.hit && f.hit[spec.key] ? spec.mention.exec(cmd.slice(f.start, f.end)) : null;
      if (m) text = blank(text, f.start + m.index, f.start + m.index + m[0].length);
    }
    if (spec.mention.test(text) && (dialects.length ? dialects : ['posix']).some((d) => leftOver(text, d, spec.mention))) verdicts.push(spec.verdict(who, deps));
  }
  return combine(verdicts);
}

// A heredoc body is data (a commit message that names the script) unless an interpreter reads it:
// `node - <<'EOF'`, `bash <<'EOF'` and `cat <<'EOF' | sh` run it, so there it is code, and read as such.
const INTERPRETER = /(?<![\w-])(?:node(?:js)?|bun|deno|(?:ba|z|da|k)?sh|python[\d.]*|perl|ruby|php|pwsh|powershell|cmd|eval|source|xargs)(?![\w-])/i;
// What a git or gh command can run besides git: an alias that starts with `!`, `--exec`, and the like.
const GIT_RUNS = /\balias\.[^\s=]*(?:=|\s+)["']?!|\s--exec\b|\bsubmodule\s+foreach\b|\bbisect\s+run\b|\bfilter-branch\b|\balias\s+set\b/i;

// Whether the text, its heredoc bodies set aside, still names the script and that is not all it does.
function leftOver(text, dialect, mention) {
  const ps = dialect === 'powershell';
  const [strip, scan] = ps ? [core.stripHereStringsPS, core.scanQuotesPS] : [core.stripHeredocs, core.scanQuotes];
  const bodiesGone = ps ? strip(text) : heredocs(text).reduce((t, d) => blank(t, d.start, d.termEnd), text);
  const s = INTERPRETER.test(scan(bodiesGone).masked) ? text : strip(text);
  if (!mention.test(s)) return false;
  if (/[$`]|[<>]\(/.test(s)) return true;
  const masked = scan(s).masked.replace(/\d*>&\d*|&>/g, (m) => ' '.repeat(m.length));
  let from = 0;
  for (let k = 0; k <= masked.length; k++) {
    if (k < masked.length && !';&|\n'.includes(masked[k])) continue;
    const seg = s.slice(from, k).trim();
    from = k + 1;
    const first = path.basename(core.tokenize(seg, dialect)[0] || '').toLowerCase().replace(/\.exe$/, '');
    if (seg && (!NAMES_ONLY.has(first) || (/^(?:git|gh)$/.test(first) && GIT_RUNS.test(seg)))) return true;
  }
  return false;
}

function judgeAwsSsm(words, ctx) {
  if (ctx.host !== 'cursor') return ALLOW;
  // Read past aws's global options (`--region x`, `--profile y`) to the service and its command.
  const ssm = words.indexOf('ssm');
  if (ssm === -1 || !words.slice(ssm + 1).some((w) => /^(send-command|start-session|start-automation-execution)$/.test(w))) return ALLOW;
  return verdict('ask', 'Raw `aws ssm` commands can reach production boxes; confirm it.');
}

// A raw `aws` call asks in every tool unless it only reads (a subagent hands it back): the production
// launch template and Auto Scaling changes once ran from a shell, where only Claude Code's own
// classifier stood in the way, and Cursor and Grok have none. Commands on a box go through
// ssm-run.js, which runs aws itself, out of the hook's sight.
// ponytail: a list of the read verbs, not a model of AWS: every other verb asks, a write spelled any
// way included, and so does a read spelled otherwise (sts assume-role, logs start-query); add its
// verb here when one bites.
const AWS_READ = /^(?:(?:describe|list|get|batch-get|head|search|lookup|filter|validate|simulate)-|(?:help|wait|tail|ls|presign|scan|query|login|logout)$)/i;
// The CLI's own settings and history, kept on this machine.
const AWS_LOCAL = /^(?:configure|history)$/i;
// aws's global options that take a value; the service and the operation are the first two other words.
const AWS_VALUE_OPTIONS = new Set(['--region', '--profile', '--output', '--endpoint-url', '--query', '--color', '--ca-bundle', '--cli-read-timeout', '--cli-connect-timeout', '--cli-binary-format']);
function judgeAws(words, ctx) {
  // A bare `-` is no option but a path, stdin or stdout (`aws s3 cp - s3://bucket/key` uploads).
  const [service = '', verb = '', ...rest] = words.slice(1).filter((w, i, all) => !/^-./.test(w) && !AWS_VALUE_OPTIONS.has(all[i - 1]));
  // An s3 cp or sync reads when its one S3 path is its source, the first word after it: a word before
  // the source (an option's value, the `-` of stdin) asks, on the safe side, and so does a command
  // with a process substitution, a source the tokenizer drops as a redirection (`cp <(cat) s3://b/k`).
  const s3 = rest.filter((w) => /^s3:\/\//i.test(w));
  const s3Read = /^s3$/i.test(service) && /^(?:cp|sync)$/i.test(verb) && s3.length === 1 && rest[0] === s3[0] && !/[<>]\(/.test(ctx.command || '');
  const read = !verb || AWS_LOCAL.test(service) || AWS_READ.test(verb) || s3Read;
  return combine([judgeAwsSsm(words, ctx), read ? ALLOW : askOrHandBack(ctx, `\`aws ${service} ${verb}\` may change AWS resources, perhaps production's: outside ssm-run.js only aws's reads (describe-, list-, get- and the like) run unasked; confirm it.`)]);
}

// One deadline shared by every network call of a decision.
function withDeadline(ms) {
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`checks did not finish within ${Math.round(ms / 1000)} s`)), ms);
  });
  expired.catch(() => {});
  return {
    one: (p) => Promise.race([p, expired]),
    all: (ps) => Promise.race([Promise.all(ps), expired]),
    clear: () => clearTimeout(timer),
  };
}

// An asset as sync installed it: 'match' when its LF text hashes as .agent-tooling/lock.json recorded
// (lib/fsutil.js hashes the same way), else 'differs', 'unlocked' (no lock, or no entry for it) or
// 'missing' (no file).
function lockedAsset(root, rel) {
  const fs = require('node:fs');
  let want;
  try {
    want = JSON.parse(fs.readFileSync(path.join(root, '.agent-tooling', 'lock.json'), 'utf8')).files[rel].sha256;
  } catch {
    return 'unlocked';
  }
  if (typeof want !== 'string') return 'unlocked';
  let text;
  try {
    text = fs.readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return 'missing';
  }
  return require('node:crypto').createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex') === want ? 'match' : 'differs';
}

module.exports = core ? { decide, runCopyMatches, parsePush, parseRefspec, parseMerge, parseApi, parseWorkflowRun, readWorkflows, classifyWorkflow, touchesDeveloperFolder, withoutDevicePrefix, lockedAsset, splitGitGlobal, repoSlug, PROGRAMS, DEADLINE_MS } : {};

// ---- Hook flow -----------------------------------------------------------------------------------
if (require.main === module && core) main();

async function main() {
  const raw = await core.readStdin();
  const payload = core.readHookPayload(raw);
  const out = core.createEmitter(payload, 'git-policy');
  // A Grok file tool needs only where the session is: no git call on every file read.
  const deps = !payload.isShell && GROK_FILE_TOOLS.has(payload.toolName) ? { cwd: payload.cwd, host: payload.host } : makeDeps(payload.cwd, payload.host);
  let v;
  try {
    v = await decide(payload, deps);
  } catch (e) {
    v = verdict('ask', `The git-policy guard hit an error (${String((e && e.message) || e).slice(0, 160)}); confirm this command yourself.`);
  }
  if (v.decision === 'deny') out.deny(v.reason);
  else if (v.decision === 'ask') out.ask(v.reason);
  else out.allow();
  // A check that lost the race to the deadline can leave a child (gh, the review helper) running.
  // Once the answer is flushed, exit rather than wait for it: the runtime is waiting for us.
  process.stdout.write('', () => process.exit(0));
}

// Real git and gh, run in `cwd`; `withCwd` re-roots them when a command `cd`s first. The session
// repo's production workflows go along unchanged (productionList).
function makeDeps(cwd, host, sessionList = null) {
  const loaded = repoConfig.loadRepoConfig(cwd);
  const root = loaded.root || cwd;
  // The checkout this guard runs from (${CLAUDE_PROJECT_DIR}, the session's repo), whatever `cd` did.
  const guardRoot = path.resolve(__dirname, '..', '..');
  // Its production workflows, read once, and only when a workflow start is judged.
  let memo = null;
  const session =
    sessionList ||
    (() => {
      if (memo === null) {
        const s = repoConfig.loadRepoConfig(guardRoot);
        memo = s.ok ? s.config.productionWorkflows || [] : s.missing ? [] : { broken: s.error };
      }
      return memo;
    });
  let workflows = null;
  return {
    cwd,
    root,
    guardRoot,
    sessionList: session,
    host,
    withCwd: (dir) => makeDeps(dir, host, session),
    // A sibling checkout (same parent folder as this repo or the session's) whose origin is `slug` and
    // which carries the toolkit (.agent-tooling/repo.json); null when there is none.
    findCheckout: (slug) => {
      for (const base of new Set([path.dirname(path.resolve(root)), path.dirname(guardRoot)])) {
        let names = [];
        try {
          names = fs.readdirSync(base).slice(0, 300);
        } catch {
          continue;
        }
        for (const n of names) {
          const dir = path.join(base, n);
          try {
            if (!fs.existsSync(path.join(dir, '.git')) || !fs.existsSync(path.join(dir, '.agent-tooling', 'repo.json'))) continue;
            if (repoSlug(core.run('git', ['remote', 'get-url', 'origin'], { cwd: dir, timeout: 5000 })) === slug) return dir;
          } catch {
            // not a checkout, or no origin
          }
        }
      }
      return null;
    },
    config: loaded.config,
    configOk: loaded.ok,
    configMissing: loaded.missing === true,
    configError: loaded.error,
    workflows: () => (workflows = workflows || readWorkflows(root)),
    lockedAsset: (rel, at = root) => lockedAsset(at, rel),
    git: (args) => core.run('git', args, { cwd, timeout: 10000 }),
    // In a cloud session, where GraphQL is closed, the PR lookups go over REST (lib/gh-rest.js).
    gh: ghRest.wrapAsync(async (args) => {
      const r = await core.runAsync('gh', args, { cwd, timeout: DEADLINE_MS });
      if (!r.ok) throw new Error(r.timedOut ? 'gh timed out' : (r.stderr || r.error || 'gh failed').slice(0, 160));
      return r.stdout;
    }),
    mergeReady: async (pr, sha) => {
      const helper = path.join(root, '.claude', 'scripts', 'coderabbit-prompt.js');
      const r = await core.runAsync(process.execPath, [helper, String(pr), '--merge-ready', sha], { cwd, timeout: DEADLINE_MS });
      let parsed = null;
      try {
        parsed = JSON.parse(r.stdout);
      } catch {
        parsed = null;
      }
      if (!parsed || typeof parsed.ready !== 'boolean') throw new Error(`the review helper gave no answer (${(r.stderr || r.error || '').slice(0, 120)})`);
      return parsed;
    },
    atRisk: (dir) => wtFiles.ignoredAtRisk(dir, { extraRebuildable: (loaded.config.worktrees && loaded.config.worktrees.rebuildable) || [] }),
  };
}
