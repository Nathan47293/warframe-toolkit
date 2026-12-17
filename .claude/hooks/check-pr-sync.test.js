#!/usr/bin/env node
// Assert-based tests for check-pr-sync.js. Vendored by Marshal's sync.js; run directly
// (CI runs it through run-tests.js):
//   node .claude/hooks/check-pr-sync.test.js
//
// SCOPE, in layers, because each caught a bug the one above it could not:
//   1. The exported PARSERS (detection, flags, counting), POSIX and PowerShell.
//   2. The real entrypoint, spawned with JSON on stdin. Parsers staying green cannot prove the hook
//      works: an ordering slip in the entrypoint once passed all 51 parser cases and turned every
//      decision into an `ask`.
//   3. Cross-runtime parity with each runtime's REAL envelope: Claude Code (Bash and PowerShell),
//      Grok (`run_terminal_command`, camelCase) and Cursor (top-level command, explicit allow, and
//      a `deny` carrying a one-time confirmation code wherever the others `ask`, because Cursor's
//      Auto-review can skip an ask).
//   4. Branch-state decisions in throwaway fixture repos named by the payload's `cwd`. This both
//      covers deny/allow paths the offline layers cannot reach and proves git runs where the
//      SESSION is, not where the hook lives (a worktree session used to be judged by the main
//      checkout).
//
// Layers 2 and 3 run in this checkout and stay repo-state-INDEPENDENT on purpose. CI runs them on
// a DETACHED HEAD with no reachable origin (`actions/checkout` on a pull_request), and they must
// pass there as they are. Never wrap this suite in a fixture or a named branch to make CI
// comfortable: that would hide exactly the regression the detached checkout catches.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const {
  invokesGhPrCreate,
  prCreateBase,
  prCreateHead,
  prCreateRepo,
  countGhPrCreateInvocations,
  readHookPayload,
  githubSlug,
  namesThisRepo,
  baseRemoteOf,
} = require('./check-pr-sync.js');
const confirmations = require('./lib/confirmations.js');
const core = require('./lib/guard-core.js');

// Cursor's confirmation codes go to a throwaway store (the hooks spawned below inherit it), never
// the developer's own.
const STORE = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-sync-confirm-'));
process.env.AGENT_TOOLING_CONFIRMATIONS_DIR = STORE;
process.on('exit', () => fs.rmSync(STORE, { recursive: true, force: true }));
const CODE = /confirm ([A-Z2-9]{6})/;
const CONV = 'conv-pr-sync-test';

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

// ---- 1. Parsers ---------------------------------------------------------------------------------

// Should DETECT (a real `gh pr create` invocation).
const detect = [
  'gh pr create --base Dev --title x --body y', // direct
  'gh pr create --fill', // direct, default base
  'git push && gh pr create --base Dev', // after &&
  'git push origin HEAD; gh pr create', // after ;
  'FOO=bar gh pr create', // var prefix
  'env GH_TOKEN=x gh pr create --base main', // env prefix
  'bash -c "gh pr create --base Dev"', // nested bash -c
  "sh -c 'git push && gh pr create'", // nested sh -c, phrase after &&
  'bash -lc "gh pr create"', // combined -lc flag
  'bash -c -- "gh pr create"', // optional `--` between -c and the payload
  'if true; then gh pr create; fi', // conditional / `then` keyword
  'if gh pr create --base Dev; then echo ok; fi', // gh pr create as the `if` condition
  'bash -c "sh -c \'gh pr create\'"', // wrapper inside a wrapper
  'git commit -m "a \\" b" ; bash -c \'gh pr create\'', // odd-parity escaped quote, then a REAL wrapper
  "echo \\\" && bash -c 'gh pr create'", // escaped quote outside any span, then a REAL wrapper
  'bash -c "printf \\"x\\" && gh pr create --base Dev"', // escaped quotes INSIDE the -c payload
  'echo a\\\\; gh pr create', // EVEN backslash parity: the separator is real, not escaped
  'sha256sum <<<-EOF\ngh pr create\n\tEOF', // `<<<-` is a here-string, not a `<<-` opener
  'pwsh -c "gh pr create --base main"', // a PowerShell wrapper, from a POSIX shell
  'gh -R owner/name pr create --base Dev', // an option before `pr`: gh reads it as create's own
  'gh pr --repo owner/name create --fill', // ...or between `pr` and `create`
  'cmd /c gh pr create --fill', // cmd's bare payload
];

// Should IGNORE (phrase present but NOT an invocation).
const ignore = [
  'git commit -m "for \'gh pr create\' it denies when behind"', // commit message
  'echo "run gh pr create later"', // echo arg
  'grep -rn "gh pr create" .claude', // grep pattern
  'git push origin HEAD', // unrelated git
  'ls -la && npm run typecheck', // unrelated compound
  'grep -n "check if gh pr create runs" .claude', // "if" inside a quoted arg
  'echo if gh pr create', // "if" as an ordinary (unquoted) argument, not a shell keyword
  'sha256sum <<< "gh pr create"', // here-string (<<<), not a heredoc opener or invocation
  'cat <<EOF\ngh pr create\nEOF', // heredoc body
  "cat <<'EOF-1'\ngh pr create\nEOF-1", // heredoc delimiter with a hyphen
  'cat <<1EOF\ngh pr create\n1EOF', // heredoc delimiter starting with a digit
  'bash -c "echo \'gh pr create\'"', // quoted phrase inside a wrapped -c payload
  'bash -c "grep \'gh pr create\' .claude"', // quoted grep pattern inside a wrapped payload
  'git commit -m "bash -c \'gh pr create\'"', // a WRAPPER quoted inside an ordinary argument
  'git commit -m "x; bash -c \'gh pr create\'"', // a separator INSIDE a quoted arg is no boundary
  'git commit -m "x \\" ; gh pr create"', // escaped quote must not end the masked span early
  'bash; echo -c "gh pr create"', // the pre-`-c` segment must not cross a separator
  'bash script.sh; grep -c "gh pr create" .claude', // ...so an unrelated `-c` is not a payload
  'bash --version; echo -c "gh pr create"', // a long option before the separator, same class
  'echo a\\; bash -c "gh pr create"', // an ESCAPED separator is not a command boundary
  'echo a\\; gh pr create', // ...the same on the direct path
  'cat <<\\EOF\ngh pr create\nEOF', // `<<\EOF` quotes the delimiter exactly like `<<'EOF'`
  'cat <<EOF\n  EOF\ngh pr create\nEOF', // plain `<<`: an INDENTED delimiter line is not a terminator
  'cat <<-EOF\n  EOF\ngh pr create\n\tEOF', // `<<-`: only TABS may precede it, never spaces
  'cat <<-EOF\ngh pr create\n\tEOF', // `<<-` with a tab-indented terminator strips normally
  'bash -c "cat <<EOF\ngh pr create\nEOF"', // a heredoc body inside a wrapper is still a body
  'gh pr list --search create', // `create` as a search term, after a subcommand that is not create
  'gh pr view 5 --json title && echo create', // `create` in a later command
];

