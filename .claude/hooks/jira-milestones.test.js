#!/usr/bin/env node
// Tests for jira-milestones.js: which commands count as milestones, the reminder and the marker only
// after a PR merge into the production branch when a task is tracked in Jira (a merge into the
// integration branch, a lookup that fails and every other milestone ask nothing), a Jira write
// clearing the marker, the parent reminder after a transition to Done, a sweep search and every prompt
// recording their times, silence everywhere else (no tracked task, an ordinary command, Cursor's or
// Grok's run of the hook, a broken payload), and every part only for the `jira` feature
// (agent.features: unticked, nothing said or written). Vendored by Marshal's sync.js; run directly or
// through .claude/hooks/run-tests.js.

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const hook = require('./jira-milestones.js');
const { milestonePath, sweepPath, taskFile, decide: stopDecide } = require('./check-open-tasks.js');

let pass = 0;
let total = 0;
const check = (cond, msg) => {
  total++;
  assert.ok(cond, msg);
  pass++;
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jira-milestones-'));
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
};
// The features ticked (agent.features), in a global git config of the test's own, never the developer's.
const ticked = (value) => {
  const file = path.join(tmp, `features-${value === null ? 'unset' : value.replace(/\W+/g, '-')}.gitconfig`);
  fs.writeFileSync(file, value === null ? '' : `[agent]\n\tfeatures = ${value}\n`);
  return { GIT_CONFIG_GLOBAL: file, GIT_CONFIG_NOSYSTEM: '1' };
};
const ALL = ticked('all');
// Every case up to the features section runs with every feature ticked: the behaviour before features.
const withAll = (opts = {}) => ({ ...opts, env: { ...(opts.env || process.env), ...ALL } });
const decide = (p, opts) => hook.decide(p, withAll(opts));
// A session's task list, as the agent keeps it: .agent-tooling/state/tasks/<session id>.json.
const setTasks = (dir, sid, ...todos) => write(taskFile(dir, sid), { todos });
try {
  const root = path.join(tmp, 'repo');
  const home = path.join(tmp, 'home');
  write(path.join(root, '.agent-tooling', 'repo.json'), { ec2: { targets: { prod: { tier: 'prod' }, staging: { tier: 'staging' } } } });

  // ---- Which commands are milestones -----------------------------------------------------------------
  const ms = (cmd) => hook.shellMilestone(cmd, root);
  for (const [cmd, what] of [
    ['gh pr merge 42 --merge --match-head-commit abc', 'a PR merge'],
    ['git push && gh pr merge 42 --merge', 'a PR merge'],
    ['gh -R o/r pr merge 42', 'a PR merge'],
    // A cloud session's REST merge.
    ['gh api -X PUT repos/{owner}/{repo}/pulls/42/merge -f merge_method=merge -f sha=abc', 'a PR merge'],
    ['gh api --method PUT repos/o/r/pulls/42/merge -f merge_method=merge -f sha=abc', 'a PR merge'],
    ['gh api repos/o/r/pulls/42/merge', ''],
    ['gh api repos/o/r/pulls/42', ''],
    ['gh workflow run release.yml -f v=1', 'a workflow dispatch'],
    ['gh run rerun 123 --failed', 'a workflow rerun'],
    ['node .claude/scripts/worktree.js land run-1 --result r.json', "a run's landing"],
    ['node .claude/scripts/ssm-run.js prod "systemctl restart app"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "tail log; systemctl restart app"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "cat a > /etc/x"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "cat a & rm b"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "grep x $(rm y)"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "systemctl restart app" && echo done', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "find / -delete"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "journalctl --vacuum-size=100M"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "sudo journalctl --rotate"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "journalctl -u x --flush"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "date --set 2026-10-29"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "date -s 12:00"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "date 102912002026"', 'a production command (prod)'],
    [`node .claude/scripts/ssm-run.js prod "journalctl '--rotate'"`, 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "journalctl --cursor-file=/tmp/cursor"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "journalctl -u x --cursor-file /tmp/cursor"', 'a production command (prod)'],
    ["node .claude/scripts/ssm-run.js prod \"journalctl --cursor-f=/tmp/cursor\"", "a production command (prod)"],
    ['node .claude/scripts/ssm-run.js prod "hostname newname"', 'a production command (prod)'],
    ['node .claude/scripts/ssm-run.js prod "hostname -F /etc/x"', 'a production command (prod)'],
    // ssm-run.js takes --wait <seconds> after the target
    ['node .claude/scripts/ssm-run.js prod --wait 60 "systemctl restart app"', 'a production command (prod)'],
    // --read is the call's own first argument: the words in the remote command do not make it a read check
    ['node .claude/scripts/ssm-run.js prod "echo ssm-run.js --read > /etc/app/banner"', 'a production command (prod)'],
    // an unclosed quote is never judged read-only
    [`node .claude/scripts/ssm-run.js prod "grep 'x /var/log/app.log"`, 'a production command (prod)'],
    // a stray quote in the local command never hides a milestone: a PowerShell path ending in \, a comment
    ['Write-Output "C:\\temp\\"; gh pr merge 42', 'a PR merge'],
    ["# don't merge yet\ngh pr merge 42", 'a PR merge'],
    ['./.claude/scripts/ssm-run.js prod "systemctl restart app"', 'a production command (prod)'],
    ['node "C:/repo/.claude/scripts/ssm-run.js" prod "systemctl restart app"', 'a production command (prod)'],
    ['cd /repo && node .claude/scripts/ssm-run.js prod "systemctl restart app"', 'a production command (prod)'],
    ['GH_DEBUG=1 gh pr merge 7', 'a PR merge'],
  ]) check(ms(cmd).includes(what), `milestone: ${JSON.stringify(cmd)} is ${what} (${ms(cmd)})`);
  for (const cmd of ['gh pr view 42', 'gh pr checks 42', 'gh pr merge 42 --disable-auto', 'gh -R o/r pr merge 42 --disable-auto','git commit -m "gh pr merge later"', 'echo gh workflow run x', 'node .claude/scripts/worktree.js list', 'node .claude/scripts/ssm-run.js staging "tail log"',
    // only an invocation that dispatches a command counts: usage-only, a mention, a stubbed run are no milestone
    'node .claude/scripts/ssm-run.js prod', 'node .claude/scripts/ssm-run.js prod --help', 'grep -n "ssm-run.js prod" README.md', 'cat .claude/scripts/ssm-run.js prod "x"', `echo 'node .claude/scripts/ssm-run.js prod "systemctl restart app"'`, `cat > t.txt <<'EOF'
node .claude/scripts/ssm-run.js prod "systemctl restart app"
EOF`, 'AGENT_TOOLING_AWS_CLI=/tmp/stub node .claude/scripts/ssm-run.js prod "systemctl restart app"', 'node --test .claude/scripts/ssm-run.test.js prod "x"', 'gh run list', 'npm test',
    // P6: a read-only remote command is no production milestone
    `node .claude/scripts/ssm-run.js prod "journalctl -u acme --since '1 hour ago' | tail -50"`, 'node .claude/scripts/ssm-run.js prod "tail -n 100 /var/log/app.log"', 'node .claude/scripts/ssm-run.js prod "cat /etc/os-release"', 'node .claude/scripts/ssm-run.js prod "grep -c ERROR /var/log/app.log"', 'node .claude/scripts/ssm-run.js prod "systemctl is-active acme"', 'node .claude/scripts/ssm-run.js prod "hostname"', 'node .claude/scripts/ssm-run.js prod "hostname -f"', 'node .claude/scripts/ssm-run.js prod "date +%s"', `node .claude/scripts/ssm-run.js prod "date '+%s'"`, 'node .claude/scripts/ssm-run.js prod "date -u"', 'node .claude/scripts/ssm-run.js prod "sudo journalctl -u x && systemctl status x"',
    // an apostrophe inside double quotes is text, not an open single quote
    `node .claude/scripts/ssm-run.js prod "grep \\"can't\\" /var/log/app.log"`,
    // a local command chained after the quoted remote one is not part of it
    'node .claude/scripts/ssm-run.js prod "tail log" && rm -f /tmp/x',
    // a | inside a quoted pattern is part of the command, not a pipe
    `node .claude/scripts/ssm-run.js prod "grep -E 'error|warning' /var/log/app.log"`,
    // a --read check: the script sends nothing but its read-only forms
    'node .claude/scripts/ssm-run.js --read prod "docker ps -a"', 'node .claude/scripts/ssm-run.js --read prod --wait 60 "docker logs --tail 50 web"']) {
    check(ms(cmd) === '', `no milestone: ${JSON.stringify(cmd)}`);
  }

  // ---- The reminder and the marker: only a merge into the production branch ------------------------
  const env = { CLAUDE_PROJECT_DIR: root };
  const post = (tool_name, tool_input, extra = {}) => ({ session_id: 's-1', transcript_path: path.join(tmp, 's-1.jsonl'), cwd: root, hook_event_name: 'PostToolUse', tool_name, tool_input, ...extra });
  const merge = post('Bash', { command: 'gh pr merge 42 --merge' });
  const marker = milestonePath(root, 's-1');
  const ctx = (out) => (out && out.hookSpecificOutput && out.hookSpecificOutput.additionalContext) || '';
  // A fake gh: `gh pr view <pr> --json baseRefName` answers with this base, and each call is kept.
  const asked = [];
  const ghBase = (base) => (args, cwd) => {
    asked.push({ args: args.join(' '), cwd });
    return JSON.stringify({ baseRefName: base });
  };
  const intoMain = { env, root, home, gh: ghBase('main') };

  const untracked = { id: '1', content: 'Untracked task', status: 'in_progress' };
  setTasks(root, 's-1', untracked);
  check(decide(merge, intoMain) === null && !fs.existsSync(marker), 'no task tracked in Jira: silent, and no marker');
  const usage = { id: '2', content: 'Usage report', status: 'in_progress', jira: 'EX-12' };
  setTasks(root, 's-1', untracked, usage);
  asked.length = 0;
  let out = decide(merge, intoMain);
  check(out && out.hookSpecificOutput.hookEventName === 'PostToolUse' && /^Jira milestone: a PR merge into main\. In this same turn, move to Done each Jira-tracked task whose work this merge brought into main/.test(ctx(out)) && ctx(out).includes('Usage report (EX-12)') && /close a parent whose last subtask that was/.test(ctx(out)), `a merge into main with a tracked task: the agent is told to move its work to Done now (${JSON.stringify(out)})`);
  check(asked.length === 1 && asked[0].args === 'pr view 42 --json baseRefName' && asked[0].cwd === root, `...after looking the PR's base up where the command ran (${JSON.stringify(asked)})`);
  check(!ctx(out).includes('Untracked task'), 'only tracked tasks are named');
  check(JSON.parse(fs.readFileSync(marker, 'utf8')).milestones.join() === 'a PR merge into main', 'the milestone is marked for the stop check');
  decide(post('PowerShell', { command: 'gh pr merge 43 --merge' }), intoMain);
  check(JSON.parse(fs.readFileSync(marker, 'utf8')).milestones.length === 2, 'a second merge into main adds to the marker (PowerShell too)');
  fs.rmSync(marker);
  // A merge into the integration branch asks nothing of Jira: the work is Done only once it reaches main.
  asked.length = 0;
  check(decide(merge, { env, root, home, gh: ghBase('Dev') }) === null && !fs.existsSync(marker) && asked.length === 1, 'a merge into Dev: looked up, then silent, and no marker');
  check(decide(merge, { env, root, home, gh: () => { throw new Error('gh: not found'); } }) === null && !fs.existsSync(marker), 'a lookup that fails: silent, and no marker (fail soft)');
  check(decide(merge, { env, root, home, gh: () => 'not json' }) === null && decide(merge, { env, root, home, gh: () => '{}' }) === null && !fs.existsSync(marker), 'a lookup that answers no base: silent');
  // Every other milestone asks nothing of Jira, and never runs the lookup.
  asked.length = 0;
  for (const [tool, input] of [['Bash', { command: 'gh pr merge 42 --disable-auto' }], ['PowerShell', { command: 'gh workflow run deploy.yml' }],['Bash', { command: 'gh run rerun 9' }], ['Bash', { command: 'node .claude/scripts/worktree.js land r-1' }], ['Bash', { command: 'node .claude/scripts/ssm-run.js prod "systemctl restart app"' }], ['mcp__supabase__apply_migration', { name: 'm', query: 'alter table t add c int' }], ['mcp__supabase__execute_sql', { query: 'update t set c = 1 where id = 2' }]]) {
    check(decide(post(tool, input), intoMain) === null && !fs.existsSync(marker), `${JSON.stringify(input.command || input.query)}: no Jira ask, and no marker`);
  }
  check(asked.length === 0, 'no lookup for a milestone that is no merge (a merge turned to auto-merge OFF, --disable-auto, merges nothing)');
  // ...nor for a --disable-auto in a chain: only the command that really merges is looked up.
  out = decide(post('Bash', { command: 'gh pr merge 5 --disable-auto && gh pr merge 6 --merge' }), intoMain);
  check(/a PR merge into main/.test(ctx(out)) && asked.length === 1 && asked[0].args === 'pr view 6 --json baseRefName', `...and in a chain only the real merge is looked up (${JSON.stringify(asked)})`);
  fs.rmSync(marker, { force: true });
  asked.length = 0;
  // Where the merge ran: the folder a cd moved to, its own repo.json's production branch, and a REST merge.
  {
    const other = path.join(tmp, 'other-repo');
    write(path.join(other, '.agent-tooling', 'repo.json'), { schemaVersion: 1, branches: { production: 'trunk', integration: 'develop' } });
    asked.length = 0;
    out = decide(post('Bash', { command: `cd "${other}" && gh pr merge 7 --merge --match-head-commit abc` }), { env, root, home, gh: ghBase('trunk') });
    check(/^Jira milestone: a PR merge into trunk\./.test(ctx(out)) && asked.length === 1 && asked[0].cwd === other, `a cd before the merge: looked up there, against that checkout's production branch (${JSON.stringify(asked)})`);
    check(decide(post('Bash', { command: `cd "${other}" && gh pr merge 7 --merge` }), intoMain) === null, "...where a merge into main is not that checkout's production branch: silent");
    // A merge that names another repository (--repo, a PR URL, a REST path) belongs to that repository's
    // checkout beside this one (origin matching, repo.json present): its production branch, looked up
    // there. With no such checkout it is silent. The session repo's own origin is o/r.
    {
      const git = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
      const bare = { env: { CLAUDE_PROJECT_DIR: root }, root, home };
      const sibling = path.join(tmp, 'other-checkout');
      write(path.join(sibling, '.agent-tooling', 'repo.json'), { schemaVersion: 1, branches: { production: 'trunk' } });
      git(sibling, 'init', '-q');
      git(sibling, 'remote', 'add', 'origin', 'https://github.com/owner/other.git');
      git(root, 'init', '-q');
      git(root, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
      const named = (cmd, gh) => {
        asked.length = 0;
        return decide(post('Bash', { command: cmd }), { ...bare, gh: gh || ghBase('trunk') });
      };
      for (const [label, cmd] of [['--repo', 'gh pr merge 7 --merge --repo owner/other'], ['a PR URL', 'gh pr merge https://github.com/owner/other/pull/7 --merge'], ['a REST path', 'gh api -X PUT repos/owner/other/pulls/7/merge -f merge_method=merge']]) {
        out = named(cmd);
        check(/^Jira milestone: a PR merge into trunk\./.test(ctx(out)) && asked.length === 1 && asked[0].cwd === sibling && / --json baseRefName$/.test(asked[0].args), `a merge in another repository named by ${label}: looked up in its sibling checkout, against that checkout's production branch (${JSON.stringify(asked)})`);
        fs.rmSync(marker, { force: true });
      }
      check(named('gh pr merge 7 --merge --repo owner/unknown', ghBase('main')) === null && asked.length === 0, '...with no checkout of that repository beside this one: silent, no lookup');
      out = named('gh pr merge 7 --merge --repo o/r', ghBase('main'));
      check(/^Jira milestone: a PR merge into main\./.test(ctx(out)) && asked.length === 1 && asked[0].cwd === root, "...while --repo naming the session's own repository stays in this checkout");
      fs.rmSync(marker, { force: true });
    }
    asked.length = 0;
    check(decide(post('Bash', { command: 'cd "$W" && gh pr merge 7 --merge' }), intoMain) === null && asked.length === 0, 'a cd the hook cannot follow: no lookup, silent');
    out = decide(post('Bash', { command: 'gh api -X PUT repos/o/r/pulls/44/merge -f merge_method=merge -f sha=abc' }), intoMain);
    check(/a PR merge into main/.test(ctx(out)) && asked.pop().args === 'pr view 44 --repo o/r --json baseRefName', "a cloud session's REST merge: looked up by its number and repository");
    fs.rmSync(marker);
  }
  write(marker, { at: 1, milestones: ['a PR merge into main'] });
  check(decide(post('Bash', { command: 'gh pr view 42' }), intoMain) === null && fs.existsSync(marker), 'an ordinary command says nothing and leaves the marker');
  for (const jiraTool of ['mcp__atlassian__transitionJiraIssue', 'mcp__claude_ai_Atlassian__addCommentToJiraIssue', 'mcp__atlassian__editJiraIssue',
    // P6: the claude.ai connector and the desktop app's uuid-named one (any prefix before the last "__")
    'mcp__claude_ai_Atlassian_MCP__addOrEditJiraIssueComment', 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__addOrEditJiraIssueComment', 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__transitionJiraIssue', 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__editJiraIssue', 'mcp__8b0cf684-cf74-4d9e-9a66-b8369ea3711a__createJiraIssue', 'mcp__atlassian__createJiraIssue',
    // the connector in a cloud session
    'mcp__Atlassian_MCP__transitionJiraIssue', 'mcp__Atlassian_MCP__addOrEditJiraIssueComment', 'mcp__Atlassian_MCP__editJiraIssue']) {
    write(marker, { at: 1, milestones: ['a PR merge'] });
    check(decide(post(jiraTool, { issueIdOrKey: 'EX-13' }), { env, root, home }) === null && !fs.existsSync(marker), `a Jira write (${jiraTool}) clears the marker, silently`);
  }
  // Atlassian MCP v2's generic write counts as the tool it names: a Jira write clears the marker, and
  // another product's write, or a Jira operation that is not one of those writes, leaves it.
  for (const [server, name, clears] of [['Atlassian_MCP', 'transitionJiraIssue', true], ['atlassian', 'addCommentToJiraIssue', true], ['8b0cf684-cf74-4d9e-9a66-b8369ea3711a', 'editJiraIssue', true], ['claude_ai_Atlassian_MCP', 'createConfluencePage', false], ['Atlassian_MCP', 'addWorklogToJiraIssue', false]]) {
    write(marker, { at: 1, milestones: ['a PR merge'] });
    check(decide(post(`mcp__${server}__executeWrite`, { cloudId: 'x', name, inputs: { issueIdOrKey: 'EX-13' } }), { env, root, home }) === null && fs.existsSync(marker) === !clears, `executeWrite ${name} on mcp__${server}__ ${clears ? 'clears' : 'leaves'} the marker, silently`);
  }
  fs.rmSync(marker, { force: true });
  // jira.js's plain-text writes, the toolkit's path for every Jira write, clear it too once they printed
  // the issue's line; a write that failed (no line), a delete and help leave it.
  const said = (stdout) => ({ tool_response: { stdout, stderr: '', interrupted: false } });
  const LINE = 'EX-13  In Progress  https://example.atlassian.net/browse/EX-13';
  for (const [tool, command, stdout] of [
    ['Bash', 'node .claude/scripts/jira.js comment EX-13 "> This was generated by AI. Merged."', `${LINE}?focusedCommentId=100\n`],
    ['PowerShell', 'node .claude/scripts/jira.js move EX-13 "In Progress"', LINE],
    ['Bash', 'node .claude/scripts/jira.js edit EX-13 --summary "Reports: download as PDF"', LINE],
    ['Bash', 'node .claude/scripts/jira.js create --type Task --summary x --assignee me --parent EX-1', 'EX-60  To Do  https://example.atlassian.net/browse/EX-60\n'],
  ]) {
    write(marker, { at: 1, milestones: ['a PR merge'] });
    check(decide(post(tool, { command }, said(stdout)), { env, root, home }) === null && !fs.existsSync(marker), `a jira.js write (${command.split(' ')[2]}) clears the marker, silently`);
  }
  // The last: a heredoc's body runs nothing, even when it shows a write and the line cat prints back.
  const SHOWN_WRITE = `node .claude/scripts/jira.js comment EX-13 "Merged."\n${LINE}`;
  for (const [command, stdout] of [['node .claude/scripts/jira.js move EX-13 Done', ''], ['node .claude/scripts/jira.js delete EX-13', 'EX-13: deleted'], ['node .claude/scripts/jira.js --help', 'Usage: ...'], ['echo node .claude/scripts/jira.js comment EX-13 x', 'node .claude/scripts/jira.js comment EX-13 x'], [`cat <<'EOF'\n${SHOWN_WRITE}\nEOF`, `${SHOWN_WRITE}\n`]]) {
    write(marker, { at: 1, milestones: ['a PR merge'] });
    check(decide(post('Bash', { command }, said(stdout)), { env, root, home }) === null && fs.existsSync(marker), `no jira.js write (${JSON.stringify(command)}, printed ${JSON.stringify(stdout)}) leaves the marker`);
  }
  // A jira.js write later in a chain, after an environment assignment or with its script path quoted
  // (a path with spaces) counts the same.
  for (const command of ['cd /repo && node .claude/scripts/jira.js comment EX-13 "Merged."', 'node "C:/Users/a b/repo/.claude/scripts/jira.js" move EX-13 "In Progress"', "cd 'C:/a b'; FOO=1 node.exe 'C:/a b/.claude/scripts/jira.js' edit EX-13 --summary x"]) {
    write(marker, { at: 1, milestones: ['a PR merge'] });
    check(decide(post('Bash', { command }, said(LINE)), { env, root, home }) === null && !fs.existsSync(marker), `a jira.js write (${JSON.stringify(command)}) clears the marker`);
  }
  // A write before a merge into main in the same command: the merge still gets its reminder and its marker.
  write(marker, { at: 1, milestones: ['a PR merge'] });
  out = decide(post('Bash', { command: 'node .claude/scripts/jira.js comment EX-13 "Merged." && gh pr merge 42 --merge' }, said(LINE)), intoMain);
  check(/^Jira milestone: a PR merge into main\./.test(ctx(out)) && JSON.parse(fs.readFileSync(marker, 'utf8')).milestones.join() === 'a PR merge into main', `a jira.js write then a merge into main: the merge's reminder and its own marker (${ctx(out)})`);
  out = decide(post('Bash', { command: 'node .claude/scripts/jira.js move EX-13 Done && gh pr merge 42 --merge' }, said('EX-13  Done  https://example.atlassian.net/browse/EX-13')), intoMain);
  check(/^If EX-13 is a subtask, check its parent now/.test(ctx(out)) && ctx(out).includes(' Jira milestone: a PR merge into main.'), `a jira.js move to Done then a merge: both reminders (${ctx(out)})`);
  fs.rmSync(marker);
  // Several writes in one command: each is read off its own line, in command order.
  const DONE = (k) => `${k}  Done  https://example.atlassian.net/browse/${k}`;
  out = decide(post('Bash', { command: 'node .claude/scripts/jira.js comment EX-13 "Merged." && node .claude/scripts/jira.js move EX-13 Done' }, said(`${LINE}?focusedCommentId=100\n${DONE('EX-13')}\n`)), { env, root, home });
  check(/^If EX-13 is a subtask, check its parent now/.test(ctx(out)), `a comment then a move to Done of one issue: the move's own line says Done (${ctx(out)})`);
  out = decide(post('Bash', { command: 'node .claude/scripts/jira.js move EX-13 Done && node .claude/scripts/jira.js move EX-39 Done' }, said(`${DONE('EX-13')}\n${DONE('EX-39')}\n`)), { env, root, home });
  check(ctx(out).includes('If EX-13 is a subtask') && ctx(out).includes('If EX-39 is a subtask'), `two moves to Done in one command: a parent reminder for each (${ctx(out)})`);
  write(marker, { at: 1, milestones: ['a PR merge'] });
  check(decide(post('mcp__atlassian__getJiraIssue', { issueIdOrKey: 'EX-13' }), { env, root, home }) === null && fs.existsSync(marker), 'a Jira read leaves the marker');
  check(decide(post('mcp__atlassian__searchJiraIssuesUsingJql', { jql: 'project = EX' }), { env, root, home }) === null && fs.existsSync(marker), 'a Jira search leaves the marker');
  fs.rmSync(marker);

  // ---- A transition to Done: look at the parent ----------------------------------------------------
  const done = (response, tool = 'mcp__claude_ai_Atlassian_MCP__transitionJiraIssue', opts = { env, root, home }) =>
    decide(post(tool, { issueIdOrKey: 'EX-13', transitionId: '31' }, { tool_response: response }), opts);
  for (const [label, response] of [
    ["the Atlassian MCP's text blocks", [{ type: 'text', text: '{"success":true,"statusName":"Done"}' }]],
    ['JSON text', '{"success":true,"statusName":"Done"}'],
    ['an issue whose status category is done', { fields: { status: { name: 'Closed', statusCategory: { key: 'done' } } } }],
  ]) {
    write(marker, { at: 1, milestones: ['a PR merge'] });
    out = done(response);
    check(out && out.hookSpecificOutput.hookEventName === 'PostToolUse' && /^If EX-13 is a subtask, check its parent now: every subtask Done -> move the parent to Done with a closing line/.test(ctx(out)), `a transition to Done (${label}): the parent reminder names the key (${JSON.stringify(out)})`);
    check(!fs.existsSync(marker), `a transition to Done (${label}) still clears the marker`);
  }
  check(/^If EX-13 is a subtask/.test(ctx(decide(post('mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'EX-13', transitionId: '31' }, { tool_response: '{"success":true,"statusName":"Done"}', session_id: 'n-1' }), { env, root, home }))), 'a transition to Done reminds with no task tracked too');
  for (const [label, response] of [
    ['In Progress', [{ type: 'text', text: '{"success":true,"statusName":"In Progress"}' }]],
    ['a failed transition', { success: false, statusName: 'Done' }],
    ['no response', undefined],
    ['a response that is not JSON', 'Done'],
  ]) check(done(response) === null, `a transition with ${label}: silent`);
  check(done('{"success":true,"statusName":"Done"}', 'mcp__atlassian__editJiraIssue') === null, 'another Jira write whose response reads Done: silent');
  const viaGeneric = (name) => decide(post('mcp__Atlassian_MCP__executeWrite', { cloudId: 'x', name, inputs: { issueIdOrKey: 'EX-14', transition: { id: '31' } } }, { tool_response: [{ type: 'text', text: '{"success":true,"statusName":"Done"}' }] }), { env, root, home });
  check(/^If EX-14 is a subtask, check its parent now/.test(ctx(viaGeneric('transitionJiraIssue'))), "a transition to Done through executeWrite: the parent reminder names the issue from its inputs");
  check(viaGeneric('editJiraIssue') === null, 'another Jira write through executeWrite whose response reads Done: silent');
  // A jira.js move whose line says Done (or a done status of another name): the same parent reminder.
  for (const [label, stdout] of [['Done', 'EX-13  Done  https://example.atlassian.net/browse/EX-13\n'], ['a done status of another name', 'EX-13  Hecho (done)  https://example.atlassian.net/browse/EX-13']]) {
    write(marker, { at: 1, milestones: ['a PR merge'] });
    out = decide(post('Bash', { command: 'node .claude/scripts/jira.js move EX-13 Done' }, said(stdout)), { env, root, home });
    check(/^If EX-13 is a subtask, check its parent now/.test(ctx(out)) && !fs.existsSync(marker), `a jira.js move to ${label}: the parent reminder names the key (${JSON.stringify(out)})`);
  }
  check(decide(post('Bash', { command: 'node .claude/scripts/jira.js move EX-13 Done' }, said(`${LINE}\n`)), { env, root, home }) === null, 'a jira.js move that printed another status: silent');
  check(decide(post('Bash', { command: 'node .claude/scripts/jira.js comment EX-13 Done' }, said('EX-13  Done  https://example.atlassian.net/browse/EX-13')), { env, root, home }) === null, 'a jira.js comment on an issue that is Done: silent');

  // ---- A search of the developer's open-sprint issues records the Jira sweep ---------------------
  {
    const at = new Date(2026, 9, 28, 9, 5).getTime();
    const sweep = () => (fs.existsSync(sweepPath(root, 's-1')) ? JSON.parse(fs.readFileSync(sweepPath(root, 's-1'), 'utf8')) : null);
    write(marker, { at: 1, milestones: ['a PR merge'] });
    for (const tool of ['mcp__atlassian__searchJiraIssuesUsingJql', 'mcp__claude_ai_Atlassian_MCP__searchJiraIssuesUsingJql']) {
      fs.rmSync(sweepPath(root, 's-1'), { force: true });
      out = decide(post(tool, { cloudId: 'x', jql: 'assignee = currentUser() AND sprint in openSprints() ORDER BY updated DESC' }), { env, root, home, now: at });
      check(out === null && sweep() && sweep().at === at, `a sweep search (${tool}) records its time, silently (${JSON.stringify(sweep())})`);
    }
    check(fs.existsSync(marker), '...and leaves the milestone mark (a search moves no stage)');
    fs.rmSync(marker);
    decide(post('mcp__atlassian__searchJiraIssuesUsingJql', { jql: 'assignee = currentUser() AND sprint in openSprints()' }), { env, root, home, now: at + 1000 });
    check(sweep().at === at + 1000, 'a later sweep search moves the time on');
    for (const jql of ['project = EX AND sprint in openSprints()', 'assignee = currentUser() AND updated >= startOfDay()', 'assignee = currentUser() AND statusCategory = "In Progress" AND issuetype not in subTaskIssueTypes()']) {
      decide(post('mcp__atlassian__searchJiraIssuesUsingJql', { jql }), { env, root, home, now: at + 5000 });
      check(sweep().at === at + 1000, `another search records nothing (${jql})`);
    }
    decide(post('mcp__atlassian__getJiraIssue', { issueIdOrKey: 'EX-12', jql: 'assignee = currentUser() AND sprint in openSprints()' }), { env, root, home, now: at + 5000 });
    check(sweep().at === at + 1000, 'a read that is no search records nothing');
    decide(post('mcp__atlassian__searchJiraIssuesUsingJql', { jql: 'assignee = currentUser() AND sprint in openSprints()' }), { env: { ...env, CURSOR_VERSION: '2.0' }, root, home, now: at + 5000 });
    check(sweep().at === at + 1000, "Cursor's run of the hook records nothing");
    fs.rmSync(sweepPath(root, 's-1'));

    // jira.js search, the sweep's plain-text read (no connector card): the same JQL, once its count
    // line says it went through.
    const FOUND = 'EX-12  In Progress  2026-10-28 08:40 +0100  Reports download as PDF\n1 issue\n';
    const SPRINT = '"project = EX AND assignee = currentUser() AND sprint in openSprints() ORDER BY updated DESC"';
    // The last: a heredoc that only shows a search (its body is text), then the search itself.
    const SHOWN = `cat <<'EOF' > notes.md\nnode .claude/scripts/jira.js search ${SPRINT}\nEOF\n`;
    for (const [tool, command] of [['Bash', `node .claude/scripts/jira.js search ${SPRINT}`], ['PowerShell', `node .claude/scripts/jira.js search ${SPRINT} --max 100`], ['Bash', `cd /repo && FOO=1 node "C:/a b/.claude/scripts/jira.js" search ${SPRINT}`], ['Bash', `${SHOWN}node .claude/scripts/jira.js search ${SPRINT}`]]) {
      fs.rmSync(sweepPath(root, 's-1'), { force: true });
      out = decide(post(tool, { command }, said(FOUND)), { env, root, home, now: at });
      check(out === null && sweep() && sweep().at === at, `a jira.js sweep search records its time, silently (${tool}: ${command})`);
    }
    for (const [command, stdout, label] of [
      [`node .claude/scripts/jira.js search ${SPRINT}`, 'The search failed (HTTP 400: Error in the JQL Query).', 'a search that failed (no count line)'],
      ['node .claude/scripts/jira.js search "project = EX AND assignee = currentUser() AND updated >= startOfDay()"', FOUND, 'a search of something else'],
      [`echo node .claude/scripts/jira.js search ${SPRINT}`, FOUND, 'a command that only names a search'],
      [`node .claude/scripts/jira.js comment EX-12 ${SPRINT}`, FOUND, 'a write whose text reads like the JQL'],
      // The sweep search failed (its error went to stderr) and the fallback's count line is all stdout holds.
      [`node .claude/scripts/jira.js search ${SPRINT} || node .claude/scripts/jira.js search "project = EX"`, FOUND, 'a sweep search with a fallback search after it'],
      // A heredoc's body runs nothing, even when it shows a search and a count line that cat prints.
      [`cat <<'EOF'\nnode .claude/scripts/jira.js search ${SPRINT}\n0 issues\nEOF`, `node .claude/scripts/jira.js search ${SPRINT}\n0 issues\n`, 'a heredoc that shows a search and its count'],
    ]) {
      decide(post('Bash', { command }, said(stdout)), { env, root, home, now: at + 5000 });
      check(sweep().at === at, `${label} records nothing`);
    }
    fs.rmSync(sweepPath(root, 's-1'));

    // End to end: a session's prompt (this hook records it, on UserPromptSubmit), then a sweep search,
    // lets that turn end; the next prompt with no search since holds its turn's end once. The session's
    // one task is tracked and waiting, so only the sweep can hold (a session that tracks nothing is
    // never held).
    const jRoot = path.join(tmp, 'sweep-repo');
    write(path.join(jRoot, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'J', branches: { production: 'main' }, jira: { projectKey: 'EX' } });
    setTasks(jRoot, 's-1', { id: '1', content: 'Waiting: CI on the export', status: 'in_progress', jira: 'EX-1' });
    const jEnv = { CLAUDE_PROJECT_DIR: jRoot };
    const promptAt = (now) => hook.decide({ session_id: 's-1', transcript_path: path.join(tmp, 's-1.jsonl'), hook_event_name: 'UserPromptSubmit', prompt: 'go on' }, withAll({ env: jEnv, root: jRoot, now }));
    const stopAt = (now) => stopDecide({ session_id: 's-1', transcript_path: path.join(tmp, 's-1.jsonl'), hook_event_name: 'Stop', stop_hook_active: false }, withAll({ env: jEnv, home, root: jRoot, now }));
    promptAt(at);
    decide(post('mcp__atlassian__searchJiraIssuesUsingJql', { jql: 'assignee = currentUser() AND sprint in openSprints()' }), { env: jEnv, root: jRoot, home, now: at + 1000 });
    check(stopAt(at + 2000) === null, 'a sweep search after the prompt lets that turn end');
    promptAt(at + 3000);
    const held = stopAt(at + 4000);
    check(held && /^No Jira sweep since the latest prompt/.test(held.reason) && stopAt(at + 5000) === null, `the next prompt with no sweep search since holds its turn's end once (${JSON.stringify(held)})`);
    // Another session's search is that session's own sweep: it must not clear this session's hold.
    const sweepJql = { jql: 'assignee = currentUser() AND sprint in openSprints()' };
    promptAt(at + 6000);
    decide(post('mcp__atlassian__searchJiraIssuesUsingJql', sweepJql, { session_id: 's-2' }), { env: jEnv, root: jRoot, home, now: at + 7000 });
    const heldAgain = stopAt(at + 8000);
    check(heldAgain && /^No Jira sweep since the latest prompt/.test(heldAgain.reason) && JSON.parse(fs.readFileSync(sweepPath(jRoot, 's-2'), 'utf8')).at === at + 7000, `a sweep search by another session is recorded as that session's, and leaves this session's hold (${JSON.stringify(heldAgain)})`);
    promptAt(at + 9000);
    decide(post('mcp__atlassian__searchJiraIssuesUsingJql', sweepJql), { env: jEnv, root: jRoot, home, now: at + 10000 });
    check(stopAt(at + 11000) === null, "...and the session's own search still lets its turn end");
    promptAt(at + 12000);
    decide(post('Bash', { command: `node .claude/scripts/jira.js search ${SPRINT}` }, said(FOUND)), { env: jEnv, root: jRoot, home, now: at + 13000 });
    check(stopAt(at + 14000) === null, 'a jira.js sweep search after the prompt lets that turn end too');
    // The prompt record: silent, its own time, and none in a repo without Jira or with the feature off.
    check(promptAt(at + 15000) === null && JSON.parse(fs.readFileSync(sweepPath(jRoot, 's-1'), 'utf8')).prompt === at + 15000, 'a prompt records its time in the session\'s sweep record, silently');
    const noJira = path.join(tmp, 'no-jira-repo');
    write(path.join(noJira, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'N', branches: { production: 'main' } });
    hook.decide({ session_id: 's-1', transcript_path: path.join(tmp, 's-1.jsonl'), hook_event_name: 'UserPromptSubmit', prompt: 'go on' }, withAll({ env: { CLAUDE_PROJECT_DIR: noJira }, root: noJira, now: at }));
    hook.decide({ session_id: 's-1', transcript_path: path.join(tmp, 's-1.jsonl'), hook_event_name: 'UserPromptSubmit', prompt: 'go on' }, { env: { CLAUDE_PROJECT_DIR: jRoot, ...ticked(null) }, root: jRoot, now: at + 16000 });
    check(!fs.existsSync(sweepPath(noJira, 's-1')) && JSON.parse(fs.readFileSync(sweepPath(jRoot, 's-1'), 'utf8')).prompt === at + 15000, 'a prompt in a repo without Jira, or with `jira` unticked, records nothing');
  }
  // ---- Silence elsewhere ---------------------------------------------------------------------------
  check(decide(merge, { ...intoMain, env: { ...env, CURSOR_VERSION: '2.0' } }) === null && decide(merge, { ...intoMain, env: { ...env, GROK_HOOK_EVENT: 'PostToolUse' } }) === null, "Cursor's and Grok's runs of the hook stay silent");
  check(decide({ ...merge, hook_event_name: 'PreToolUse' }, intoMain) === null, 'another event is left alone');
  check(decide(post('Bash', { command: 'gh pr merge 1' }, { session_id: '../x' }), intoMain) === null && !fs.existsSync(path.join(root, '.agent-tooling', 'x.json')), 'a session id that is a path has no task list and writes no marker: silent');

  // ---- Features: every part only with `jira` ticked (agent.features) -------------------------------
  {
    const xRoot = path.join(tmp, 'feat-repo');
    write(path.join(xRoot, '.agent-tooling', 'repo.json'), { schemaVersion: 1, name: 'X', branches: { production: 'main' } });
    const at = new Date(2026, 10, 19, 11, 5).getTime();
    const state = path.join(xRoot, '.agent-tooling', 'state');
    const xpost = (tool_name, tool_input, extra = {}) => ({ ...post(tool_name, tool_input, extra), session_id: 'x-1', cwd: xRoot });
    // What the hook writes: the marker and the sweep record.
    const kept = () => [milestonePath(xRoot, 'x-1'), sweepPath(xRoot, 'x-1')].filter((f) => fs.existsSync(f)).map((f) => path.basename(f)).join();
    // Everything due at once: a tracked task's issue to Done, a sweep search, and a merge into main
    // with that task tracked.
    const calls = (value) => {
      fs.rmSync(state, { recursive: true, force: true });
      setTasks(xRoot, 'x-1', { id: '1', content: 'Reports download as PDF', status: 'in_progress', jira: 'EX-39' });
      asked.length = 0;
      const opts = { env: { CLAUDE_PROJECT_DIR: xRoot, ...ticked(value) }, root: xRoot, home, now: at, gh: ghBase('main') };
      return {
        done: ctx(hook.decide(xpost('mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'EX-39', transitionId: '31' }, { tool_response: '{"success":true,"statusName":"Done"}' }), opts)),
        sweep: hook.decide(xpost('mcp__atlassian__searchJiraIssuesUsingJql', { jql: 'assignee = currentUser() AND sprint in openSprints()' }), opts),
        merge: ctx(hook.decide(xpost('Bash', { command: 'gh pr merge 42 --merge' }), opts)),
        kept: kept(),
        lookups: asked.length,
      };
    };
    const PARENT = 'If EX-39 is a subtask, check its parent now: every subtask Done -> move the parent to Done with a closing line (what, who, when).';
    for (const value of [null, 'none', 'tasks, ship']) {
      const r = calls(value);
      check(!r.done && r.sweep === null && !r.merge && !r.kept && r.lookups === 0, `features ${JSON.stringify(value)}: no parent reminder, sweep record, merge reminder or marker, and no lookup (${JSON.stringify(r)})`);
    }
    for (const value of ['all', 'jira']) {
      const r = calls(value);
      check(r.done === PARENT && r.merge.startsWith('Jira milestone: a PR merge into main.') && r.merge.includes('(of Reports download as PDF (EX-39))') && r.kept === 'jira-milestone-x-1.json,jira-sweep-x-1.json' && r.lookups === 1, `features ${JSON.stringify(value)}: the parent and Done reminders, the sweep record and the marker (${JSON.stringify(r)})`);
    }
  }

  // ---- The entrypoint, from a copy installed in the repo ----------------------------------------
  const hooks = path.join(root, '.claude', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  for (const f of ['jira-milestones.js', 'check-open-tasks.js', 'context-autopilot.js']) fs.copyFileSync(path.join(__dirname, f), path.join(hooks, f));
  fs.cpSync(path.join(__dirname, 'lib'), path.join(hooks, 'lib'), { recursive: true });
  const run = (input) => spawnSync(process.execPath, [path.join(hooks, 'jira-milestones.js')], { input, encoding: 'utf8', env: { ...process.env, CURSOR_VERSION: '', CURSOR_PROJECT_DIR: '', GROK_HOOK_EVENT: '', CLAUDE_PROJECT_DIR: root, ...ALL }, timeout: 30000 });
  // The installed copy has no git-policy guard beside it to read the merge with, so its lookup fails
  // soft: the merge asks nothing.
  fs.rmSync(path.join(root, '.agent-tooling', 'state'), { recursive: true, force: true });
  let res = run(JSON.stringify(merge));
  check(res.status === 0 && res.stdout === '' && !fs.existsSync(marker), `entrypoint: a merge whose base cannot be looked up prints nothing and leaves no marker (${res.stdout}${res.stderr})`);
  res = run(JSON.stringify(post('mcp__atlassian__transitionJiraIssue', { issueIdOrKey: 'EX-13' }, { tool_response: '{"success":true,"statusName":"Done"}' })));
  check(res.status === 0 && /^If EX-13 is a subtask/.test(ctx(JSON.parse(res.stdout || '{}'))), `entrypoint: the parent reminder is printed as PostToolUse context (${res.stdout}${res.stderr})`);
  for (const [label, input] of [['not JSON', '{ nope'], ['empty', ''], ['an array', '[]']]) {
    res = run(input);
    check(res.status === 0 && res.stdout === '', `entrypoint: ${label} input prints nothing and exits 0`);
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`jira-milestones: ${pass}/${total} cases passed`);
