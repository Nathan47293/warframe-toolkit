---
name: orchestrate
description: Run several tasks at once, in one repo or across repos, each in its own git worktree, with one approval for the whole run and this session as the only coordinator. Sizes the run first and does it Solo when parallel work would not save time. Use when the developer names two or more tasks, asks for parallel work, or asks to use worktrees or workflows for coding.
---

# Orchestrated runs

The developer talks only to this session, the main agent: the **coordinator**. One session drives
every repo: a local Claude Code session opened in any of the repos plans, builds, ships and cleans up
tasks in all of them (one build workflow per repo, all launched from this one session; a cloud
session holds one repo). It owns the plan: it
sizes the run, plans it, gets **one approval**, sets up the worktrees, launches the work, lands every
repo by the sha a verifier passed, ships, and cleans up. Leads build; nobody but the coordinator
pushes, opens or merges anything. The rules in AGENTS.md and `.claude/workflow.md` apply to every task.

In Claude Code the work runs on the `orchestrate-run` workflow (`.claude/workflows/orchestrate-run.js`).
Cursor and Grok Build have no workflow engine: they follow section 10.

## 1. Intake

Each task comes from the developer's own description: **what** it is, **why**, and **done when**. A
Jira ticket is supporting context at most, never the brief. Ask, in this conversation and before the
run starts, for everything it needs; a run never stops to ask later. A complex task is grilled first,
without being asked (AGENTS.md, Planning): one short question at a time, each with a recommended
answer, and only what is genuinely open.

- **The tasks,** one sentence each, and **the repo** of each.
- **Dependencies:** which task builds on which, across repos too.
- **The style** comes from the developer's `git config agent.branchStyle`, and you never ask about
  it: unset or `working`, each task on `wt/<run>/<task>`, merged into the run's combined branch
  **W** (`wt/<run>/pr`, which `add` creates from the base on the spot), one combined PR; `per-task`,
  each task on its own `feature/`, `fix/` or `chore/` branch with its own PR.
- **One combined PR per repo,** unless the combined change would pass about 150 files, several tasks
  each deserve their own review pass, or waiting for one task would hold the others up longer than it
  saves. You decide; never ask.