for (const c of detect) check(invokesGhPrCreate(c) === true, `should DETECT: ${JSON.stringify(c)}`);
for (const c of ignore) check(invokesGhPrCreate(c) === false, `should IGNORE: ${JSON.stringify(c)}`);

// PowerShell grammar: what the PowerShell tool (and Grok/Cursor on Windows) actually runs.
const detectPS = [
  'gh pr create --base main', // direct
  'git push; gh pr create', // after ;
  '& gh pr create --fill', // the call operator
  'git commit -m "fix C:\\temp\\" ; gh pr create', // a backslash is NOT an escape: the string closes
  'if ($true) { gh pr create }', // a script block
  "powershell -NoProfile -Command 'gh pr create --fill'", // a nested PowerShell
  'bash -c "gh pr create"', // Git Bash from PowerShell
];
const ignorePS = [
  'git commit -m "it runs gh pr create later"', // double-quoted argument
  "git commit -m 'it''s gh pr create'", // '' inside a single-quoted string
  'git commit -m "say `"gh pr create`""', // backtick-escaped quotes stay inside the string
  'echo hi # ; gh pr create', // a line comment
  'echo hi <# ; gh pr create #>', // a block comment
  "$m = @'\ngh pr create\n'@", // a here-string body
];
for (const c of detectPS) check(invokesGhPrCreate(c, 'powershell') === true, `PowerShell should DETECT: ${JSON.stringify(c)}`);
for (const c of ignorePS) check(invokesGhPrCreate(c, 'powershell') === false, `PowerShell should IGNORE: ${JSON.stringify(c)}`);

// --base is parsed ONLY from this invocation's slice (not an unrelated command / quoted arg).
const baseCases = [
  ['gh pr create --base Dev', 'Dev'],
  ['gh pr create --base=Dev', 'Dev'],
  ['gh pr create -B Dev', 'Dev'],
  ['X --base wrong && gh pr create --base Dev', 'Dev'], // unrelated --base before invocation
  ['git commit -m "--base wrong"; gh pr create', null], // --base inside a quoted arg
  ['gh pr create --title "use --base foo"', null], // --base inside a quoted title
  ['gh pr create --fill', null], // no base -> null (caller uses the repo default)
  ['bash -c "gh pr create --title \'a;b\' --base Dev"', 'Dev'], // a quoted `;` must not truncate the slice
  ['gh pr create --title fix-B main', null], // `-B` mid-word is not the flag
  // Attached shorthand, as cobra/pflag accepts it. NB when porting cases between repos: rename this
  // value BEFORE any generic \bDev\b pass, because `-BDev` has no word boundary inside it.
  ['gh pr create -BDev', 'Dev'],
  ['gh pr create --base a --base b', 'b'], // gh uses the LAST occurrence
  ['gh pr create --title fix\\ --base\\ sneaky', null], // escaped spaces: all one shell word
  ['gh pr create --title fix\\ --base\\ sneaky --base Dev', 'Dev'], // ...the real flag still wins
  ['gh pr create --base "main" --title x', null], // a quoted value is gone, and the next option is not it
  ['gh pr create -B "main" --fill', null], // likewise for the shorthand
  // Boolean shorthands may share a cluster with -B, as pflag reads it (an adoption PR's review).
  ['gh pr create -dB Dev', 'Dev'],
  ['gh pr create -fdBDev', 'Dev'],
  ['gh pr create -wB=Dev', 'Dev'],
  ['gh pr create -tB main', null], // -t takes "B" as the title: no base here
  ['gh -B Dev pr create', 'Dev'], // an option before the subcommand
];
for (const [c, want] of baseCases) check(prCreateBase(c) === want, `base for ${JSON.stringify(c)} should be ${JSON.stringify(want)}`);

const headCases = [
  ['gh pr create --base Dev --head feat/x', 'feat/x'],
  ['gh pr create -H feat/x', 'feat/x'],
  ['gh pr create --head=feat/x', 'feat/x'],
  ['gh pr create --fill', null], // absent -> caller uses the checked-out branch
  ['git commit -m "--head wrong"; gh pr create', null], // --head inside a quoted arg
  ['gh pr create --title patch-H feat/x', null], // `-H` mid-word is not the flag
  ['gh pr create -Hfeat/x', 'feat/x'], // attached shorthand value
  ['gh pr create --head x --head y', 'y'], // gh uses the LAST occurrence
  ['gh pr create -fH feat/x', 'feat/x'], // after a boolean shorthand in one cluster
];
for (const [c, want] of headCases) check(prCreateHead(c) === want, `head for ${JSON.stringify(c)} should be ${JSON.stringify(want)}`);

const repoCases = [
  ['gh pr create --repo owner/name --base main', 'owner/name'],
  ['gh pr create -R owner/name', 'owner/name'],
  ['gh pr create --base main', null], // absent -> this repo
  ['gh pr create --title bump-R owner/name', null], // `-R` mid-word is not the flag
  ['gh pr create -Rowner/name', 'owner/name'], // attached shorthand value
  ['gh pr create -dR owner/name', 'owner/name'], // after a boolean shorthand in one cluster
  ['gh -R owner/name pr create', 'owner/name'], // before the subcommand
];
for (const [c, want] of repoCases) check(prCreateRepo(c) === want, `repo for ${JSON.stringify(c)} should be ${JSON.stringify(want)}`);

