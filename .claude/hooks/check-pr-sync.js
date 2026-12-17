#!/usr/bin/env node
// PreToolUse guard for `gh pr create` (shell tools: Claude Code's Bash and PowerShell, Grok's
// run_terminal_command, Cursor's beforeShellExecution).
//
// Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.
//
// Blocks opening a PR when the pre-PR sync (.claude/workflow.md §5) has not been run: the head
// branch is BEHIND its base, or has UNPUSHED commits. Frictionless when the branch is synced and
// pushed (allow, no output). Any command that does not invoke `gh pr create` passes straight
// through. A `git push origin <head>` joined by `&&` right before the create counts as pushed (the
// create runs only once it succeeded), and what it pushes must be up to date with the base.
//
// Deterministic backstop for the "opened a PR out of process" miss: code that runs, not an
// instruction the model must remember, so it is immune to forgetting and to compaction.
//
// Decision model: confidently-bad state (behind base / unpushed) -> `deny`, reason fed back so the
// agent self-corrects. Genuinely-uncertain state (base unresolved, git error) -> `ask`, so a human
// decides; under Cursor that `ask` is a deny with a one-time confirmation code (see
// lib/confirmations.js). Good state -> allow.
//
// Detection is pragmatic, NOT a full shell parser (a guardrail, not a security boundary): see
// lib/guard-core.js for what the scanner catches. Known non-goals, so they are not re-argued every
// review. Each fails toward ALLOW, the direction this guard errs by design, and each needs
// deliberate obfuscation rather than the forgetfulness it exists to catch:
//   - word-splitting / concatenation: `g''h pr create` is not detected;
//   - nesting past the wrapper cap, and a nested wrapper whose inner quotes are escaped;
//   - command substitution inside a quoted argument (`echo "$(gh pr create)"`);
//   - PowerShell's -EncodedCommand.
//
// The repo's own values (whether it has an integration branch, its production branch) come from
// .agent-tooling/repo.json at run time; without it the guard still works on git state alone.

'use strict';

// gh also reads options written before its subcommand (`gh -R o/r pr create`, `gh pr --repo o/r
// create`): its command lookup skips them and `create` parses them as its own. So options, each with
// an optional value, may sit between `gh`, `pr` and `create`.
const GH_OPTS = String.raw`(?:\s+-\S+(?:\s+[^\s-]\S*)?)*?`;
const PROGRAM = String.raw`gh(?:\.exe)?${GH_OPTS}\s+pr${GH_OPTS}\s+create\b`;
// gh pr create's boolean shorthands, which may share a cluster with a value one (`-dB main`).
const BOOL_CLUSTER = '[defw]*';
// A deny stops the whole command, its harmless steps too: a push or a PR body file written before
// the create never happens, so the agent is told to run them one by one.
const ONE_STEP = ' Nothing in this command ran: run each step as its own command.';