- **Research the run needs** is sized by what it is for (AGENTS.md, Research), never by the
  developer's wording: a fact in a known file yourself, one `scout` per focused codebase question,
  parallel helpers for several independent questions, and for open-ended research across many sources
  where a wrong source is costly, one ready `/deep-research <question>` line for the developer to paste
  (the decision it informs, scope and exclusions, sources to prefer or avoid, the answer's shape),
  while you research only what it cannot see: our code, data and repos.
- **What needs the developer as it goes** (design calls, or a QA the developer asked for; by default
  they do not QA, and a QA they ask for is a step-by-step file you write, as AGENTS.md, Planning,
  says): that task stays out of the run and is done Solo, before or after it.
- **Jira:** for a task not tracked yet, ask the `jira` skill's one question, "Track it in Jira?",
  where it is installed. A yes covers all Jira work on that task; without one, do nothing in Jira.

## 2. Size, and the Solo exit

Give every task two labels:

- **Class**, by how long one agent alone would take: **XS** under 10 min, **S** 10 to 30, **M** 30 to
  90, **L** over 90.
- **Risk flags**, any of: `schema` (a migration or data change), `calculation` (a calculation
  whose figures matter, such as pricing or billing), `security`, `multi-layer` (several layers of the stack), `destructive` (deletes or
  mutates production infrastructure or data).

The class drives effort; the flags drive verification depth (reviewers and fix rounds). The workflow's
`SHAPE` table holds both.

**Do it Solo, with no orchestrated run,** when any of these holds:

- one task, or a chain of tasks in one repo that each build on the last;
- tasks that edit the same files (the plan run's overlap check finds these for M and L);
- tasks that need the developer as they go;
- the **parallel gain is below the fixed overhead**: G = (the Solo estimate) minus (the longest
  lane's estimate), against O = about **30 min** for an S run, **50** for M, **70** for L (setup,
  installs, cold starts, the integration and verify tail, landing). O is unmeasured until runs calibrate
  it: `worktree.js list` shows earlier runs' phase timings.

**Solo still gets a worktree per task,** even for the repo's only task: `worktree.js new-run <slug>`
and `add <run> <task>` (section 6), then you build it there yourself (move into the worktree with a
`cd` of its own, so its commits are yours, not a coordinator's write into a lead's lane), and ship it
by the Ship routine of `.claude/workflow.md`, its combined branch included. No workflow, no leads.

Otherwise run it. **The estimate:** per phase, the total, a **ceiling of 1.5 times** the estimate, and
the Solo estimate beside it.

## 3. Preflight

- **Every repo in the run is a working directory of this session** (`/add-dir <path>` in the terminal, "+ > Add folder" in the desktop app, if not). Claude
  Code blocks a `cd` outside them, and only this session's repo runs hooks: its guards judge every repo
  of the run, so that repo carries this toolkit version.
- Claude Code 2.1.296 or later, with workflows on; `node .agent-tooling/sync.js doctor` checks both
  (and, for the other tools, Grok trust in every repo and Cursor's attribution settings). Every main
  checkout is clean, on its base and level with origin; a run's W is made from that base.
- **A toolkit run** (lanes that change the toolkit's hooks or `orchestrate-run.js`): the session
  repo's vendored copies guard and run it, not the lanes' new code. The run plan names which copy
  enforces, and how the session's copy is brought level first: a temporary copy of the reviewed files
  into the session repo's `.claude/`, restored afterwards with
  `git checkout -- .claude/hooks .claude/workflows/orchestrate-run.js`, or a
  small PR merged and re-synced first. A temporary copy of `orchestrate-run.js` no longer matches the
  lock's hash, so the Workflow guard asks at launch instead of checking the approval: confirm it.
- **Windows:** git needs `core.longpaths` on (doctor checks it), or a worktree with deep
  `node_modules` paths cannot be removed. With `core.autocrlf=true` a worktree's shell scripts check
  out with CRLF line ends, which break a Linux suite run under WSL there: such a repo should set
  `*.sh text eol=lf` in `.gitattributes`. Say so in the run plan when a task's checks run under WSL.
  In your own commands: absolute paths (the shell's working directory resets), full shas, small node
  scripts rather than jq and sed one-liners, the Edit tool for text with backslashes or regexes, and
  short heredocs.

## 4. Plan

The coordinator owns the plan; planners only feed it.

- **XS and S runs, and a single task:** plan inline, with read-only `scout`s if they help. Per task:
  the files, the checks (section 4 of that repo's `.claude/workflow.md`), and build notes a lead
  starts from.
- **M and L runs:** one plan run covers every task in every repo:
  `Workflow({ scriptPath: '<session repo>/.claude/workflows/orchestrate-run.js', args: { mode: 'plan', run, style, tasks, hotFiles } })`.
  It returns a plan per task, the file overlaps (ignoring `hotFiles`, the workflow argument that names
  the files every task may add to) and, only on an overlap, a cross-repo dependency or a Large risky
  task, a critic's verdict. Fold its `serialize` and `merge` advice into the run plan; an overlap
  that remains sends those tasks Solo. Before it, each repo's main checkout is clean and on its
  base. Always pass `hotFiles` (the toolkit's: `docs/REFERENCE.md` and
  `test/mutation.test.js`).
- **The caps:** a build or fix run takes at most four tasks, a plan run at most eight. More tasks go
  in waves.
- **Checks:** section 4 of each repo's workflow still runs in place. A planner's environment risk (a
  missing install, a CRLF checkout, a path too long) becomes a worktree fix before the launch, never
  a change to a check command. A check that several lanes share is the same string, byte for byte, in
  each (no environment prefix on one copy only).
- **A note or brief that adds files** to a task lists them, and you re-run the overlap check against
  the other tasks by hand.
- **Planners surface decisions; they never settle them.** Each real choice comes back as a
  `DECISION:` line in its plan's `risks`, with the options and a recommended one (in Cursor and Grok,
  ask for the same in each PLAN brief). Read every plan yourself, settle what the code and the rules
  settle, and bring the developer only their decisions, in the grilling style (AGENTS.md,
  Planning): one at a time, each short, with short options and your recommended answer, and only
  when genuinely open; one the developer would almost surely pick is a stated default in the plan.
  A decision that comes up after the build starts goes in one batched question across every open
  task, each with your recommended default.
- **Launch every workflow by `scriptPath`:** a plan run by the absolute path of this session's repo's
  `.claude/workflows/orchestrate-run.js`, and every build or fix launch by the `workflow` path
  `new-run` printed (section 6): the run's own copy, whose name and description say which run and
  which tasks it is, and which the git-policy guard takes only while everything else in it is the
  synced script. `Workflow({ name })` resolves from the current working directory, so after a `cd`
  into another repo it finds that repo's copy, or none.

## 5. The one approval

In plan mode, write **the run plan** into the plan file:

- first, plainly: **approving this plan starts the build at once** (the build workflows; in Cursor and
  Grok, the leads), with nothing more asked before they run;
- per repo: the style, W (the combined branch) or the base, and each task's id, class, risk,
  branch, start ref, OpenSpec change id (or exemption) and checks;
- the waves: cross-repo ones, and same-repo ones past the four-task cap (a same-repo wave starts
  only after the earlier wave has landed);
- the estimate per phase, the ceiling, and the Solo estimate;
- the risky steps, and what lands where;
- the Jira proposal, if any: each tracked task created at the approval (a task, or a subtask of its
  product's parent), and moved to Done when its work is merged into the production branch, each
  through the `jira` skill.

`ExitPlanMode`. Its approval is the run's authority and its start: set up and launch right away,
asking nothing more, and ship each repo once it is landed (section 9), with no Ship question. Take the approval's hash first: `node .claude/scripts/worktree.js approval <plan file>`. Every
build and fix launch carries it as `args.approval`; the git-policy guard refuses a build from plan
mode, or one whose hash is not the session's last approved plan, or one launched after a later plan
run.

**Never enter plan mode while a build run is live:** every running agent inherits it and is frozen to
read-only (a verifier cannot even run its checks), so the run stalls. Amend the plan between runs:
write the amendment, get it approved, and take the new hash, which then covers every later launch,
fix relaunches included.

## 6. Setup (the coordinator, in each repo's main checkout)

```
node .claude/scripts/worktree.js new-run <slug> [--style working|per-task] --ceiling <minutes> --about "<the run's tasks, in plain words>"
node .claude/scripts/worktree.js mark <run> setup
node .claude/scripts/worktree.js add <run> <task> [--repo <path>] [--from <ref>] [--branch <name>]
node .claude/scripts/worktree.js add <run> int-1 [--repo <path>]   # working style, 2+ tasks: the integration worktree
node .claude/scripts/worktree.js mark <run> setup --end
```

- Worktrees go to `<repo>/agent-worktrees/<run>-<task>` on `wt/<run>/<task>` (or the per-task
  branch), locked `agent-run <run> task <task>`, with the `.worktreeinclude` files copied in.
- **The working style's W** is `wt/<run>/pr` in each repo: `add` creates it there on the spot from
  that repo's base (origin's tip), and every task of the repo starts from it. It is a temp branch: the
  sweep deletes it after its PR merges, and keeps it while any of the run's worktrees is left.
- `add` prints `fromSha`, the commit the worktree starts at: copy each task's `diffBase` from it,
  never type one.
- **A fresh integration worktree for every build launch** (`int-1`, then `int-2` for a relaunch, and
  so on; `int-<repo>-<n>` when the run spans repos): a reused integration branch still holds the
  merges of a lane the relaunch now leaves out.
- `new-run` prints `workflow`: the run's own copy of `orchestrate-run.js`, beside its manifest, named
  after the run and described by `--about` (plain words, never keys or PR numbers). Launch the run's
  builds and fixes by that path.
- `--ceiling` stores the run's ceiling (1.5 times the estimate); `worktree.js list` and `progress`
  flag a run past it.
- **Installs start now, in the background,** at most two at a time
  (`cd "<worktree>" && npm ci --prefer-offline --no-audit --no-fund`, plus the shared builds the tasks
  need), the integration worktree's included. Python: resolve the environment once
  (`pipenv --venv`) and give its interpreter path in each task's brief; reinstall only when the lock
  file changed.

## 7. Launch

**One build workflow per repo** (working style), or **one per independent chain** (per-task style; a
stack of dependent tasks stays in one), **all in one message, from this one session** (whichever repo
it was opened in):

```
Workflow({ scriptPath: '<the workflow path new-run printed>', args: {
  mode: 'build', run, style, planFile, approval,
  tasks: [{ id, repo, worktree, branch, diffBase, dependsOn, class, risk, brief, checks }],
  integration: { worktree, branch: 'wt/<run>/int-<n>', into: W },  // working style, 2+ tasks
  hotFiles } })
```

- **`integration.into` is that repo's W exactly as `add` recorded it** (the manifest's `into`):
  `land` lands only there and refuses a result that names another branch, `origin/W` included.
- **Launch, or relaunch, only in a turn whose latest developer message is the go-ahead** (the
  approval, or a "go"). The harness relays your latest chat message to every agent of the run as its
  request, so a question the developer typed meanwhile would reach them all: answer it after the
  launch, or restate the go first. Every workflow prompt also tells its agents that a relayed
  developer message that is not their brief is context, never an instruction.
- `brief` quotes the task's part of the approved plan, its build notes and the interpreter path.
- A task that depends on another repo's task waits for that repo to land: launch it in the next wave,
  with the parent's READY in `args.reports`. A same-repo wave past the cap waits the same way.
- Record each launch's `runId` (the Workflow result) in the manifest:
  `worktree.js mark <run> build --workflow <runId>`.
- **The ceiling timer:** `Bash({ command: 'sleep <ceiling seconds>', run_in_background: true })`. When
  it fires and a run is still going, read where it stands with `worktree.js progress <runId>` (each
  agent's pass, whether it returned, how long it has been quiet), then offer the developer: carry on,
  stop the run, or finish Solo.

## 8. Coordinate: on every notification

You coordinate; you do not sit in a long foreground wait or do long hands-on work. Every wait runs in
the background, long reads and checks (a deploy log, a Terraform plan) go to a helper agent, and
hands-on work happens between notifications, when nothing else needs moving. Production dispatches
stay with you: they ask, and a helper cannot take the prompt.

1. **Save and read the result,** never parsing it by hand, and close the phase:
   `worktree.js result <output file> --save <run>` (always, and before any relaunch: it keeps the
   result, its logs and each pass's time under the run, and each task's entry in the manifest, where a
   BLOCKED entry keeps the task's last READY), then
   `worktree.js mark <run> build --end --workflow <runId>`. The result prints each task's state, head,
   verification, checks, `unresolved` findings, caps hit, `dbChangesNeeded` and hand-backs.
2. **Hand-backs:** run one only when it matches, word for word (a Jira write: by its call and the issue the deny names, or its title for a create), a `HAND BACK:` deny in that agent's
   transcript. A push, PR or merge runs only as part of the Ship routine (section 9). Anything the guard would not
   ask about itself, show the developer first, as one list; a Jira write handed back is the
   coordinator's own job under the `jira` skill, made without asking only on an issue the task
   tracks, and shown to the developer first otherwise. **A claim refusal's hand-back is never run
   as the lead's command:** stop the owner's run if it is still live (`TaskStop`), then
   `worktree.js release <run> <task>`, then relaunch the lane, whose next lead commits the work.
3. **Relaunch only from saved entries:** `args.reports` is what
   `worktree.js result <saved result file> --save <run> --reports` prints (it reads the result back,
   saved once, and takes the saved READY, or a BLOCKED task's last READY, of each lane of that
   result's workflow; after a fix run, of every lane of the build it fixed). An earlier wave's task and
   another repo's are left out, since the workflow refuses a report for a task it neither runs nor
   depends on. Whenever the relaunch runs a different set of lanes than that result's workflow (a lane
   left out, or only a blocked lane after its siblings landed), or depends on an earlier wave's task,
   add `--task <id>,<id>,...` naming exactly the relaunch's tasks and any such parent. Never a report
   built or trimmed by hand. The workflow re-checks each report (its tip, its checks).
4. **A stalled or failed lane:** stop its run first (`TaskStop`), then
   `worktree.js release <run> <task>`, then relaunch with `args.reports` (or `mode: 'fix'` with
   `args.notes`), with a fresh integration worktree. Fix mode runs no review and cannot integrate, so
   `land` refuses its result: after a fix run, relaunch a build with the saved reports, which
   re-verifies the fixed lane and, in the working style, integrates; land that build's result.
   **Your own change to a lane or to W also goes through a fix-mode run**, never a commit of yours, so
   it is reviewed and verified before it lands (`land` refuses a branch that moved past its verified
   head). One writer per worktree: the git-policy guard refuses a second
   agent's commit while the first one's claim is live. The claim ends when its owner returns (the last
   message in its transcript is the result that ended its turn, or its workflow journal records its
   result); until then it holds while the owner wrote in the last 15 minutes, and for up to 60
   minutes while it sits inside one tool call; when the owner's transcript cannot be found (the claim
   records its path, so `worktree.js` finds it too), it holds for 60 minutes from the owner's last
   ref write. So a later pass of the same lane, or a helper after a finished one, writes as soon as
   the earlier one has returned; release a stopped lead's claim at once (`worktree.js release
   --worktree <path>` for a worktree outside a run).
5. **Before landing a repo,** settle what the run left over:
   - every `unresolved` finding of every lane and of the integration, and every cap hit: fixed in a
     fix-mode run, or listed in the PR body as a known limit, and either way told to the developer;
   - every `dbChangesNeeded` item: narrate the project, the table and the change in a message of its
     own, apply the repo's migration file verbatim, then rename that file to the version Supabase
     recorded (`list_migrations`) before landing.
6. **Land each repo** by the verified sha only:
   `worktree.js land <run> --result <saved result file>`, from this session's main checkout for every
   repo: it acts in the repo the result's branches belong to, and lands only a build's result. The
   working style moves that repo's W to the verified integration head (or the one task's head): it
   refuses an unverified head, a branch with a commit added after the verification, and a W that
   moved (here or on origin), for which you relaunch a build, whose integrator merges W first. It
   also refuses an integration that merged a task the developer has since held (a
   `worktree.js mark <run> hold --task <id>` with no `--end` after it): relaunch the build without
   that task, on a fresh integration worktree, and land that result; a held per-task branch waits,
   worktree and all. When an earlier wave already landed the held task on W, every later head holds
   its work and `land` refuses it: W must be rebuilt without it, with the developer.
   Then it pushes W (creating it on origin the first time), records the landed tree,
   releases only the claims of the result's own tasks and removes only their merged worktrees (another
   repo's workflow, another chain's or a later wave's may still be running, so `land` never sweeps).
   In the working style nothing is merged into the base until W's PR merges, so the run's worktrees
   stay until the post-merge sweep.
   The per-task style pushes each verified task branch at its sha and prints its
   `gh pr create --base <its stack base>` line. Blocked lanes land later, on their own. Once no
   other run's workflow is still running, run `worktree.js sweep`, unasked.
7. **Launch the next wave,** if one waits on this repo.
8. **Post one status line** for the whole run, naming any unresolved findings and caps hit, and check
   the ceiling.

While runs are live, the autopilot's handoff note names the manifest, every live run id, the pending
hand-backs, the approved plan and the next step.

## 9. Ship and clean up

- **Ship** each repo once it is landed, unasked (nobody says "make a PR"; a task the developer said to
  "hold" stays off any PR: record it with `worktree.js mark <run> hold --task <id>`, `--end` when
  released, and leave it out of the next launch): one PR from W per repo, by the Ship routine of `.claude/workflow.md`,
  with no more PRs waiting for a first review than CodeRabbit's hourly budget has left. The pre-PR
  sync skips re-running the checks when `HEAD^{tree}` equals the tree `land` recorded
  (`landed[].tree` in `worktree.js list <run>`).
- **Ready only by the gate:** never call a PR ready, or hand it to the developer to merge, until
  `node .claude/scripts/coderabbit-prompt.js <pr> --ready` (`--repo <owner/name>` for another repo's
  PR, `--wait` to wait for it) prints READY: every check green on the head, CodeRabbit's loop done,
  no open thread, mergeable. Then merge it yourself under the merge rule, into production too (a
  merge that deploys production asks once). A PR the gate reports AWAITING APPROVAL (only a required
  review missing), or one the guard refused, is reported as awaiting approval or refused, with its
  link only, never a merge command; once the developer says the approval is in, rerun the gate and
  merge it without asking again (the guard's prompt, where the merge deploys production, is the one
  ask; in Claude Code's Bypass mode, where that prompt may not stop it, the chat ask of AGENTS.md
  (Confirmations) is that one ask). Anything short of READY is reported as what is missing, never as
  ready.
- **Ignored files:** each task's entry in the result lists the non-rebuildable gitignored files its
  lead created. Copy each to the same path in the main checkout; when that path exists with different
  content, write `<path>.<run>-<task>` instead and report it (`remove` accepts that copy too).
- **Clean up unasked,** after every landing and every merge: `land` releases only the claims of the
  result's own tasks and removes their merged worktrees, and after W's merge the sweep deletes W, the
  task branches and the worktrees, here and on origin. A removal that reports `leftover` left
  those paths behind (one it could not delete or read): inspect them. Every
  other lane (another repo's, another wave's, or a run that never landed): once its workflow has
  ended and its lead has stopped, release its claim (`worktree.js release <run> <task>` for each such
  task and integration worktree; `remove` refuses while a lead's claim is live, and for an hour after
  the last ref write when it cannot find the lead's transcript, unless the claim is released),
  then `worktree.js sweep` (it closes your own superseded PRs, deletes merged or superseded temp
  branches, removes the run's merged worktrees, with every check `remove` makes, and any subagent's
  merged worktree under `agent-worktrees/` or `.claude/worktrees/` the same way, and clears what a
  finished run left behind: a worktree whose folder is already gone, and run folders git no longer
  lists, deleting links as links (never through a junction) and refusing, with a report, any real
  file left in one). Never delete a worktree any other way. Removals run git with
  `core.longpaths` on, so deep `node_modules` paths on Windows no longer stop them.
- **Report** in one message: what landed where, what is open, what needs the developer, and the
  timings against the estimate (`worktree.js list <run>`: each phase's minutes, and each pass's
  minutes from the saved results): they tune the next estimate.

## 10. Cursor and Grok Build

The same intake (a complex task grilled first, and the Jira question), sizing, Solo exit, decisions
(planning ones one at a time with a recommended answer, build ones in one batch), approval,
`worktree.js` setup and phase marks, Ship (once each repo is landed, unasked) and cleanup, and the same caps: at most four lead tasks per
build wave. No Workflow guard stands between the
approval and the launch here, so launch nothing before the developer approves the run plan in the
chat. Each subagent's final message is the JSON object of its fields: PLAN, READY or INTEGRATE in
`lead.md`, CRITIC or REVIEW in `reviewer.md`; keep each one in a scratchpad file. What differs is the
engine, which the coordinator runs by hand, so there is no workflow result for `worktree.js result`
or `land`: land by the sha the verifier passed, after checking that `git rev-parse` of the branch
still equals it, by fast-forwarding W (the run's combined branch) to that literal sha and pushing
it. No Jira milestone hook runs here either: after each merge into the production branch, move
each tracked task whose work it brought there to Done yourself, in the same turn, and close a
parent whose last subtask that was (the `jira` skill, section 4); a landing, a deploy or a merge
into the integration branch moves nothing in Jira.

**Cursor:**

1. **A trusted multi-root workspace:** this session's repo first, then every other repo of the run,
   each loading its own AGENTS.md, rules, agents and hooks. Never Cursor's own worktrees: Cursor
   prunes `~/.cursor/worktrees` on its own.
2. **Doctor first:** Commit Attribution and PR Attribution must be off (`sync.js doctor` reads the IDE
   and the CLI settings), or every commit a lead makes carries a Cursor co-author, which breaks the
   attribution rule, and the merge guard refuses it.
3. **Plan (M and L):** one message of foreground `lead` Tasks, read-only, on their PLAN pass, one per
   task at its repo's main checkout; the batch returning is the barrier. Compare the plans'
   `filesTouched` yourself (ignoring the hot files), and send one read-only `reviewer` Task as critic
   when section 4 would call for one.
4. **Build, per wave:** one message of at most four foreground `lead` Tasks on their BUILD pass, each
   with its absolute worktree path, the cd rule, its lock reason and its brief. Background Tasks only
   once a keep-alive is proven: Cursor does not wake a chat whose turn has ended.
5. **Per READY lane:** one message of `reviewer` Tasks, one per lens the `SHAPE` table gives the task,
   then the repo's `verifier` in a message of its own, so suites never overlap. A fix round starts a
   `lead` on its FIX pass.
6. **Integrate (working style):** a `lead` on its INTEGRATE pass in the integration worktree; a
   CONFLICT goes back to the owning lead on its CONFLICT pass, at most twice; then one `verifier`.
7. **Asks** are handed back to you (a subagent gets no code); the developer clears up to four codes
   with one reply, `confirm A B C D`.
8. **Effort:** the Task's model `[effort=...]` where Cursor accepts it, else the session's.

**Grok Build:**

1. **Doctor first:** every repo of the run trusted (`grok --trust inspect` in each), and on Windows
   every path under 187 characters, or Grok loads no hooks there.
2. **Plan (M and L):** per task,
   `spawn_subagent({ subagent_type: 'lead', cwd: <main checkout>, prompt: <its read-only PLAN brief>, run_in_background: true })`,
   then one `get_command_or_subagent_output({ task_ids: [...], timeout_ms: <the phase ceiling, at most 3600000> })`
   as the barrier. On a timeout, read the children's output and offer the developer: carry on, stop,
   or finish Solo. The overlap check and the critic are yours.
3. **Approval** in the chat.
4. **Setup** only with `worktree.js`, never Grok's own isolation worktrees: they neither merge back
   nor carry the run's lock.
5. **Build, per wave:** at most four `lead` children with `cwd` at their absolute worktree path, then
   one timed wait. Children cannot spawn, so you spawn the reviewers, then the verifiers one at a time; a fix
   round continues the lead with `resume_from`. Integration is a `lead` child, then one verifier.
6. **The Grok exception:** until Grok's live QA, leads run no git write and no `gh` command (say so in
   each brief); you commit each lead's work in its worktree and run every other git and PR action.
   Each such commit asks (the git-policy guard's run-worktree rule): confirm it once per commit. The
   merges a pass starts from are yours too, before you spawn its lead (`lead.md`): a BUILD's parent
   heads and a CONFLICT's integration branch in its worktree, and the verified task shas in the
   integration worktree, settling a conflict there as the INTEGRATE pass says.
7. A child's ask reaches the developer as a prompt: answer "Yes" once, never "always approve".
8. **Effort** is `lead.md`'s (`xhigh`); `spawn_subagent` takes no effort argument.