// --repo naming this very repository is judged as if it were absent: every spelling gh and git
// write a GitHub repository in reads as the same owner/name.
const slugCases = [
  ['Example-Org/Example', 'example-org/example'],
  ['github.com/example-org/example', 'example-org/example'],
  ['https://github.com/Example-Org/Example.git', 'example-org/example'],
  ['https://github.com/example-org/example/', 'example-org/example'],
  ['git@github.com:example-org/example.git', 'example-org/example'],
  ['ssh://git@github.com/example-org/example.git', 'example-org/example'],
  ['https://x-access-token:t@github.com/example-org/example', 'example-org/example'],
  ['http://local_proxy@127.0.0.1:43123/git/Example-Org/Example', 'example-org/example'], // a cloud session's git proxy
  ['http://10.0.0.5:8080/git/example-org/example', null],
  ['ghe.example.com/example-org/example', null], // another host is another repository
  ['https://gitlab.com/example-org/example.git', null],
  ['', null],
];
for (const [v, want] of slugCases) check(githubSlug(v) === want, `githubSlug(${JSON.stringify(v)}) should be ${JSON.stringify(want)}`);
const fakeConfig = (map) => (args) => {
  const k = args.join(' ');
  if (Object.prototype.hasOwnProperty.call(map, k)) return map[k];
  throw new Error(`no answer for ${k}`);
};
const ORIGIN_URL = 'config --get remote.origin.url';
const RESOLVED = String.raw`config --get-regexp ^remote\..+\.gh-resolved$`;
check(namesThisRepo('example-org/example', fakeConfig({ [ORIGIN_URL]: 'git@github.com:Example-Org/example.git' })), 'namesThisRepo: --repo names the origin');
check(!namesThisRepo('other-org/example', fakeConfig({ [ORIGIN_URL]: 'git@github.com:example-org/example.git' })), 'namesThisRepo: another repository does not match');
check(!namesThisRepo('example-org/example', fakeConfig({})), 'namesThisRepo: an origin that cannot be read never matches');
check(!namesThisRepo(null, fakeConfig({ [ORIGIN_URL]: 'https://github.com/example-org/example' })), 'namesThisRepo: an unreadable --repo value never matches');
check(
  namesThisRepo('upstream-org/example', fakeConfig({ [ORIGIN_URL]: 'https://github.com/example-org/example', [RESOLVED]: 'remote.upstream.gh-resolved base', 'config --get remote.upstream.url': 'https://github.com/upstream-org/example.git' })),
  'namesThisRepo: the repository gh repo set-default chose matches too',
);
check(baseRemoteOf(fakeConfig({ [RESOLVED]: 'remote.upstream.gh-resolved base' })) === 'upstream', 'baseRemoteOf: the remote gh repo set-default marked');
check(baseRemoteOf(fakeConfig({})) === 'origin', 'baseRemoteOf: no mark means origin');
check(baseRemoteOf(fakeConfig({ [RESOLVED]: 'remote.origin.gh-resolved example-org/example\nremote.upstream.gh-resolved base' })) === 'upstream', 'baseRemoteOf: a base mark wins over an earlier OWNER/REPO mark');

const countCases = [
  ['gh pr create --base Dev', 1],
  ['gh pr create --base Dev && gh pr create --base main', 2],
  ["gh pr create --title 'a;b' --base Dev && gh pr create --base main", 2], // a quoted title must not hide the second
  ['bash -c "gh pr create --base Dev"', 1], // a wrapped invocation counts once
  ['git status -sb', 0],
];
for (const [c, want] of countCases) check(countGhPrCreateInvocations(c) === want, `count for ${JSON.stringify(c)} should be ${want}`);

// ---- 2 + 3. The real entrypoint, every runtime ---------------------------------------------------

const HOOK = path.join(__dirname, 'check-pr-sync.js');
const envelope = {
  claude: (command, extra = {}) => JSON.stringify({ tool_name: 'Bash', tool_input: { command }, ...extra }),
  powershell: (command, extra = {}) => JSON.stringify({ tool_name: 'PowerShell', tool_input: { command }, ...extra }),
  // Grok's REAL shell tool name. (The suite once used `toolName: 'Bash'`, which Grok never sends.)
  grok: (command, extra = {}) =>
    JSON.stringify({
      hookEventName: 'pre_tool_use',
      hook_event_name: 'PreToolUse',
      toolName: 'run_terminal_command',
      toolInput: { command },
      ...extra,
    }),
  // Cursor puts the conversation on every hook; a confirmation code is bound to it.
  cursor: (command, extra = {}) => JSON.stringify({ hook_event_name: 'beforeShellExecution', command, conversation_id: CONV, ...extra }),
};

// Returns { decision, reason }; decision null = allow. A crash must never read as silence, because
// silence means ALLOW under Claude Code and Grok. `env` (default: this process's) reaches the git
// the hook runs.
const decideRaw = (input, source = 'claude', hook = HOOK, env) => {
  // A timeout, because the hook shells out to git: an unreachable origin or a credential prompt
  // could otherwise hang the suite.
  const r = spawnSync(process.execPath, [hook], { input, encoding: 'utf8', timeout: 30000, env });
  if (r.error) throw r.error;
  if (r.status !== 0) return { decision: 'hook-crashed', reason: (r.stderr || '').trim().slice(0, 200) };
  const out = (r.stdout || '').trim();
  if (source === 'cursor') {
    // Cursor blocks on a response it cannot parse, and does not document silence as allow.
    assert.ok(out, 'cursor: the hook must answer explicitly, never with silence');
    const parsed = JSON.parse(out);
    assert.deepStrictEqual(
      Object.keys(parsed).sort(),
      parsed.permission === 'allow' ? ['permission'] : ['agent_message', 'permission', 'user_message'],
      `cursor envelope: unexpected keys ${JSON.stringify(Object.keys(parsed))}`,
    );
    return { decision: parsed.permission === 'allow' ? null : parsed.permission, reason: parsed.user_message || '' };
  }
  if (!out) return { decision: null, reason: '' };
  const o = JSON.parse(out).hookSpecificOutput;
  // Claude Code's schema requires hookEventName: 'PreToolUse'; an answer that fails it is a
  // non-blocking error there, which would turn every ask into an allow. Grok reads the same.
  assert.strictEqual(o.hookEventName, 'PreToolUse', `${source}: hookEventName must be PreToolUse`);
  return { decision: o.permissionDecision, reason: o.permissionDecisionReason || '' };
};
const decide = (command, source = 'claude', extra, env) => decideRaw(envelope[source](command, extra), source, HOOK, env);

// Repo-state-independent decisions (decided before any git call, or not an invocation at all).
const decisionCases = [
  // A ref that is NAMED but unreadable must never be guessed at.
  ['gh pr create --base main --head "feat/x"', 'ask', 'names --head', 'quoted --head asks'],
  ['gh pr create --base "main"', 'ask', 'names --base', 'quoted --base asks'],
  ['git status -sb', null, '', 'unrelated command passes through'],
  // `--help` creates nothing. The last two guard the fix itself: `--help` inside a quoted title is
  // argument text, and a value merely STARTING with -h is not the flag.
  ['gh pr create --help', null, '', '--help is a usage lookup, not a create'],
  ['gh pr create -h', null, '', '-h likewise'],
  ['gh pr create --title "see --help" --base main --head "x"', 'ask', 'names --head', 'a quoted --help in a title is not a help flag'],
  ['gh pr create --title -hello --base main --head "x"', 'ask', 'names --head', 'a value starting with -h is not the help flag'],
  ['git commit -m "bash -c \'gh pr create\'"', null, '', 'quoted wrapper passes through'],
  ['gh pr create --repo other/repo --base main --head feat/x', 'ask', 'another repository', 'a cross-repo PR asks'],
  // The attached shorthand `gh` accepts. While the parser missed it, this skipped the cross-repo
  // escape hatch and was judged against THIS repo's refs.
  ['gh pr create -Rother/repo --base main --head feat/x', 'ask', 'another repository', 'attached -R shorthand still reaches the cross-repo ask'],
  ['gh pr create --base main --head someone:feature-x', 'ask', 'fork ref', 'a fork head asks rather than denying'],
  ['gh pr create --base main && gh pr create --base Dev', 'ask', 'more than one', 'two invocations ask, since only the first is judged'],
  // A value never starts with `-`: a quoted base followed by another option is still unreadable,
  // never that option (this once read as base "--title").
  ['gh pr create --base "main" --title x', 'ask', 'names --base', 'a quoted --base followed by another option stays unreadable'],
  // An EVEN run of backslashes before a newline is escaped backslashes, not a line continuation, so
  // the next line is a command of its own (reading it as a continuation hid this create).
  ['echo a\\\\\ngh pr create --base "main"', 'ask', 'names --base', 'an escaped backslash at a line end does not hide the next command'],
];