// If the shared core is missing the guard cannot parse anything, and a hook that throws fails
// OPEN under every runtime here. So it asks (denies under Cursor) on anything mentioning a PR
// create instead, and stays silent otherwise.
function fallback(reason) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    const cursor = /"hook_event_name"\s*:\s*"before(Shell|MCP)Execution"/.test(raw);
    if (/\bgh\b[\s\S]*\bpr\b[\s\S]*\bcreate\b/.test(raw)) {
      const msg = `Pre-PR sync guard cannot run (${reason}), so it cannot check this command. Confirm you ran the .claude/workflow.md §5 pre-PR sync, and restore the guard with Marshal's sync.`;
      process.stdout.write(
        cursor
          ? JSON.stringify({ permission: 'deny', user_message: msg, agent_message: msg })
          : JSON.stringify({
              hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: msg },
            }),
      );
    } else if (cursor) {
      // Cursor runs this hook failClosed, where silence BLOCKS: say allow explicitly.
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

// ---- Parsers (exported for the sibling test) ----------------------------------------------------
// Each takes the raw command and the shell grammar to read it with (default POSIX, which is what
// the suite pins). Flags are read ONLY from this invocation's slice, so a `--base` in an unrelated
// command or a quoted argument never counts.

function invocation(cmd, dialect = 'posix') {
  return core.findInvocation(cmd, PROGRAM, dialect);
}

function ghPrCreateInvocation(cmd, dialect = 'posix') {
  const found = invocation(cmd, dialect);
  return found ? found.slice : null;
}

function invokesGhPrCreate(cmd, dialect = 'posix') {
  return ghPrCreateInvocation(cmd, dialect) !== null;
}

function countGhPrCreateInvocations(cmd, dialect = 'posix') {
  return core.findAllInvocations(cmd, PROGRAM, dialect).length;
}

// One parser for every option, so there is a single place that decides what an option looks like.
// Each option counts only at the START of a word (`--title fix-B main` is not base "main"). The
// LAST occurrence wins, as in `gh`. The shorthand also takes an ATTACHED value (`-Bdev`), ordinary
// cobra/pflag syntax; trade-off taken deliberately: `--title -Bx` reads as base "x", a shape that
// already produced a wrong base, while the real syntax stops being invisible (for `-R` it meant the
// cross-repo escape hatch never fired). The slice is quote-stripped, so a QUOTED value does not
// survive and this returns null; `namesFlag` tells that apart from an absent flag. A value never
// starts with `-` (no branch or repository name can): otherwise a quoted value followed by another
// option (`--base "main" --title x`) would read as base `--title`. The shorthand may also follow
// boolean shorthands in one cluster (`-dB main`, `-fHfeat`), as pflag reads it.
function lastFlagValue(inv, long, short) {
  const re = new RegExp(`(?:^|\\s)(?:${long}[=\\s]+|-${BOOL_CLUSTER}${short.slice(1)}[=\\s]*)("?)([^\\s"'-][^\\s"']*)\\1`, 'g');
  let m;
  let last = null;
  while ((m = re.exec(inv)) !== null) last = m[2];
  return last;
}

function prCreateBase(cmd, dialect = 'posix') {
  const inv = ghPrCreateInvocation(cmd, dialect);
  return inv ? lastFlagValue(inv, '--base', '-B') : null;
}

function prCreateHead(cmd, dialect = 'posix') {
  const inv = ghPrCreateInvocation(cmd, dialect);
  return inv ? lastFlagValue(inv, '--head', '-H') : null;
}

function prCreateRepo(cmd, dialect = 'posix') {
  const inv = ghPrCreateInvocation(cmd, dialect);
  return inv ? lastFlagValue(inv, '--repo', '-R') : null;
}

// Does the invocation NAME a flag, whether or not its value survived quote-stripping? Absent means
// gh's default applies; present-but-unreadable means the guard does not know which branch the PR
// targets, and guessing would check a different branch than the PR uses.
function namesFlag(cmd, long, short, dialect = 'posix') {
  const inv = ghPrCreateInvocation(cmd, dialect);
  if (!inv) return false;
  return new RegExp(`(?:^|\\s)(?:${long}(?:[=\\s]|$)|-${BOOL_CLUSTER}${short.slice(1)})`).test(inv);
}

// A `git push origin <src>:<head>` (or `<head>`, or `HEAD` while on it) joined to the create by `&&`
// right before it: the create runs only once that push succeeded, so origin will hold `src` as the
// head, which the sync is then judged by. Returns that `src` (`HEAD` or a local branch), or null. Only
// a plain `git push` to origin naming the refspec counts: a dry run, a deletion, git's global options
// or any other separator than `&&` (`;` runs the create after a failed push too) get no credit.
const PUSH = String.raw`git(?:\.exe)?\s+push\b`;
function chainedPush(cmd, dialect, create, head, branch) {
  const push = core.findAllInvocations(cmd, PUSH, dialect).filter((p) => p.end <= create.start).pop();
  if (!push || !/^\s*&&\s*$/.test(String(cmd).slice(push.end, create.start))) return null;
  const words = core.tokenize(String(cmd).slice(push.start, push.end), push.dialect || dialect).slice(2);
  const positional = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--') {
      positional.push(...words.slice(i + 1));
      break;
    }
    if (!w.startsWith('-')) positional.push(w);
    else if (/^-[A-Za-z]*[nd]|^--(?:dry-run|delete|mirror|all|branches|tags|prune|repo)\b/.test(w)) return null;
    else if (w === '-o' || w === '--push-option' || w === '--receive-pack' || w === '--exec') i++;
  }
  const [remote, ...specs] = positional;
  if (remote !== 'origin') return null;
  for (const spec of specs) {
    const [src, dst] = spec.replace(/^\+/, '').split(':');
    const to = (dst === undefined ? (src === 'HEAD' ? branch : src) : dst).replace(/^refs\/heads\//, '');
    if (to === head && src) return src === 'HEAD' || src === head ? src : src.replace(/^refs\/heads\//, '');
  }
  return null;
}

// owner/name of a GitHub repository, lower-cased, from any form gh or git writes it in: OWNER/REPO,
// github.com/OWNER/REPO, an https or ssh URL (with or without .git), or a Claude Code cloud session's
// origin through its git proxy (http://local_proxy@127.0.0.1:<port>/git/OWNER/REPO). null for
// anything else, another host included.
function githubSlug(s) {
  const v = String(s || '').trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const m =
    /^(?:(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?|[^@/\s]+@)?github\.com[:/]([^/\s:]+)\/([^/\s]+)$/i.exec(v) ||
    /^https?:\/\/(?:[^@/\s]+@)?127\.0\.0\.1:\d+\/git\/([^/\s]+)\/([^/\s]+)$/i.exec(v) ||
    /^([^/\s:@]+)\/([^/\s]+)$/.exec(v);
  return m ? `${m[1]}/${m[2]}`.toLowerCase() : null;
}

// Does `--repo` name the repository this checkout belongs to: its origin, or the one `gh repo
// set-default` chose (remote.<name>.gh-resolved: "base" for that remote, or OWNER/REPO)? Then local
// branch state speaks for the PR after all. An origin that cannot be read never matches.
function namesThisRepo(named, git) {
  const read = (args) => {
    try {
      return git(args);
    } catch {
      return null;
    }
  };
  const want = githubSlug(named);
  const origin = githubSlug(read(['config', '--get', 'remote.origin.url']));
  if (!want || !origin) return false;
  const mine = new Set([origin]);
  for (const line of (read(['config', '--get-regexp', String.raw`^remote\..+\.gh-resolved$`]) || '').split(/\r?\n/)) {
    const m = /^remote\.(.+)\.gh-resolved\s+(\S+)$/.exec(line.trim());
    const slug = m && (m[2] === 'base' ? githubSlug(read(['config', '--get', `remote.${m[1]}.url`])) : githubSlug(m[2]));
    if (slug) mine.add(slug);
  }
  return mine.has(want);
}

// The remote a PR's base lives on. `gh repo set-default` marks the repository PRs go to
// (remote.<name>.gh-resolved: "base", or the OWNER/REPO it resolved to); in a fork that is the
// upstream remote. A "base" mark wins over an OWNER/REPO one (several remotes can carry a mark).
// Without a mark, origin.
function baseRemoteOf(git) {
  let out = '';
  try {
    out = git(['config', '--get-regexp', String.raw`^remote\..+\.gh-resolved$`]);
  } catch {
    return 'origin';
  }
  const marks = out
    .split(/\r?\n/)
    .map((line) => /^remote\.(.+)\.gh-resolved\s+(\S+)$/.exec(line.trim()))
    .filter(Boolean);
  const pick = marks.find((m) => m[2] === 'base') || marks[0];
  return pick ? pick[1] : 'origin';
}

// A cloud session's REST PR create: `gh api [-X POST] repos/<o>/<r>/pulls -f head=<b> -f base=<b> ...`,
// as { start, dialect, head, base, repo (owner/name when the endpoint names one, else null: this
// repository), input (a --input file, whose fields cannot be read), host (one other than github.com, by
// --hostname or a full URL, else null), count }; null when the command opens no PR that way.
const API = String.raw`gh(?:\.exe)?${GH_OPTS}\s+api\b`;
function restCreate(cmd, dialects) {
  const rest = require('./lib/gh-rest.js');
  const creates = [];
  for (const f of core.findAllInDialects(cmd, API, dialects)) {
    const words = core.tokenize(String(cmd).slice(f.start, f.end), f.dialect).slice(1);
    // gh's options may come before `api` (GH_OPTS): drop the subcommand word itself, once.
    words.splice(words.indexOf('api'), 1);
    const api = rest.parseApi(words);
    const pulls = rest.pullsEndpoint(api.positional[0]);
    if (!pulls || pulls.rest !== '' || rest.methodOf(api) !== 'POST') continue;
    const fields = rest.fieldsOf(api);
    const literal = !/[{}]/.test(`${pulls.owner}/${pulls.repo}`);
    creates.push({ start: f.start, end: f.end, dialect: f.dialect, head: fields.head || null, base: fields.base || null, repo: literal ? `${pulls.owner}/${pulls.repo}` : null, input: api.input !== null, host: rest.otherHost(api, pulls) });
  }
  return creates.length ? { ...creates[0], count: creates.length } : null;
}

module.exports = core
  ? {
      restCreate,
      invokesGhPrCreate,
      countGhPrCreateInvocations,
      ghPrCreateInvocation,
      prCreateBase,
      prCreateHead,
      prCreateRepo,
      namesFlag,
      githubSlug,
      namesThisRepo,
      baseRemoteOf,
      readHookPayload: core.readHookPayload,
    }
  : {};

// ---- Hook flow: only when run directly (not when required by the test) ---------------------------
if (require.main === module && core) {
  main();
}

async function main() {
  const raw = await core.readStdin();
  const payload = core.readHookPayload(raw);
  const out = core.createEmitter(payload, 'pr-sync');

  // An unrecognised envelope is NOT "this is not a PR command"; conflating them is how this guard
  // once allowed everything under Grok. If the payload cannot be read, a human decides.
  if (payload.kind === 'unreadable') {
    return out.ask(
      'Pre-PR sync guard could not read this tool call (unrecognised hook payload shape), so it cannot tell whether the command opens a PR. If it does, confirm you ran the .claude/workflow.md §5 pre-PR sync first.',
    );
  }

  const cmd = payload.command;
  const dialects = core.dialectsFor(payload);
  let found = null;
  for (const d of dialects) {
    found = invocation(cmd, d);
    if (found) break;
  }
  // A Claude Code cloud session has no GraphQL, so no `gh pr create`: it opens a PR over REST, judged
  // here exactly as the create it stands for (the git-policy guard lets it through there, and only there).
  const rest = !found && core.isCloud(process.env) ? restCreate(cmd, dialects) : null;
  if (!found && !rest) return out.allow();
  const create = found || rest;
  const dialect = create.dialect || dialects[0];

  // `gh pr create --help` creates nothing; judging it against branch state denies a read-only
  // lookup. A word-boundary test, NOT namesFlag(): --help takes no value, and namesFlag reads
  // `--title -hello` as naming -h, which would wave a real create through unguarded.
  if (found && /(?:^|\s)(?:--help|-h)(?:\s|$)/.test(found.slice)) return out.allow();

  // The main agent opens every PR; a subagent (in any tool) reports READY.
  if (core.isSubagent(payload)) return out.deny('A subagent never opens a PR: report READY, and the main agent opens it.');

  // A REST create names its head and base as fields, in the call itself (GitHub requires both).
  if (rest && rest.input) return out.ask('This REST PR create reads its fields from a file the guard cannot inspect: pass head and base as `-f head=<branch> -f base=<base>`, or confirm the .claude/workflow.md §5 pre-PR sync yourself.');
  if (rest && rest.host) return out.ask(`This REST PR create goes to another host (${rest.host}, by --hostname or a full URL), which local branch state says nothing about. Confirm its head is pushed and up to date with its base yourself, then proceed.`);
  if (rest && (!rest.head || !rest.base)) return out.deny(`A REST PR create names its branches: \`gh api -X POST repos/{owner}/{repo}/pulls -f head=<branch> -f base=<base> -f title=<title> -F body=@<file>\`.${ONE_STEP}`);

  // Everything below judges ONE invocation, so a command opening two PRs goes to a human rather
  // than vouching for the part that was never looked at.
  const count = rest ? rest.count : Math.max(...dialects.map((d) => countGhPrCreateInvocations(cmd, d)));
  if (count > 1) {
    return out.ask(
      'This command contains more than one `gh pr create`, and this guard only judges the first. Check each one separately, or run them as separate commands so each is judged on its own.',
    );
  }

  // Judge the checkout the command really runs in: a `cd` before the create moves it.
  const where = core.effectiveCwd(cmd, dialects, payload.cwd, create.start);
  if (where.unknown) {
    return out.ask(
      `This command changes directory before \`gh pr create\` (${where.unknown}), so the guard cannot tell which checkout the PR is opened from. Run the directory change and the PR create as separate commands.`,
    );
  }
  const cwd = where.cwd;
  const { config } = repoConfig.loadRepoConfig(cwd);
  const twoTier = Boolean(config.branches && config.branches.integration);
  const git = (args) => core.run('git', args, { cwd, timeout: 20000 });

  try {
    // Everything below reasons from THIS repo's refs, so a PR aimed at another repository is not
    // something local state can vouch for. `--repo` naming this very repository is judged as if it
    // were absent.
    // A REST create names its repository in its endpoint ({owner}/{repo} is this one).
    const repoNamed = rest ? rest.repo : prCreateRepo(cmd, dialect);
    if ((repoNamed || (!rest && namesFlag(cmd, '--repo', '-R', dialect))) && !namesThisRepo(repoNamed, git)) {
      return out.ask(
        'This PR targets another repository (--repo), which local branch state says nothing about. Confirm its head is pushed and up to date with its base yourself, then proceed.',
      );
    }

    // A ref that is named but unreadable is not one that is absent. Decided before any git call,
    // so these cost nothing and do not depend on the network or the checkout.
    const headNamed = rest ? rest.head : prCreateHead(cmd, dialect);
    // `owner:branch` is gh's cross-fork head syntax, not a local ref.
    if (headNamed && headNamed.includes(':')) {
      return out.ask(
        `The head "${headNamed}" is a fork ref (owner:branch), which cannot be checked against this repo's origin. Confirm it is pushed and up to date with its base yourself, then proceed.`,
      );
    }
    if (!rest && !headNamed && namesFlag(cmd, '--head', '-H', dialect)) {
      return out.ask(
        'This command names --head but its value is in a form this guard cannot read (a quoted value, most likely), so it cannot tell which branch the PR would be opened for. Re-run with an unquoted --head, or confirm the .claude/workflow.md §5 pre-PR sync yourself.',
      );
    }
    // An unreadable --base is decided HERE, before the branch resolution. It used to sit below it,
    // which made it unreachable on a detached HEAD -- the state `actions/checkout` leaves a PR
    // build in -- so CI and a developer's machine disagreed.
    let base = rest ? rest.base : prCreateBase(cmd, dialect);
    if (!base && namesFlag(cmd, '--base', '-B', dialect)) {
      return out.ask(
        'This command names --base but its value is in a form this guard cannot read (a quoted value, most likely), so it cannot tell which branch you are targeting. Re-run with an unquoted --base, or confirm the .claude/workflow.md §5 pre-PR sync yourself.',
      );
    }

    // The repo's default branch, or null when origin/HEAD is unset (fresh / CI clones).
    const repoDefaultBranch = (remote = 'origin') => {
      try {
        return git(['rev-parse', '--abbrev-ref', `${remote}/HEAD`]).slice(remote.length + 1) || null;
      } catch {
        return null;
      }
    };
    // `gh` consults this per-branch config before the repo default. Exit 1 is git's "not set". Any
    // other failure (a config git cannot parse, a timeout) is not: falling back to the default
    // branch there judges a different base than gh will use, and can allow a head that is behind it.
    const configuredMergeBase = (br) => {
      try {
        return { value: git(['config', '--get', `branch.${br}.gh-merge-base`]) || null };
      } catch (e) {
        if (e && e.status === 1) return { value: null };
        return { error: String((e && e.message) || e).slice(0, 120) };
      }
    };

    // A detached HEAD only defeats this guard when the command RELIES on the checked-out branch,
    // i.e. when --head is absent.
    let branch = '';
    try {
      branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    } catch {
      branch = '';
    }
    const branchKnown = Boolean(branch) && branch !== 'HEAD';
    if (!headNamed && !branchKnown) {
      return out.ask(
        'Detached HEAD or unknown branch, and this command does not name --head, so the guard cannot tell which branch the PR would be opened for. Confirm the PR base/state manually before opening.',
      );
    }
    const head = headNamed || branch;
    const configured = base ? { value: base } : configuredMergeBase(head);
    if (configured.error) {
      return out.ask(
        `Could not read branch.${head}.gh-merge-base (${configured.error}), so the guard cannot tell which base gh will use for this PR. Re-run with an explicit --base, or confirm the .claude/workflow.md §5 pre-PR sync yourself.`,
      );
    }
    // A fork's PR goes to the upstream repository, so its base is that remote's branch, not origin's
    // (the fork's copy, which may be far behind), and an implicit base is that remote's default.
    const baseRemote = baseRemoteOf(git);
    base = configured.value || repoDefaultBranch(baseRemote) || config.branches.production || 'main';
    const baseRef = `${baseRemote}/${base}`;

    // A failed fetch leaves origin/* possibly stale, which can under-report "behind" and silently
    // ALLOW an out-of-date branch, so it is uncertain, not benign.
    try {
      git(['fetch', '--prune', '--quiet', 'origin']); // named: a bare fetch follows the branch's own remote
      if (baseRemote !== 'origin') git(['fetch', '--quiet', baseRemote]);
    } catch (e) {
      return out.ask(
        `Could not refresh from origin (${String((e && e.message) || e).slice(0, 120)}), so the state of PR head branch "${head}" cannot be trusted: origin refs may be stale. Confirm you ran the .claude/workflow.md §5 pre-PR sync before opening the PR.`,
      );
    }

    const onHead = branchKnown && head === branch;

    // In a two-tier repo the remedies are written for the common flow, where the head is a run's
    // combined branch (or a task's own branch) that may be pushed freely. When the head is the INTEGRATION branch
    // (the promotion flow), pushing it is not a free action, so a deny must never read as
    // permission to push it.
    const flowNote = twoTier
      ? ` If "${head}" is an integration branch (the promotion flow), close the gap the way .claude/workflow.md §5 prescribes for that flow instead, and do not improvise a push to it.`
      : '';
    const syncFirst = twoTier
      ? 'Run the .claude/workflow.md §5 pre-PR sync for the confirmed flow first (combined-branch flow: '
      : 'Run the .claude/workflow.md §5 pre-PR sync first (';

    // Local tip to measure "unpushed" against: HEAD when it is the branch we are on, otherwise
    // the local ref of that name if there is one.
    let localTip = onHead ? 'HEAD' : null;
    if (!onHead) {
      try {
        git(['rev-parse', '--verify', '--quiet', `refs/heads/${head}`]);
        localTip = head;
      } catch {
        localTip = null;
      }
    }

    // A push of the head joined by `&&` right before the create: origin will hold what it pushes, so
    // that tip is what must be up to date with the base (a push git refuses stops the create).
    const hasRef = (ref) => {
      try {
        git(['rev-parse', '--verify', '--quiet', ref]);
        return true;
      } catch {
        return false;
      }
    };
    const pending = chainedPush(cmd, dialect, create, head, branchKnown ? branch : null);
    const pushedTip = pending === 'HEAD' || (pending && hasRef(`refs/heads/${pending}`)) ? pending : null;
    let remoteExists = true;
    try {
      git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${head}`]);
    } catch {
      remoteExists = false;
    }
    if (!remoteExists && !pushedTip) {
      return out.deny(
        `PR head branch "${head}" is not pushed to origin. ${syncFirst}git fetch --prune; merge ${baseRef} into ${head}; git push origin ${head}), then retry.${flowNote}${ONE_STEP}`,
      );
    }
    const ahead = localTip && !pushedTip ? Number(git(['rev-list', '--count', `origin/${head}..${localTip}`]) || '0') : 0;
    if (ahead > 0) {
      // `git push origin ${head}`, not a bare `git push`: the bare form pushes the CHECKED-OUT
      // branch, the wrong one whenever --head names a different ref.
      return out.deny(
        `PR head branch "${head}" has ${ahead} unpushed commit(s). Push before opening the PR (.claude/workflow.md §5 pre-PR sync): git push origin ${head}; then retry.${flowNote}${ONE_STEP}`,
      );
    }

    let behind = 0;
    try {
      behind = Number(git(['rev-list', '--count', `${pushedTip || `origin/${head}`}..${baseRef}`]) || '0');
    } catch {
      return out.ask(
        `Could not compare against ${baseRef} (base unresolved). Confirm you ran the pre-PR sync before opening the PR.`,
      );
    }
    // A PR whose HEAD is the repo's default branch is a back-merge by construction, so lacking the
    // base's commits is its normal state. Keyed on origin/HEAD, so no repo's naming is baked in. A
    // back-merge stays inside one repository, so a fork's default branch aimed upstream gets no pass.
    const headIsDefaultBranch = baseRemote === 'origin' && head === repoDefaultBranch();
    if (behind > 0 && !headIsDefaultBranch) {
      return out.deny(
        `PR head branch "${head}" is ${behind} commit(s) behind ${baseRef}. ${syncFirst}git fetch --prune; fast-forward ${base}; merge ${baseRef} into ${head}, resolve conflicts; git push origin ${head}), then retry.${flowNote}${ONE_STEP}`,
      );
    }

    return out.allow();
  } catch (e) {
    return out.ask(
      `Pre-PR sync guard could not verify branch state (${String((e && e.message) || e).slice(0, 120)}). Confirm you ran the .claude/workflow.md §5 pre-PR sync before opening the PR.`,
    );
  }
}