// Cursor never gets an ask: it gets a deny carrying a one-time code the developer confirms.
for (const [cmd, want, mustSay, label] of decisionCases) {
  for (const source of ['claude', 'powershell', 'grok', 'cursor']) {
    const got = decide(cmd, source);
    const expect = source === 'cursor' && want === 'ask' ? 'deny' : want;
    check(got.decision === expect, `${source}: ${label}: expected ${JSON.stringify(expect)}, got ${JSON.stringify(got)}`);
    check(got.reason.includes(mustSay), `${source}: ${label}: reason should mention ${JSON.stringify(mustSay)}, got ${JSON.stringify(got.reason)}`);
    if (source === 'cursor' && want === 'ask') {
      check(CODE.test(got.reason), `cursor: ${label}: the deny must carry a confirmation code, got ${JSON.stringify(got.reason)}`);
    }
  }
}

// The whole Cursor path: a code, the developer's `confirm`, one allowed retry, then a new code.
// (A command decided before any git call, so this stays independent of the checkout's state.)
{
  const cmd = 'gh pr create --base main --head "confirm-path"';
  const first = decide(cmd, 'cursor');
  const code = (CODE.exec(first.reason) || [])[1];
  check(first.decision === 'deny' && code, `cursor: an ask is a deny with a code (got ${JSON.stringify(first)})`);
  check(first.reason.includes('Agent: show the developer'), 'cursor: the instructions travel in user_message, the only text Cursor shows the model');
  check(!confirmations.confirm(code, { conversationId: 'another-chat' }).ok, 'cursor: a confirm typed in another chat confirms nothing');
  check(confirmations.confirm(code, { conversationId: CONV }).ok, 'cursor: the developer confirms the code in this chat');
  const retry = decide(cmd, 'cursor');
  check(retry.decision === null, `cursor: the confirmed command passes once (got ${JSON.stringify(retry)})`);
  const again = decide(cmd, 'cursor');
  check(again.decision === 'deny' && !again.reason.includes(code), `cursor: running it again needs a new code (got ${JSON.stringify(again)})`);
  // Claude Code and Grok are untouched by any of this: they still ask.
  check(decide(cmd, 'claude').decision === 'ask', 'claude: the same command still asks');
  // No code where nobody can answer it in this chat: a subagent, or a call with no conversation.
  let got = decide(cmd, 'cursor', { parent_tool_call_id: 'tool-1' });
  check(got.decision === 'deny' && got.reason.includes('subagent') && !CODE.test(got.reason), `cursor: a subagent gets a plain deny, no code (got ${JSON.stringify(got)})`);
  got = decide(cmd, 'cursor', { conversation_id: '' });
  check(got.decision === 'deny' && got.reason.includes('no conversation id') && !CODE.test(got.reason), `cursor: no conversation, no code (got ${JSON.stringify(got)})`);
  // The main agent opens every PR; a subagent never does, in any tool, whatever its type.
  for (const [source, extra, label] of [
    ['claude', { agent_id: 'a1b2c3', agent_type: 'lead' }, 'claude lead'],
    ['claude', { agent_id: 'a1b2c3', agent_type: 'verifier' }, 'claude verifier'],
    ['cursor', { parent_tool_call_id: 'tool-1' }, 'cursor subagent'],
    ['grok', { subagentType: 'lead', sessionId: 's-child' }, 'grok child'],
  ]) {
    got = decide('gh pr create --base main --head feat/x', source, extra);
    check(got.decision === 'deny' && got.reason.includes('never opens a PR') && !got.reason.startsWith('HAND BACK:'), `${label}: gh pr create is denied outright (got ${JSON.stringify(got)})`);
  }
  // The main sessions are not subagents: Claude Code's agent_type alone (a session started with
  // --agent) and a Grok root session still reach the ordinary checks.
  check(decide(cmd, 'claude', { agent_type: 'lead' }).decision === 'ask', 'claude: agent_type without agent_id is the main session');
  check(decide(cmd, 'grok', { sessionId: 's-root' }).decision === 'ask', 'grok: a root session is not a child');
}

// An explicit head that cannot exist must produce a decision rather than silence, and must name
// that head rather than the branch we happen to be standing on (deny when origin was reachable,
// ask when it was not).
const badHead = decide('gh pr create --base main --head no-such-head-xyz');
check(badHead.decision === 'deny' || badHead.decision === 'ask', `an explicit missing head must not be silent (got ${JSON.stringify(badHead)})`);
check(badHead.reason.includes('no-such-head-xyz'), `the reason should name the explicit head, got ${JSON.stringify(badHead.reason)}`);

// A PowerShell payload is read with PowerShell's rules, and ONLY those (the tool says which shell
// ran). Each case reads differently under a POSIX reading, so a hook that scanned PowerShell as POSIX
// (or as both) fails one of them.
let ps = decide('git commit -m "fix C:\\temp\\" ; gh pr create --base "main"', 'powershell');
check(ps.decision === 'ask' && ps.reason.includes('names --base'), `PowerShell: a backslash does not escape the quote, so the create after it is judged (got ${JSON.stringify(ps)})`);
ps = decide('echo hi # ; gh pr create --base "main"', 'powershell');
check(ps.decision === null, `PowerShell: a commented-out create is not judged (got ${JSON.stringify(ps)})`);

// The exact shape that shipped broken, named so a reviewer can find it: Grok's camelCase payload.
check(decide('gh pr create --base "main"', 'grok').decision !== null, 'grok: a camelCase `gh pr create` payload must never be silently allowed');
// And the alias shape older Grok builds and hand-written probes send.
check(
  decideRaw(JSON.stringify({ toolName: 'Bash', toolInput: { command: 'gh pr create --base "main"' } }), 'grok').decision === 'ask',
  'grok: the `Bash` alias shape is read the same way',
);

// ---- Windows shells, decided on any OS (pure functions with the platform passed in) -------------
// A Git Bash path is the Windows path it names; read as-is it resolved to C:\c\Users\..., where git
// found nothing and the guard asked about a "detached HEAD".
check(core.msysToNative('/c/Users/dev/repo', 'win32') === 'C:/Users/dev/repo', 'msysToNative: /c/... is drive C');
check(core.msysToNative('/c:/Users/dev/repo', 'win32') === 'C:/Users/dev/repo', "msysToNative: Cursor's /c:/... too");
check(core.msysToNative('/d', 'win32') === 'D:/', 'msysToNative: a bare drive');
check(core.msysToNative('/tmp/x', 'win32') === '/tmp/x', 'msysToNative: anything else is left alone');
check(core.msysToNative('/c/Users/dev/repo', 'linux') === '/c/Users/dev/repo', 'msysToNative: off Windows a path is a path');
// PowerShell has no `<<` heredoc, so a command with one is POSIX: read as PowerShell, a commit
// message mentioning `gh pr create` inside the heredoc was judged as a command.
const heredoc = "git commit -F - <<'EOF'\nfix: run gh pr create later\nEOF";
check(core.dialectsFor({ toolName: 'run_terminal_command', command: heredoc }, 'win32').join() === 'posix', 'dialectsFor: a heredoc means POSIX, even on Windows');
check(core.dialectsFor({ toolName: 'run_terminal_command', command: 'gh pr create' }, 'win32').join() === 'posix,powershell', 'dialectsFor: otherwise Windows reads both');
check(core.dialectsFor({ toolName: 'run_terminal_command', command: 'cat <<< x; gh pr create' }, 'win32').join() === 'posix,powershell', 'dialectsFor: a here-string (<<<) is not a heredoc');

// Cursor on Windows pipes hook input through Windows PowerShell 5.1: a UTF-8 byte-order mark first,
// and non-ASCII text read in the ANSI code page. Live QA, 2026-10-07: unhandled, every Cursor guard
// answered "unreadable" in Claude Code's format, which Cursor ignores, and a force push ran.
{
  const BOM8 = Buffer.from([0xef, 0xbb, 0xbf]);
  const json = JSON.stringify({ hook_event_name: 'beforeShellExecution', command: 'git commit -m "café € ñ"', conversation_id: CONV });
  const ansiMisread = (s) => Buffer.from(new TextDecoder('windows-1252').decode(Buffer.from(s, 'utf8')), 'utf8');
  check(core.decodeHookInput(Buffer.concat([BOM8, Buffer.from(json)])) === json, 'decodeHookInput: a UTF-8 byte-order mark is dropped');
  check(core.decodeHookInput(Buffer.concat([BOM8, ansiMisread(json)])) === json, 'decodeHookInput: after it, text read in the ANSI code page is restored ("cafÃ©" is "café" again)');
  check(core.decodeHookInput(ansiMisread(json)) !== json, 'decodeHookInput: without the mark nothing is reinterpreted');
  check(core.decodeHookInput(Buffer.concat([BOM8, Buffer.from('{"command":"café"}')])) === '{"command":"café"}', 'decodeHookInput: text that was never misread is left as it came');
  check(core.decodeHookInput(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(json, 'utf16le')])) === json, 'decodeHookInput: UTF-16 LE with its mark');
  check(core.decodeHookInput(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(json, 'utf16le').swap16()])) === json, 'decodeHookInput: UTF-16 BE with its mark');
  check(core.decodeHookInput(Buffer.from(json)) === json, 'decodeHookInput: plain UTF-8 is untouched');
  const marked = readHookPayload('﻿' + json);
  check(marked.host === 'cursor' && marked.kind === 'ok' && marked.command === 'git commit -m "café € ñ"', `readHookPayload: a byte-order mark before Cursor's JSON (got ${marked.kind})`);
  const cut = readHookPayload('{"hook_event_name":"beforeShellExecution","command":"git push --force');
  check(cut.host === 'cursor' && cut.source === 'cursor' && cut.kind === 'unreadable', `readHookPayload: unparseable but plainly Cursor's is answered in Cursor's format (got ${cut.host})`);
  const out = decideRaw(Buffer.concat([BOM8, Buffer.from(envelope.cursor('git status'))]), 'cursor');
  check(out.decision === null, `cursor on Windows: behind a byte-order mark an unrelated command gets Cursor's explicit allow (got ${JSON.stringify(out)})`);
  const cutOut = decideRaw('{"hook_event_name":"beforeShellExecution","command":"gh pr create --base', 'cursor');
  check(cutOut.decision === 'deny', `cursor: an unparseable Cursor input is a Cursor deny (got ${JSON.stringify(cutOut)})`);
}

// ---- An unreadable payload asks; it is NOT "some other command" ----------------------------------
const unreadableCases = [
  ['{}', 'an empty object'],
  ['not json at all', 'a non-JSON body'],
  ['null', 'a JSON null'],
  ['{"tool_input":"not-json-either"}', 'a tool_input string that is not JSON'],
  ['{"tool_name":"Bash","tool_input":{}}', 'a Bash call with no command'],
  ['{"tool_name":"PowerShell","tool_input":{"command":null}}', 'a PowerShell call with no command'],
  ['{"toolName":"run_terminal_command","toolInput":{"command":42}}', 'a Grok shell call with a non-string command'],
];
for (const [raw, label] of unreadableCases) {
  const got = decideRaw(raw);
  check(got.decision === 'ask', `unreadable payload (${label}) must ask, not allow`);
  check(got.reason.includes('could not read'), `unreadable payload (${label}): reason should say it could not read the call, got ${JSON.stringify(got.reason)}`);
}

// ---- readHookPayload normalises every shape to one result ----------------------------------------
// `source` is the OUTPUT envelope, not the vendor: Claude Code and Grok share one.
const payloadCases = [
  [JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'gh pr create' } }), { host: 'claude', source: 'claude', kind: 'ok', command: 'gh pr create' }, 'Claude Code shape'],
  [JSON.stringify({ tool_name: 'PowerShell', tool_input: { command: 'gh pr create' } }), { host: 'claude', source: 'claude', kind: 'ok', command: 'gh pr create' }, 'Claude Code PowerShell shape'],
  [envelope.grok('gh pr create'), { host: 'grok', source: 'claude', kind: 'ok', command: 'gh pr create' }, 'Grok real shape'],
  [JSON.stringify({ toolName: 'Bash', toolInput: { command: 'gh pr create' } }), { host: 'grok', source: 'claude', kind: 'ok', command: 'gh pr create' }, 'Grok alias shape'],
  [JSON.stringify({ hook_event_name: 'beforeShellExecution', command: 'gh pr create' }), { host: 'cursor', source: 'cursor', kind: 'ok', command: 'gh pr create' }, 'Cursor top-level command'],
  [
    JSON.stringify({ hook_event_name: 'beforeMCPExecution', tool_name: 'execute_sql', tool_input: '{"query":"SELECT 1"}', command: 'npx some-server' }),
    { host: 'cursor', source: 'cursor', kind: 'ok', command: '' },
    "Cursor MCP: tool_input as a JSON string, and the server's launch command is never read as the user's",
  ],
  ['{}', { host: 'claude', source: 'claude', kind: 'unreadable', command: '' }, 'no recognised envelope'],
  ['[1,2,3]', { host: 'claude', source: 'claude', kind: 'unreadable', command: '' }, 'an array'],
  [JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'x' } }), { host: 'claude', source: 'claude', kind: 'not-mine', command: '' }, "another tool's envelope stays not-mine"],
];
for (const [raw, want, label] of payloadCases) {
  const got = readHookPayload(raw);
  check(got.host === want.host, `readHookPayload host: ${label} (got ${got.host})`);
  check(got.source === want.source, `readHookPayload source: ${label}`);
  check(got.kind === want.kind, `readHookPayload kind: ${label} (got ${got.kind})`);
  check((got.command || '') === want.command, `readHookPayload command: ${label}`);
}
check(readHookPayload(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'x' }, cwd: '/w/t' })).cwd === '/w/t', 'readHookPayload: Claude cwd is read');
check(readHookPayload(envelope.grok('x', { cwd: '/w/g' })).cwd === '/w/g', 'readHookPayload: Grok cwd is read');
check(
  readHookPayload(JSON.stringify({ hook_event_name: 'beforeShellExecution', command: 'x', workspace_roots: ['/w/c'] })).cwd === '/w/c',
  'readHookPayload: Cursor workspace root is the fallback cwd',
);

// ---- 4. Branch state, in fixture repos named by the payload's cwd --------------------------------
// Each fixture is a throwaway clone of a throwaway bare "origin", so pushes and fetches are local
// and the decisions are deterministic offline. The HOOK process runs in this checkout; only the
// payload says where the session is, which is the point.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-sync-'));
const g = (cwd, ...args) =>
  spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    encoding: 'utf8',
  });
try {
  const origin = path.join(tmp, 'origin.git');
  const work = path.join(tmp, 'work');
  g(tmp, 'init', '--bare', '-b', 'main', origin);
  g(tmp, 'clone', '-q', origin, work);
  g(work, 'commit', '-q', '--allow-empty', '-m', 'root');
  g(work, 'push', '-q', 'origin', 'main');
  g(work, 'checkout', '-q', '-b', 'feat');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'feat 1');
  g(work, 'push', '-q', '-u', 'origin', 'feat');

  const inWork = { cwd: work };
  let got = decide('gh pr create --base main', 'claude', inWork);
  check(got.decision === null, `fixture: a synced, pushed head is allowed silently (got ${JSON.stringify(got)})`);
  got = decide('gh pr create --base main', 'cursor', inWork);
  check(got.decision === null, `fixture: Cursor gets an explicit allow for the same state (got ${JSON.stringify(got)})`);

  // A `cd` before the create: judged in the checkout it moves to, not the session's directory.
  got = decide(`cd ${work.split(path.sep).join('/')} && gh pr create --base main`, 'claude', { cwd: tmp });
  check(got.decision === null, `fixture: \`cd <synced checkout> && gh pr create\` is judged there (got ${JSON.stringify(got)})`);
  if (process.platform === 'win32') {
    // The same checkout through a Git Bash path (/c/Users/...), which once resolved to C:\c\Users\...
    const msys = `/${work[0].toLowerCase()}${work.slice(2).split(path.sep).join('/')}`;
    got = decide(`cd ${msys} && gh pr create --base main`, 'claude', { cwd: tmp });
    check(got.decision === null, `fixture: \`cd /c/... && gh pr create\` is judged in that checkout (got ${JSON.stringify(got)})`);
  }
  // --repo naming this very repository, by an HTTPS or an SSH origin, is judged like no --repo at all
  // (it asked every time). The origin reads as GitHub; insteadOf keeps the fetch local.
  const originPosix = origin.split(path.sep).join('/');
  for (const url of ['https://github.com/example-org/example.git', 'git@github.com:example-org/example.git']) {
    g(work, 'config', '--add', `url.${originPosix}.insteadOf`, url);
    g(work, 'config', 'remote.origin.url', url);
    got = decide('gh pr create --repo Example-Org/example --base main', 'claude', inWork);
    check(got.decision === null, `fixture: --repo naming this repository (${url}) is judged as without it (got ${JSON.stringify(got)})`);
  }
  got = decide('gh pr create --repo other-org/example --base main', 'claude', inWork);
  check(got.decision === 'ask' && got.reason.includes('another repository'), `fixture: --repo naming another repository still asks (got ${JSON.stringify(got)})`);
  got = decide('cd "$X" && gh pr create --base main', 'claude', inWork);
  check(got.decision === 'ask' && got.reason.includes('changes directory'), `fixture: a cd the guard cannot resolve asks (got ${JSON.stringify(got)})`);
  got = decide('timeout 60 gh pr create --base "main"', 'claude', inWork);
  check(got.decision === 'ask' && got.reason.includes('names --base'), `fixture: a timeout prefix does not hide the create (got ${JSON.stringify(got)})`);

  g(work, 'commit', '-q', '--allow-empty', '-m', 'feat 2 (unpushed)');
  got = decide('gh pr create --base main', 'grok', inWork);
  check(got.decision === 'deny' && got.reason.includes('unpushed'), `fixture: unpushed commits deny (got ${JSON.stringify(got)})`);
  got = decide('gh pr create -R example-org/example --base main', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('unpushed'), `fixture: with --repo naming this repository the normal checks still run (got ${JSON.stringify(got)})`);
  // A push in the same command has not run yet (GD-4): the deny says to run each step alone.
  got = decide('git push origin feat; gh pr create --base main --body-file body.md', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('unpushed') && got.reason.includes('run each step as its own command'), `fixture: an unpushed deny says to run each step as its own command (got ${JSON.stringify(got)})`);
  // ...unless it is a push of the head joined by `&&` right before the create, which runs the create
  // only once the push succeeded (2026-10-26): then what it pushes is judged.
  for (const push of ['git push origin feat', 'git push -u origin HEAD', 'git push origin HEAD:refs/heads/feat', 'git push --force-with-lease origin +feat:feat']) {
    got = decide(`${push} && gh pr create --base main --head feat`, 'claude', inWork);
    check(got.decision === null, `fixture: \`${push} && gh pr create\` is judged by what the push sends (got ${JSON.stringify(got)})`);
  }
  for (const [push, why] of [['git push -n origin feat', 'a dry run'], ['git push origin other', 'another branch'], ['git push upstream feat', 'another remote'], ['git -C ../x push origin feat', 'another checkout'], ['git push origin feat && echo pushed', 'not right before the create']]) {
    got = decide(`${push} && gh pr create --base main --head feat`, 'claude', inWork);
    check(got.decision === 'deny' && got.reason.includes('unpushed'), `fixture: a chained push of ${why} gets no credit (got ${JSON.stringify(got)})`);
  }
  g(work, 'push', '-q');

  // main moves on without feat: the head is now behind its base.
  const other = path.join(tmp, 'other');
  g(tmp, 'clone', '-q', origin, other);
  g(other, 'commit', '-q', '--allow-empty', '-m', 'main moves');
  g(other, 'push', '-q', 'origin', 'main');
  got = decide('gh pr create --base main', 'powershell', inWork);
  check(got.decision === 'deny' && got.reason.includes('behind origin/main'), `fixture: a head behind its base denies (got ${JSON.stringify(got)})`);
  got = decide('git push origin feat && gh pr create --base main', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('behind origin/main'), `fixture: a chained push does not excuse a head behind its base (got ${JSON.stringify(got)})`);
  // A Claude Code cloud session opens its PRs over REST (no GraphQL there): the same checks judge it.
  const CLOUD = { ...process.env, CLAUDE_CODE_REMOTE: 'true' };
  const LAPTOP = { ...process.env };
  delete LAPTOP.CLAUDE_CODE_REMOTE;
  const REST = 'gh api -X POST repos/{owner}/{repo}/pulls -f head=feat -f base=main -f title=x -F body=@body.md';
  got = decide(REST, 'claude', inWork, CLOUD);
  check(got.decision === 'deny' && got.reason.includes('behind origin/main'), `cloud: a REST create from a head behind its base denies (got ${JSON.stringify(got)})`);
  got = decide(REST.replace('-X POST ', ''), 'claude', inWork, CLOUD);
  check(got.decision === 'deny' && got.reason.includes('behind origin/main'), `cloud: ...so does one whose POST its fields imply (got ${JSON.stringify(got)})`);
  got = decide('gh api -X POST repos/{owner}/{repo}/pulls -f base=main -f title=x', 'claude', inWork, CLOUD);
  check(got.decision === 'deny' && got.reason.includes('-f head=<branch>'), `cloud: a REST create that names no head is denied, with the form (got ${JSON.stringify(got)})`);
  got = decide('gh api -X POST repos/{owner}/{repo}/pulls --input pr.json', 'claude', inWork, CLOUD);
  // In a cloud session an ask is the developer's one-time code (here no session id, so a plain deny).
  const asked = (g) => g.decision === 'deny' && g.reason.includes("needs the developer's confirmation");
  check(asked(got) && got.reason.includes('from a file'), `cloud: a REST create from a file asks, by code (got ${JSON.stringify(got)})`);
  got = decide('gh api -X POST repos/other-org/other/pulls -f head=feat -f base=main', 'claude', inWork, CLOUD);
  check(asked(got) && got.reason.includes('another repository'), `cloud: a REST create in another repository asks, by code (got ${JSON.stringify(got)})`);
  got = decide(REST.replace('gh api ', 'gh api --hostname ghe.example '), 'claude', inWork, CLOUD);
  check(asked(got) && got.reason.includes('another host (ghe.example'), `cloud: a REST create sent to another host asks, by code (got ${JSON.stringify(got)})`);
  got = decide('gh api -X POST https://ghe.example/api/v3/repos/{owner}/{repo}/pulls -f head=feat -f base=main', 'claude', inWork, CLOUD);
  check(asked(got) && got.reason.includes('another host (ghe.example'), `cloud: ...so does one whose full URL names it (got ${JSON.stringify(got)})`);
  got = decide(REST, 'claude', { ...inWork, agent_id: 'a-1', agent_type: 'lead' }, CLOUD);
  check(got.decision === 'deny' && got.reason.includes('A subagent never opens a PR'), `cloud: a subagent's REST create is denied (got ${JSON.stringify(got)})`);
  got = decide('gh api repos/{owner}/{repo}/pulls', 'claude', inWork, CLOUD);
  check(got.decision === null, `cloud: listing the PRs opens none (got ${JSON.stringify(got)})`);
  got = decide(REST, 'claude', inWork, LAPTOP);
  check(got.decision === null, `laptop: the PR guard leaves a REST create to the git-policy guard, which denies it there (got ${JSON.stringify(got)})`);

  // A branch that origin has never seen.
  g(work, 'checkout', '-q', '-b', 'never-pushed');
  got = decide('gh pr create --base main', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('not pushed'), `fixture: a never-pushed head denies (got ${JSON.stringify(got)})`);
  // Pushed first in the same command, it is judged by its local tip, here behind main.
  got = decide('git push -u origin HEAD && gh pr create --base main', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('behind origin/main'), `fixture: a never-pushed head pushed by the same command is judged by its local tip (got ${JSON.stringify(got)})`);

  // A detached HEAD in the SESSION's checkout (the hook's own checkout is irrelevant).
  g(work, 'checkout', '-q', '--detach');
  got = decide('gh pr create --base main', 'claude', inWork);
  check(got.decision === 'ask' && got.reason.includes('Detached HEAD'), `fixture: the session's detached HEAD is what gets judged (got ${JSON.stringify(got)})`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- 5. The base gh would use: branch.<head>.gh-merge-base --------------------------------------
// With no --base, gh reads this per-branch key before the repo default. Exit 1 is "not set" and
// falls back to the default; any other failure must ask, because guessing the default judges a
// different base than the PR will get. (A rewrite once read every failure as "not set".)
// GIT_CONFIG is read by `git config` alone, so pointing it at a broken file fails exactly that one
// read while every other git call in the hook still works.
const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-sync-base-'));
try {
  const origin = path.join(tmpBase, 'origin.git');
  const work = path.join(tmpBase, 'work');
  g(tmpBase, 'init', '--bare', '-b', 'main', origin);
  g(tmpBase, 'clone', '-q', origin, work);
  g(work, 'commit', '-q', '--allow-empty', '-m', 'root');
  g(work, 'push', '-q', 'origin', 'main', 'main:Dev');
  g(work, 'checkout', '-q', '-b', 'feat');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'feat 1');
  g(work, 'push', '-q', '-u', 'origin', 'feat');
  // Dev moves on and main does not, so feat is level with main and behind Dev.
  g(work, 'checkout', '-q', '--detach', 'origin/Dev');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'Dev moves');
  g(work, 'push', '-q', 'origin', 'HEAD:Dev');
  g(work, 'checkout', '-q', 'feat');
  const inWork = { cwd: work };

  let got = decide('gh pr create --fill', 'claude', inWork);
  check(got.decision === null, `merge-base: an unset key (git exit 1) falls back to the default branch (got ${JSON.stringify(got)})`);

  g(work, 'config', 'branch.feat.gh-merge-base', 'Dev');
  got = decide('gh pr create --fill', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('behind origin/Dev'), `merge-base: the configured base is the one judged (got ${JSON.stringify(got)})`);
  got = decide('gh pr create --fill --base main', 'claude', inWork);
  check(got.decision === null, `merge-base: an explicit --base wins over the key, as in gh (got ${JSON.stringify(got)})`);

  const broken = path.join(tmpBase, 'broken.cfg');
  fs.writeFileSync(broken, 'this is not git config\n');
  const brokenEnv = { ...process.env, GIT_CONFIG: broken };
  got = decide('gh pr create --fill', 'claude', inWork, brokenEnv);
  check(
    got.decision === 'ask' && got.reason.includes('gh-merge-base'),
    `merge-base: a key git cannot read asks, never falls back to the default branch (got ${JSON.stringify(got)})`,
  );
  got = decide('gh pr create --fill', 'cursor', inWork, brokenEnv);
  check(got.decision === 'deny' && got.reason.includes('gh-merge-base') && CODE.test(got.reason), `merge-base: the same under Cursor is a deny with a code (got ${JSON.stringify(got)})`);
  got = decide('gh pr create --fill --base main', 'claude', inWork, brokenEnv);
  check(got.decision === null, `merge-base: the remedy the ask gives (an explicit --base) works (got ${JSON.stringify(got)})`);

  // The two flows a two-tier repo has besides the working branch. Neither had a case.
  g(work, 'remote', 'set-head', 'origin', 'main');
  // The back-merge: a PR whose head is the default branch lacks the base's commits by construction.
  got = decide('gh pr create --base Dev --head main', 'claude', inWork);
  check(got.decision === null, `back-merge: a default-branch head behind its base is still allowed (got ${JSON.stringify(got)})`);
  // The promotion: the integration branch behind production is denied, with the flow's own remedy.
  fs.mkdirSync(path.join(work, '.agent-tooling'), { recursive: true });
  fs.writeFileSync(path.join(work, '.agent-tooling', 'repo.json'), JSON.stringify({ schemaVersion: 1, branches: { production: 'main', integration: 'Dev' }, ci: { requiredChecks: ['ci'] } }));
  g(work, 'checkout', '-q', '--detach', 'origin/main');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'main moves');
  g(work, 'push', '-q', 'origin', 'HEAD:main');
  g(work, 'checkout', '-q', 'feat');
  got = decide('gh pr create --base main --head Dev', 'claude', inWork);
  check(
    got.decision === 'deny' && got.reason.includes('behind origin/main') && got.reason.includes('promotion flow'),
    `promotion: an integration head behind production is denied, with the promotion-flow caveat (got ${JSON.stringify(got)})`,
  );
  fs.rmSync(path.join(work, '.agent-tooling'), { recursive: true, force: true });

  // A Cursor cloud agent (its commit identity) cannot collect a confirmation: anyone who can message
  // it could answer. Same rule, so the step waits for the developer: a plain deny, no code.
  g(work, 'config', 'user.email', 'cursoragent@cursor.com');
  got = decide('gh pr create --base main --head "x"', 'cursor', inWork);
  check(got.decision === 'deny' && got.reason.includes('cloud agent') && !CODE.test(got.reason), `cloud: no code, the step waits for the developer (got ${JSON.stringify(got)})`);
  g(work, 'config', '--unset', 'user.email');
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

// ---- A fork: the base lives on the remote gh repo set-default marked ------------------------------
// origin is the fork, level with its own main; the upstream's main has moved on. Judging against
// origin/main would allow a head that the upstream PR finds behind.
const tmpFork = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-sync-fork-'));
try {
  const upstream = path.join(tmpFork, 'upstream.git');
  const fork = path.join(tmpFork, 'fork.git');
  const work = path.join(tmpFork, 'work');
  g(tmpFork, 'init', '--bare', '-b', 'main', upstream);
  g(tmpFork, 'init', '--bare', '-b', 'main', fork);
  g(tmpFork, 'clone', '-q', fork, work);
  g(work, 'commit', '-q', '--allow-empty', '-m', 'root');
  g(work, 'push', '-q', 'origin', 'main');
  g(work, 'remote', 'add', 'upstream', upstream);
  g(work, 'push', '-q', 'upstream', 'main');
  g(work, 'checkout', '-q', '-b', 'feat');
  g(work, 'commit', '-q', '--allow-empty', '-m', 'feat 1');
  g(work, 'push', '-q', '-u', 'origin', 'feat');
  // The upstream moves on, without the fork hearing about it.
  const other = path.join(tmpFork, 'other');
  g(tmpFork, 'clone', '-q', upstream, other);
  g(other, 'commit', '-q', '--allow-empty', '-m', 'upstream moves');
  g(other, 'push', '-q', 'origin', 'main');
  const inWork = { cwd: work };

  let got = decide('gh pr create --base main', 'claude', inWork);
  check(got.decision === null, `fork: with no gh-resolved mark the base is origin's, which is level (got ${JSON.stringify(got)})`);
  g(work, 'config', 'remote.upstream.gh-resolved', 'base');
  got = decide('gh pr create --base main', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('behind upstream/main'), `fork: the marked remote's base is the one judged, and fetched (got ${JSON.stringify(got)})`);
  // The fork's own default branch aimed upstream is no back-merge, so being behind is not excused.
  g(work, 'remote', 'set-head', 'origin', 'main');
  g(work, 'checkout', '-q', 'main');
  got = decide('gh pr create --base main --head main', 'claude', inWork);
  check(got.decision === 'deny' && got.reason.includes('behind upstream/main'), `fork: the fork's default branch behind the upstream is denied (got ${JSON.stringify(got)})`);
} finally {
  fs.rmSync(tmpFork, { recursive: true, force: true });
}

// ---- The shared core missing: the guard asks instead of failing open -----------------------------
const lone = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-sync-lone-'));
try {
  const copy = path.join(lone, 'check-pr-sync.js');
  fs.copyFileSync(HOOK, copy); // no lib/ beside it
  let got = decideRaw(envelope.claude('gh pr create --base main'), 'claude', copy);
  check(got.decision === 'ask' && got.reason.includes('cannot run'), `no core: a PR create asks (got ${JSON.stringify(got)})`);
  got = decideRaw(envelope.cursor('gh pr create --base main'), 'cursor', copy);
  check(got.decision === 'deny', `no core: Cursor denies (got ${JSON.stringify(got)})`);
  got = decideRaw(envelope.claude('git status'), 'claude', copy);
  check(got.decision === null, `no core: an unrelated command stays silent (got ${JSON.stringify(got)})`);
} finally {
  fs.rmSync(lone, { recursive: true, force: true });
}

console.log(`check-pr-sync: ${pass}/${total} cases passed`);
