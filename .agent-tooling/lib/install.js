'use strict';
// `sync.js install --repo <path> [--adopt]`: the one command that puts Marshal into a repo, and
// the same command keeps it up to date. It runs every step no person needs to decide (docs/REFERENCE.md,
// "Adopt a repo", and docs/ADD-A-REPO.md, through the same functions as init, update and check), and it is
// safe to run again: once the repo is set up, a second run changes nothing. It stops with plain-words
// steps only where a person must decide, such as a CLAUDE.md whose content has to move into AGENTS.md.
//
//   0. in a repo with an integration branch, a folder on the production branch stops it: the pull
//      request goes into the integration branch, so the work starts there;
//   1. a toolkit copy older than the one the repo was last synced from, or one that does not have
//      that version at all, stops it (a sync would undo newer guards);
//   2. .agent-tooling/repo.json: kept when the repo has one; otherwise written from what the repo
//      says about itself (init's detect), with a merge into production counted as a deploy, so each
//      agent merge there asks once (the safe answer for someone installing alone);
//   3. the scout's and verifier's pinned lines (check.js fixAgentPins; nothing else in those files);
//   4. old copies: a repo's own skill moves from .cursor/skills/ to .claude/skills/, and an old copy
//      of a skill the toolkit ships is deleted when git holds every byte of it;
//   5. the sync (update). A file the toolkit would replace, a toolkit file changed by hand that it
//      would put back, one changed by hand that it would delete, or a file with text changed by hand
//      inside a managed block (the lock records each block as written), goes only when git holds
//      every byte of it (line endings aside), so the old copy stays in git; otherwise it stops,
//      unless --adopt says to go ahead. Either way the report names them;
//   6. .gitignore: the exact lines that keep the toolkit's files (and repo.json, AGENTS.md) tracked,
//      before the local-only block (asked after the sync, when every folder exists: see init.js
//      reincludeLines). A rule hiding a whole top folder (".claude/", ".*") stays: "!/.claude/" and
//      "/.claude/*" after it hide everything inside as before, and the toolkit's items are re-included;
//   7. check, with every finding left named as one step.
// An error on the way (a link where a file should be, a file it may not write) is a step too.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { readText, writeText, json, toLF, sha256 } = require('./fsutil.js');
const config = require('./config.js');
const render = require('./render.js');
const blocks = require('./blocks.js');
const initLib = require('./init.js');
const { check, fixAgentPins } = require('./check.js');
const adapters = require('../adapters/index.js');

const { run, CONFIG, CI_SNIPPET } = initLib;
const CLAUDE_MD = /(^|\/)(\.claude\/)?CLAUDE(\.local)?\.md$/i;
const LOCAL_MD = /(^|\/)CLAUDE\.local\.md$/i;
const skillOf = (rel) => (/^\.claude\/skills\/([^/]+)\//.exec(rel) || [])[1];
const GITIGNORE_HEADER = "# Keep Marshal's files tracked (written by sync.js install).";
// AGENTS.md's last managed block ends here (render.js: policy at the top, repo-facts right after it).
const AGENTS_END = blocks.markers('markdown', 'repo-facts')[1];
// Where a person's own text goes in a file holding managed blocks.
const outside = (f) => (f === 'AGENTS.md' ? `blocks, to the end of the file, below the line "${AGENTS_END}"` : 'block, above or below it');
const s = (n, one, many = `${one}s`) => (n === 1 ? one : many);
const list = (xs, n = 5) => `${xs.slice(0, n).join(', ')}${xs.length > n ? ', ...' : ''}`;
// A path as a command-line argument, quoted only when it needs it (the same in CMD, PowerShell and sh).
const arg = (p) => (/^[\w./@+-]+$/.test(p) ? p : `"${p}"`);

function gitText(repoRoot, args, encoding = 'utf8') {
  try {
    return execFileSync('git', args, { cwd: repoRoot, encoding, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  } catch {
    return null;
  }
}
const gitList = (repoRoot, args) => (gitText(repoRoot, ['ls-files', '-z', ...args]) || '').split('\0').filter(Boolean);

// Git holds `rel` (a file, or a folder and everything in it) when the last commit has every byte of
// it, line endings aside: deleting or replacing it then loses nothing git cannot give back. The disk
// is compared with the commit itself (one byte per character, so a binary file compares exactly), so
// a file git ignores, or one marked assume-unchanged or skip-worktree, never counts as held. Anything
// but a regular file or folder (a link) never counts either.
function gitHolds(repoRoot, rel) {
  const abs = path.join(repoRoot, rel);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return true; // nothing there, nothing to lose
  }
  if (st.isFile()) {
    const head = gitText(repoRoot, ['cat-file', 'blob', `HEAD:${rel}`], 'latin1');
    return head !== null && toLF(head) === toLF(fs.readFileSync(abs, 'latin1'));
  }
  if (!st.isDirectory()) return false;
  return fs.readdirSync(abs).every((name) => gitHolds(repoRoot, `${rel}/${name}`));
}

// `git rev-parse --show-toplevel`, or why git refused the folder.
function gitTop(repoRoot) {
  const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: repoRoot, encoding: 'utf8', windowsHide: true });
  if (r.error) return { error: r.error.code === 'ENOENT' ? 'nogit' : r.error.message };
  if (r.status !== 0) return { error: 'refused', stderr: String(r.stderr || '').trim() };
  return { top: r.stdout.trim() };
}

const sameDir = (a, b) => {
  try {
    const norm = (p) => (process.platform === 'win32' ? fs.realpathSync.native(p).toLowerCase() : fs.realpathSync(p));
    return norm(a) === norm(b);
  } catch {
    return false;
  }
};

// The workflow files' text, to see whether CI already runs the toolkit's steps.
function ciSteps(repoRoot) {
  const dir = path.join(repoRoot, '.github', 'workflows');
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f)) : [];
  const text = files.map((f) => readText(path.join(dir, f)) || '').join('\n');
  return { any: files.length > 0, check: text.includes('.agent-tooling/sync.js check'), suites: text.includes('.claude/hooks/run-tests.js') };
}

// The settings in a repo.json not committed yet, in plain words, each with how to change it.
function settingsToCheck(cfg) {
  const b = cfg.branches;
  const out = [
    `Production branch: ${b.production} (the branch production runs from).`,
    b.integration ? `Integration branch: ${b.integration} (pull requests go there first, then ${b.integration} goes into ${b.production}).` : `Integration branch: none (pull requests go straight into ${b.production}).`,
    b.productionDeploysOnMerge
      ? `A merge into ${b.production} counts as a production deploy, so an agent asks once before each such merge. If a merge into ${b.production} deploys nothing by itself, set "productionDeploysOnMerge" to false.`
      : `A merge into ${b.production} deploys nothing by itself ("productionDeploysOnMerge": false), so an agent merges there without asking. If a merge does deploy production, set it to true.`,
    cfg.ci.requiredChecks.length ? `Checks GitHub requires on a pull request: ${cfg.ci.requiredChecks.join(', ')}.` : 'Checks GitHub requires on a pull request: none found (or gh could not read them). If GitHub requires some, list their names in "ci.requiredChecks", exactly as GitHub shows them.',
  ];
  const verify = cfg.checks ? Object.values(cfg.checks.packages || {}).flatMap((p) => p.verify) : [];
  out.push(verify.length ? `What an agent runs before each push: ${verify.join(', ')}.` : 'What an agent runs before each push: nothing found (no test, lint or type-check script). Add them under "checks" when the repo has some (docs/ADD-A-REPO.md).');
  return out;
}

// `lines` into .gitignore, under one header, before the toolkit's local-only block (whose ignores must
// win over a re-include), keeping the file's line endings. -> how many were added.
function addGitignoreLines(repoRoot, lines) {
  const file = path.join(repoRoot, '.gitignore');
  const cur = readText(file) || '';
  const lf = toLF(cur);
  const have = new Set(lf.split('\n').map((l) => l.trim()));
  const add = lines.filter((l) => !have.has(l));
  if (!add.length) return 0;
  let next;
  const header = lf.indexOf(`${GITIGNORE_HEADER}\n`);
  const block = lf.indexOf(blocks.markers('hash', 'local-only')[0]);
  if (header !== -1) {
    // At the end of the install's own section (its lines run to a blank line or a block), so lines
    // that depend on an earlier one ("/.claude/*" before "!/.claude/hooks/") keep their order.
    let at = header + GITIGNORE_HEADER.length + 1;
    while (at < lf.length && lf[at] !== '\n' && !lf.startsWith('# >>> agent-tooling', at)) at = lf.indexOf('\n', at) === -1 ? lf.length : lf.indexOf('\n', at) + 1;
    next = `${lf.slice(0, at)}${at === lf.length && !lf.endsWith('\n') ? '\n' : ''}${add.join('\n')}\n${lf.slice(at)}`;
  } else if (block !== -1) next = `${lf.slice(0, block)}${GITIGNORE_HEADER}\n${add.join('\n')}\n\n${lf.slice(block)}`;
  else next = `${lf.replace(/\s*$/, lf.trim() ? '\n\n' : '')}${GITIGNORE_HEADER}\n${add.join('\n')}\n`;
  render.assertWritable(repoRoot, ['.gitignore']);
  fs.writeFileSync(file, cur.includes('\r\n') ? next.replace(/\n/g, '\r\n') : next);
  return add.length;
}

// The rule that makes git ignore `rel`: { file, line, pattern, shared }, or null. shared is a
// .gitignore inside the repo (everyone's); otherwise the rule is this person's own (.git/info/exclude,
// or their global excludes file). -z (which git allows only with --stdin), because without it git
// C-quotes a source path holding a backslash or a non-ASCII byte ("C:\\Users\\...\\ignore", a Windows
// excludes file), and the quoted path would read as a .gitignore inside the repo.
function ruleOf(repoRoot, rel) {
  let out;
  try {
    out = execFileSync('git', ['check-ignore', '--no-index', '-v', '-z', '--stdin'], { cwd: repoRoot, input: `${rel}\0`, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 20000, windowsHide: true });
  } catch {
    return null; // exit 1: no rule ignores it
  }
  const [file, line, pattern] = out.split('\0');
  if (!line) return null;
  const shared = !path.isAbsolute(file) && !/^[A-Za-z]:/.test(file) && !file.replace(/\\/g, '/').startsWith('.git/');
  return { file, line, pattern, shared };
}
// The same, in plain words ("line 1 of .gitignore (".claude/")").
function ruleFor(repoRoot, rel) {
  const r = ruleOf(repoRoot, rel);
  return r ? `line ${r.line} of ${r.file} ("${r.pattern}")` : 'a rule in a .gitignore file';
}

// What git status lists under `paths`, one file each: [{ code, path }] (code: "??" new, " M", "D ", ...).
function pending(repoRoot, paths) {
  const parts = (gitText(repoRoot, ['status', '--porcelain', '-z', '--untracked-files=all', '--', ...paths]) || '').split('\0');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    if (e[0] === 'R' || e[0] === 'C') i++; // the next entry is the old name
    out.push({ code: e.slice(0, 2), path: e.slice(3) });
  }
  return out;
}

// A clone of Marshal itself, not a repo that uses it.
const isToolkit = (dir) => ['assets', path.join('templates', 'agents'), 'sync.js'].every((f) => fs.existsSync(path.join(dir, f)));

// -> { ok, text }. ok is true when the repo is installed and checks clean.
function install(ctx, repoRoot, { adopt = false, gh = (args, cwd) => run('gh', args, cwd) } = {}) {
  if (!ctx.upstream) throw new Error('install runs from a Marshal checkout: node <path-to>/marshal/sync.js install --repo .');
  const sync = path.join(ctx.toolRoot, 'sync.js');
  const done = [];
  let settings = [];
  const todo = []; // [what, how]: a person decides; the install is not finished until they do
  const review = []; // worth a look, finished either way
  const covered = []; // paths a todo already names, so check's finding for them is not repeated
  let commitPaths = null; // where the "commit" step looks for changes, once the plan is known
  let toolTops = new Set(); // the top folders and files the toolkit writes, which git add takes whole
  let known = new Set(); // the files the install writes or moves in, so any other new file there is named
  let base = null; // the branch a pull request goes into
  let bases = []; // the repo's production and integration branches: never commit straight to them
  // The branch to commit on: none to make when the repo already is on one of its own.
  const switchLine = () => {
    const cur = run('git', ['symbolic-ref', '--short', 'HEAD'], repoRoot);
    if (cur !== null && !bases.includes(cur)) return [];
    const name = gitList(repoRoot, ['--', render.LOCK]).length ? `marshal-update-${new Date().toISOString().slice(0, 10)}` : 'marshal-install';
    // Free here and on GitHub as far as this clone knows (an abandoned attempt's branch would refuse the push).
    const taken = (b) => [`refs/heads/${b}`, `refs/remotes/origin/${b}`].some((r) => run('git', ['rev-parse', '--verify', '-q', r], repoRoot) !== null);
    let n = 1;
    while (taken(n === 1 ? name : `${name}-${n}`)) n++;
    return [`git switch -c ${n === 1 ? name : `${name}-${n}`}`];
  };
  // Pull requests go into the integration branch: an install started on production would branch from
  // the wrong place (and read production's lock, not the one it merges into). -> a step, or null.
  const wrongBranch = (branches) => {
    const b = branches || {};
    const cur = run('git', ['symbolic-ref', '--short', 'HEAD'], repoRoot);
    if (!b.integration || !b.production || cur !== b.production) return null;
    return [`Pull requests in this repo go into ${b.integration}, but this folder is on ${b.production}.`, `Start from ${b.integration}, so the pull request holds only the install's changes:\n  git switch ${b.integration}\n  git pull\nThen run the install again.`];
  };
  // Run in the wrong folder, the step itself names the command to run, not this one again.
  let again = `node "${sync}" install --repo "${repoRoot}"`;
  const report = (synced, findings = []) => {
    const ok = synced && !todo.length && !findings.length;
    const out = [`Marshal install: ${path.basename(repoRoot)} (${repoRoot})`, ''];
    if (done.length) out.push('Done:', ...done.map((d) => `  - ${d}`), '');
    if (settings.length) out.push(`Check these settings (${CONFIG}, not committed yet; change any there, then run the install again):`, ...settings.map((x) => `  - ${x}`), '');
    const how = 'Fix what it names (docs/INSTALL-AND-USE.md); if unsure, open an issue on the Marshal repository.';
    const steps = [...todo, ...findings.map((f) => [`The toolkit's check: ${f}`, how])];
    if (steps.length) {
      out.push(`To do (a person decides ${s(steps.length, 'this', 'these')}${again ? '; then run the install again' : ''}):`);
      steps.forEach(([what, h], i) => out.push(`  ${i + 1}. ${what}`, ...(h ? h.split('\n').map((l) => `     ${l}`) : [])));
      out.push('');
    }
    if (review.length) out.push('Worth a look:', ...review.map((r) => `  - ${r}`), '');
    if (synced) {
      const next = [];
      // From git itself, not from what this run did: a run that only confirms an earlier one's work
      // still leaves that work to commit. Not while a step is open: the commit comes after it.
      const left = ok && commitPaths ? pending(repoRoot, commitPaths) : [];
      const born = run('git', ['rev-parse', '--verify', '-q', 'HEAD'], repoRoot) !== null;
      if (left.length && !born) next.push('This repo has no commit yet, so there is no branch for a pull request to go into. Do what docs/INSTALL-AND-USE.md, "A brand-new repo", says, then run the install again: it then prints the commands to commit what it changed.');
      else if (left.length) {
        const first = !gitList(repoRoot, ['--', render.LOCK]).length;
        const origin = run('git', ['remote', 'get-url', 'origin'], repoRoot) !== null;
        // A skill an earlier run moved in from .cursor/skills (its old copy deleted, not committed yet).
        const moved = new Set(gitList(repoRoot, ['--cached', '--', '.cursor/skills']).map((f) => f.split('/')[2]).filter((n) => n && !fs.existsSync(path.join(repoRoot, '.cursor', 'skills', n))));
        // What the install itself wrote, moved or deleted (an old skill copy, a CLAUDE.md a step named).
        const ours = (e) => known.has(e.path) || moved.has(skillOf(e.path)) || (e.code.includes('D') && (e.path.startsWith('.cursor/skills/') || CLAUDE_MD.test(e.path)));
        const others = left.filter((e) => !ours(e)).map((e) => e.path);
        // The toolkit's folders whole; anything else (a nested CLAUDE.md's deletion) by its exact path.
        const adds = [...new Set(left.map((e) => (toolTops.has(e.path.split('/')[0]) ? e.path.split('/')[0] : e.path)))];
        next.push(
          [
            'Commit what the install changed on a new branch, and open one pull request with only that (docs/INSTALL-AND-USE.md, "Install in a repo", explains each command):',
            ...switchLine().map((l) => `   ${l}`),
            `   git add -- ${adds.map(arg).join(' ')}`,
            `   git commit -m "chore: ${first ? 'install' : 'update'} Marshal"`,
            ...(origin ? ['   git push -u origin HEAD', `   gh pr create --fill${base ? ` --base ${base}` : ''}`] : ['This repo has no GitHub remote (origin) to push to yet: docs/INSTALL-AND-USE.md, "A brand-new repo".']),
            ...(others.length ? [`That git add also takes ${others.length} ${s(others.length, 'file')} the install did not write or change: ${list(others, 8)}. Keep what is not part of this install out of the pull request: a file of your own (notes, keys) goes in .gitignore before git add; for any other, run "git restore --staged -- <file>" after it.`] : []),
          ].join('\n'),
        );
      }
      const ci = ciSteps(repoRoot);
      if (!ci.check || !ci.suites) {
        const lines = CI_SNIPPET.filter((l, i) => (i < 2 ? !ci.check : !ci.suites));
        next.push(`${ci.any ? 'Add these steps to the CI job that runs on every pull request (a file in .github/workflows/), before the dependency install' : 'This repo has no GitHub Actions workflow yet, so nothing checks the toolkit on a pull request. When it gets one, add these steps to the job that runs on every pull request, before the dependency install'}:\n${lines.map((l) => `    ${l}`).join('\n')}`);
      }
      next.push('Every developer, once on their own machine: node .agent-tooling/sync.js doctor --fix (it fixes what it can and names the rest).');
      out.push('Next:', ...next.flatMap((n, i) => n.split('\n').map((l, j) => (j ? `     ${l}` : `  ${i + 1}. ${l}`))), '');
    }
    out.push(ok ? 'Result: installed, and the repo checks clean.' : `Result: not finished. Do the ${steps.length === 1 ? 'step' : `${steps.length} steps`} under "To do"${again ? `, then run the install again:\n  ${again}` : '.'}`);
    return { ok, text: out.join('\n') };
  };

  // 0. A folder that exists, a git repository's top folder, and not the toolkit (nor a copy of it).
  let isDir = false;
  try {
    isDir = fs.statSync(repoRoot).isDirectory();
  } catch {
    // missing
  }
  if (!isDir) {
    again = null;
    todo.push([`${repoRoot} does not exist, or is not a folder.`, 'Check the path after --repo ("." is the folder the terminal is in), then run the install again.']);
    return report(false);
  }
  const g = gitTop(repoRoot);
  if (g.error) {
    again = null;
    if (g.error === 'nogit') todo.push(['git is not installed (or not on the PATH).', 'Install git (git-scm.com), open a new terminal, then run the install again.']);
    else if (fs.existsSync(path.join(repoRoot, '.git'))) todo.push([`git refuses to use ${repoRoot}. Its message:`, `${(g.stderr || g.error).split(/\r?\n/).map((l) => `  ${l}`).join('\n')}\nDo what it says (for "dubious ownership", run the "git config --global --add safe.directory" line it prints), then run the install again.`]);
    else todo.push([`${repoRoot} is not a git repository.`, 'Run the install in the repo\'s own folder (the one holding .git). For a brand-new repo, run "git init" there first.']);
    return report(false);
  }
  if (sameDir(g.top, ctx.toolRoot)) {
    again = null;
    todo.push([`${repoRoot} is the toolkit's own folder.`, `Open a terminal in the repo you want to add the toolkit to, and run the install there:\nnode "${sync}" install --repo .`]);
    return report(false);
  }
  if (isToolkit(g.top)) {
    again = null;
    todo.push([`${g.top} is a copy of the toolkit itself (it has assets, templates/agents and sync.js), not a repo that uses it.`, `Open a terminal in the repo you want to add the toolkit to, and run the install there:\nnode "${sync}" install --repo .`]);
    return report(false);
  }
  if (!sameDir(g.top, repoRoot)) {
    again = null;
    todo.push([`${repoRoot} is a folder inside the repository ${g.top}; the toolkit goes in the repository's top folder.`, `Run: node "${sync}" install --repo "${path.resolve(g.top)}"`]);
    return report(false);
  }

  // On the branch pull requests go into (repo.json's, when it has one; a new one's is asked in step 2).
  let raw = null;
  try {
    raw = JSON.parse(readText(path.join(repoRoot, CONFIG)) || 'null');
  } catch {
    // a broken repo.json is step 2's to name
  }
  const branchStep = raw && wrongBranch(raw.branches);
  if (branchStep) {
    todo.push(branchStep);
    return report(false);
  }

  // 1. A toolkit copy no older than the one the repo was last synced from.
  let lock;
  try {
    lock = render.readLock(repoRoot);
  } catch (e) {
    todo.push([e.message, `Restore it from git: git checkout -- ${render.LOCK}`]);
    return report(false);
  }
  const recorded = lock && lock.upstream && /^[0-9a-f]{40}$/.test(String(lock.upstream.commit)) ? lock.upstream.commit : null;
  const head = run('git', ['rev-parse', 'HEAD'], ctx.toolRoot);
  if (recorded && head && recorded !== head) {
    const name = lock.upstream.describe || recorded.slice(0, 12);
    const kit = (args) => run('git', args, ctx.toolRoot) !== null;
    const have = kit(['cat-file', '-e', `${recorded}^{commit}`]);
    const pull = `Update your copy first: in ${ctx.toolRoot}, run "git pull" (on its main branch). Then run the install again.`;
    const back = `(To sync from your copy anyway, as when going back to an older toolkit on purpose: node "${sync}" update --repo "${repoRoot}")`;
    if (!have) {
      todo.push([
        `This repo was last synced from a toolkit version (${name}) your toolkit copy does not have; syncing from yours could undo newer guards.`,
        `${pull} If it still says this after the pull, that version came from a toolkit branch that was never merged: open an issue on the Marshal repository. ${back}`,
      ]);
      return report(false);
    }
    if (kit(['merge-base', '--is-ancestor', 'HEAD', recorded])) {
      todo.push([`Your toolkit copy is older than the version this repo was last synced from (${name}); syncing from it would undo newer guards.`, `${pull} ${back}`]);
      return report(false);
    }
    if (!kit(['merge-base', '--is-ancestor', recorded, 'HEAD'])) review.push(`This repo was last synced from toolkit version ${name}, which is on another branch of the toolkit's history than your copy. The install synced from your copy: look at the pull request's diff for anything it takes back.`);
  }
  if (recorded && !head) review.push(`The toolkit folder (${ctx.toolRoot}) is not a git clone, so the install cannot tell whether it is older than the version this repo was synced from. Use a git clone of the toolkit.`);

  try {
    return steps();
  } catch (e) {
    todo.push([`The install stopped partway: ${e.message}`, 'Fix what it names, then run the install again (it picks up where it stopped). If the message makes no sense, open an issue on the Marshal repository.']);
    return report(false);
  }

  function steps() {
    // 2. repo.json.
    const cfgFile = path.join(repoRoot, CONFIG);
    if (fs.existsSync(cfgFile)) done.push(`kept ${CONFIG} (the repo's own settings)`);
    else {
      const cfg = initLib.detect(repoRoot, { gh });
      // The developer's call (2026-12-10): someone installing alone gets the safe answer. A wrong true
      // costs one question per production merge; a wrong false lets an agent deploy production unasked.
      cfg.branches.productionDeploysOnMerge = true;
      const step = wrongBranch(cfg.branches);
      if (step) {
        todo.push(step);
        return report(false);
      }
      const problems = config.validate(cfg, { knownTools: Object.keys(adapters) });
      if (problems.length) {
        todo.push([`The settings read from this repo are not valid: ${problems.join('; ')}.`, `Write ${CONFIG} by hand (docs/ADD-A-REPO.md shows the smallest one).`]);
        return report(false);
      }
      render.assertWritable(repoRoot, [CONFIG]);
      writeText(cfgFile, json(cfg));
      done.push(`wrote ${CONFIG} from what the repo says about itself`);
    }

    // 3. The scout's and verifier's pinned lines.
    for (const rel of fixAgentPins(repoRoot)) done.push(`set the pinned lines in ${rel} (model, effort; the scout's tools and readonly) to the toolkit's (nothing else in it changed)`);

    let p;
    try {
      p = render.plan(ctx, repoRoot, { withStarters: true });
    } catch (e) {
      todo.push([`${CONFIG} has a problem: ${e.message}`, 'Fix it (docs/ADD-A-REPO.md lists every field).']);
      return report(false);
    }
    // Until repo.json is committed, every run shows what it says (a run that stopped may come first).
    if (!gitList(repoRoot, ['--', CONFIG]).length) settings = settingsToCheck(p.cfg);
    base = p.cfg.branches.integration || null;
    bases = [p.cfg.branches.production, p.cfg.branches.integration].filter(Boolean);
    known = new Set([...p.owned, ...render.starterAgents(ctx.toolRoot).map((x) => x.path), ...p.blocks.map((b) => b.path), CONFIG, render.LOCK]);
    commitPaths = [...new Set([...p.owned, ...p.blocks.map((b) => b.path), CONFIG, '.claude', '.cursor'].map((r) => r.split('/')[0]))];
    toolTops = new Set(commitPaths);

    // 4. Old copies.
    const shippedDir = path.join(ctx.assetsDir, '.claude', 'skills');
    const shipped = new Set(fs.existsSync(shippedDir) ? fs.readdirSync(shippedDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : []);
    const installed = new Set(p.assets.map(skillOf).filter(Boolean));
    const cursorSkills = path.join(repoRoot, '.cursor', 'skills');
    for (const ent of fs.existsSync(cursorSkills) ? fs.readdirSync(cursorSkills, { withFileTypes: true }) : []) {
      if (!ent.isDirectory() || ent.name.startsWith('openspec-')) continue;
      const from = `.cursor/skills/${ent.name}`;
      const to = `.claude/skills/${ent.name}`;
      const unused = shipped.has(ent.name) && !installed.has(ent.name);
      // Inside the repo only (.cursor may be a link to a folder elsewhere): it throws, and that is a step.
      render.assertWritable(repoRoot, [from, to]);
      // Git ignores a skill when it ignores its folder, as check reads it; one ignored file inside
      // (.DS_Store) does not make the skill private.
      if (!shipped.has(ent.name) && initLib.checkIgnore(repoRoot, [from]).length) {
        review.push(`${from} is a skill git ignores, so it stays yours alone: the install left it where it is. Keep it for yourself in ~/.claude/skills/${ent.name}, or move it to ${to} and commit it to share it.`);
        continue;
      }
      if (!shipped.has(ent.name) && !fs.existsSync(path.join(repoRoot, to))) {
        const hiddenHere = initLib.checkIgnore(repoRoot, walkFiles(repoRoot, from));
        fs.mkdirSync(path.dirname(path.join(repoRoot, to)), { recursive: true });
        fs.renameSync(path.join(repoRoot, from), path.join(repoRoot, to));
        // A file in it git ignores may hold keys: where no rule hides it once the install is done, the
        // commit step would share it. Judged where it now sits, so a .gitignore that moved with it
        // counts, and as step 6 leaves the folders above it (ignoredOnceOpened); if one is exposed, it
        // moves back. So does the skill when a file git sees at its old place would be ignored at the
        // new one: the commit step would stage its deletion and leave its new copy out.
        const hiddenThere = ignoredOnceOpened(repoRoot, to);
        const exposed = hiddenHere.filter((f) => !hiddenThere.includes(`${to}${f.slice(from.length)}`));
        const lost = hiddenThere.filter((f) => !hiddenHere.includes(`${from}${f.slice(to.length)}`));
        if (exposed.length || lost.length) {
          fs.renameSync(path.join(repoRoot, to), path.join(repoRoot, from));
          if (exposed.length) todo.push([`Git ignores ${list(exposed, 3)} in the ${ent.name} skill, and would not once the install moves it to ${to}, so the commit step would share ${s(exposed.length, 'it', 'them')}.`, `Move ${s(exposed.length, 'that file', 'those files')} out of ${from}, then run the install again.`]);
          if (lost.length) todo.push([`Git would ignore ${list(lost, 3)} once the install moves the ${ent.name} skill there from ${from}, so the commit step would drop ${s(lost.length, 'it', 'them')} from the branch.`, `Change the ignore rule that hides ${s(lost.length, 'that file', 'those files')} there, then run the install again.`]);
          covered.push(from);
          continue;
        }
        for (const f of walkFiles(repoRoot, to)) known.add(f);
        done.push(`moved the repo's ${ent.name} skill from ${from} to ${to}, where every tool reads skills`);
      } else if (shipped.has(ent.name) && gitHolds(repoRoot, from)) {
        fs.rmSync(path.join(repoRoot, from), { recursive: true, force: true });
        done.push(`deleted ${from}, an old copy of the toolkit's ${ent.name} skill (git keeps it; ${unused ? 'this repo does not use that skill' : `the current one is ${to}`})`);
      } else {
        todo.push([
          shipped.has(ent.name) ? `${from} is an old copy of the toolkit's ${ent.name} skill${unused ? ', which this repo does not use' : ''}, holding something git does not have (a change, or a file git ignores).` : `${from} and ${to} both exist; in Cursor the first hides the second.`,
          shipped.has(ent.name) ? `Keep anything the repo still needs from it elsewhere, then delete ${from}.` : `Keep what matters in ${to}, then delete ${from}.`,
        ]);
        covered.push(from);
      }
    }
    // A committed CLAUDE.md of any kind, or a new CLAUDE.md about to be committed: Claude Code then stops
    // reading AGENTS.md. A personal CLAUDE.local.md git does not track is the doctor's business.
    const tracked = gitList(repoRoot, ['--cached']).filter((f) => CLAUDE_MD.test(f));
    const untracked = gitList(repoRoot, ['--others', '--exclude-standard']).filter((f) => CLAUDE_MD.test(f) && !f.split('/').includes('node_modules'));
    for (const rel of [...new Set([...tracked, ...untracked.filter((f) => !LOCAL_MD.test(f))])]) {
      covered.push(rel);
      // Deleted but not committed yet: done, the deletion goes into the same pull request.
      if (!fs.existsSync(path.join(repoRoot, rel))) commitPaths.push(rel);
      else todo.push([`${rel} stops Claude Code from reading AGENTS.md, the one instruction file every tool reads.`, `Move what ${rel} says to the end of AGENTS.md, below the line "${AGENTS_END}" (text inside a Marshal block is replaced on the next run), then delete ${rel}.`]);
    }
    for (const rel of untracked.filter((f) => LOCAL_MD.test(f))) review.push(`${rel} is personal and git does not ignore it, so a commit would share it: add "${rel}" to .gitignore. While it exists, run the doctor: it says what Claude Code needs to keep reading AGENTS.md.`);

    // 5. The sync. A dry run first names the files it would replace, put back or delete.
    let dry;
    try {
      dry = render.update(ctx, repoRoot, { dryRun: true, adopt: true });
    } catch (e) {
      todo.push([`The sync cannot run: ${e.message}`, 'Fix what it names.']);
      return report(false);
    }
    // Changed by hand since the last sync: not what the lock recorded (line endings aside).
    const lockHash = (f) => (lock && lock.files && lock.files[f] ? lock.files[f].sha256 : lock && lock.generator ? lock.generator[f] : undefined);
    const byHand = (f) => {
      const cur = readText(path.join(repoRoot, f));
      return cur !== null && lockHash(f) !== undefined && sha256(cur) !== lockHash(f);
    };
    const replace = dry.adopted; // not the toolkit's yet; the real sync needs adopt for these
    const putBack = dry.changed.filter((f) => f !== render.LOCK && lockHash(f) !== undefined && !dry.removed.includes(f) && byHand(f));
    const dropped = dry.removed.filter(byHand); // without adopt, the sync keeps these
    // Text changed by hand inside a managed block: not what the lock recorded. A lock older than the
    // block records cannot tell that from a toolkit change, so any block the sync would rewrite counts.
    const blockState = (bl) => {
      let body = null;
      try {
        body = blocks.read(readText(path.join(repoRoot, bl.path)), bl.style, bl.id);
      } catch {
        // a broken marker pair stopped the dry run already
      }
      if (body === null || sha256(body) === sha256(bl.body.replace(/\n+$/, ''))) return null;
      if (!lock || !lock.blockHashes) return lock ? 'unknown' : null;
      const want = lock.blockHashes[`${bl.path}#${bl.id}`];
      return want !== undefined && sha256(body) !== want ? 'hand' : null;
    };
    const states = p.blocks.map((bl) => [bl.path, blockState(bl)]);
    const blockFiles = [...new Set(states.filter(([, st]) => st === 'hand').map(([f]) => f))];
    const blockOld = [...new Set(states.filter(([, st]) => st === 'unknown').map(([f]) => f))].filter((f) => !blockFiles.includes(f));
    const useAdopt = adopt || replace.length > 0;
    const atRisk = [...replace, ...putBack, ...dropped, ...blockFiles, ...blockOld];
    const held = new Map(atRisk.map((f) => [f, gitHolds(repoRoot, f)]));
    const lost = (xs) => xs.filter((f) => !held.get(f));
    const [r, b, d, k, o] = [lost(replace), lost(putBack), lost(dropped), lost(blockFiles), lost(blockOld)];
    // Without adopt, the sync keeps the dropped files: they matter only when adopt goes ahead.
    if ((r.length || b.length || k.length || o.length || (useAdopt && d.length)) && !adopt) {
      const files = [...r, ...b, ...o, ...(useAdopt ? d : [])];
      const ignored = new Set(initLib.checkIgnore(repoRoot, files));
      // Only a file git already tracks is worth committing: one it never had may hold keys (MCP
      // configs and settings files often do), and a commit would put them in GitHub's history.
      const add = files.filter((f) => !ignored.has(f) && gitList(repoRoot, ['--cached', '--', f]).length);
      const fresh = files.filter((f) => !ignored.has(f) && !add.includes(f));
      const hidden = files.filter((f) => ignored.has(f));
      const them = (xs) => s(xs.length, 'it', 'them');
      const sw = switchLine();
      // When the one way on is --adopt, the closing command carries it.
      if (!add.length && !k.length && !o.length && todo.length === 0 && again) again = `${again} --adopt`;
      todo.push([
        [
          r.length ? `The toolkit would replace ${r.length} ${s(r.length, 'file')} the repo already has, and git does not hold ${them(r)} as ${s(r.length, 'it is', 'they are')} now: ${list(r, 8)}.` : '',
          b.length ? `It would put back its own version of ${b.length} ${s(b.length, 'file')} changed by hand since the last sync, and git does not hold ${s(b.length, 'that change', 'those changes')}: ${list(b, 8)}.` : '',
          k.length ? `It would rewrite the Marshal blocks in ${k.join(', ')}, where text was changed by hand that git does not hold.` : '',
          o.length ? `It would rewrite the Marshal blocks in ${o.join(', ')}, which differ from its own, and git does not hold ${s(o.length, 'that file', 'those files')} as ${s(o.length, 'it is', 'they are')} now (the lock is too old to tell a toolkit change from text written inside a block).` : '',
          d.length ? `${useAdopt ? 'It would delete' : 'With --adopt it would also delete'} ${d.length} ${s(d.length, 'file')} it no longer ships that ${s(d.length, 'was', 'were')} changed by hand, which git does not hold either: ${list(d, 8)}.` : '',
        ].filter(Boolean).join(' ').replace(/^It would/, 'The toolkit would'),
        [
          ...k.map((f) => `Move your own text in ${f} out of the Marshal ${outside(f)}; the blocks are the toolkit's.`),
          ...o.map((f) => `If someone wrote text inside a block in ${f}, move it out of the Marshal ${outside(f)}.`),
          ...(add.length ? [`Commit ${add.length === files.length && !k.length ? them(add) : add.join(', ')} first${sw.length ? ', on a new branch' : ''}, so git keeps the current ${s(add.length, 'copy', 'copies')}:`, ...[...sw, `git add -- ${add.map(arg).join(' ')}`, 'git commit -m "chore: keep files before syncing Marshal"'].map((l) => `  ${l}`)] : []),
          ...(fresh.length ? [`git has never had ${fresh.join(', ')}, so ${s(fresh.length, 'it', 'they')} may hold keys (settings and MCP files often do), and a commit would put them on GitHub: copy what you need out of ${them(fresh)} first.`] : []),
          ...(hidden.length ? [`git ignores ${hidden.join(', ')}, so ${s(hidden.length, 'it', 'they')} may be personal or hold keys: copy what you need out of ${them(hidden)} first (your own Claude Code permission rules go in .claude/settings.local.json).`] : []),
          hidden.length || fresh.length ? `Then run the install with --adopt, which replaces or deletes ${hidden.length + fresh.length === 1 ? 'it' : 'them'} without keeping a copy.` : 'Then run the install again. To go ahead without keeping a copy, run the install with --adopt.',
        ].join('\n'),
      ]);
      covered.push(...files, ...k);
      return report(false);
    }
    const rep = render.update(ctx, repoRoot, { adopt: useAdopt });
    const version = `${rep.upstream.describe}${rep.upstream.dirty ? ', with uncommitted changes' : ''}`;
    done.push(rep.changed.length ? `synced the toolkit (version ${version}): ${rep.changed.length} ${s(rep.changed.length, 'file')} written, changed or removed` : `already in step with the toolkit (version ${version}): nothing new to sync`);
    // Whether git keeps what was there (always so without --adopt: the install stops otherwise), and
    // where to see it before committing.
    const kept = (xs, such = '') => {
      const gone = xs.filter((f) => held.get(f) === false);
      const diff = (ys) => ` "git diff -- ${ys.map(arg).join(' ')}" shows what changed, for anything the repo still needs${such}.`;
      if (!gone.length) return ` Git keeps the old ${s(xs.length, 'version')}:${diff(xs)}`;
      if (gone.length === xs.length) return ` With --adopt, no copy was kept of ${xs.length === 1 ? 'it' : 'any of them'}.`;
      return ` With --adopt, no copy was kept of ${list(gone, 8)}. Git keeps the others:${diff(xs.filter((f) => !gone.includes(f)))}`;
    };
    if (rep.adopted.length) review.push(`The install replaced ${rep.adopted.length} ${s(rep.adopted.length, 'file that was', 'files that were')} not the toolkit's yet (${list(rep.adopted)}).${kept(rep.adopted, ', such as its own permission rules in .claude/settings.json')}`);
    if (putBack.length) review.push(`The install put back the toolkit's version of ${putBack.length} ${s(putBack.length, 'file')} changed by hand since the last sync (${list(putBack)}).${kept(putBack)} A change the repo needs goes in ${CONFIG} or into the toolkit itself; made here, the next sync undoes it again.`);
    if (blockFiles.length) review.push(`The install rewrote the Marshal blocks in ${blockFiles.join(', ')}, where text had been changed by hand.${kept(blockFiles)} Text of the repo's own goes ${blockFiles.map((f) => `in ${f} outside the ${outside(f)}`).join('; ')}.`);
    if (blockOld.length) review.push(`The install rewrote the Marshal blocks in ${blockOld.join(', ')}. The lock was too old to tell a toolkit change from text written inside a block.${kept(blockOld)} Text of the repo's own goes ${blockOld.map((f) => `in ${f} outside the ${outside(f)}`).join('; ')}.`);
    if (rep.removed.length) {
      const edited = rep.removed.filter((f) => dropped.includes(f));
      review.push(`The install deleted ${rep.removed.length} ${s(rep.removed.length, 'file')} the toolkit no longer ships (${list(rep.removed)}).${edited.length ? ` ${edited.length === rep.removed.length ? s(edited.length, 'It', 'They') : list(edited)} had been changed by hand.${kept(edited)}` : ''}`);
    }
    if (rep.keptModified.length) review.push(`No longer part of the toolkit, but changed by hand, so kept: ${rep.keptModified.join(', ')}. Delete ${s(rep.keptModified.length, 'it', 'them')} if the repo no longer needs ${s(rep.keptModified.length, 'it', 'them')}.`);
    if (rep.upstream.dirty) review.push(`The toolkit folder (${ctx.toolRoot}) has changes git has not committed, so the repo cannot record an exact toolkit version. Install from a clean, up-to-date toolkit folder.`);

    // 6. .gitignore keeps the toolkit's files tracked: the exact item git hides, re-included, round by
    //    round (a re-included folder can still hide a file by another rule). A top folder a shared
    //    .gitignore hides outright (".claude/", or ".*") stays hidden inside: "!/.claude/" then
    //    "/.claude/*" hide the same files as before, and the toolkit's items are re-included after
    //    them. One only this person's own git settings hide gets "!/.claude/" alone: for everyone
    //    else nothing in it was hidden, so the shared file must hide nothing more.
    const paths = [...new Set([...p.owned, ...render.starterAgents(ctx.toolRoot).map((x) => x.path), CONFIG, ...p.blocks.map((b) => b.path)])];
    let added = 0;
    const opened = new Set();
    const personal = new Map(); // top -> the person's own rule that hid it
    let left = initLib.ignoredOwned(repoRoot, paths);
    for (let round = 0; round < 4 && left.ignored.length; round++) {
      const lines = [];
      for (const t of left.tops.filter((x) => !opened.has(x) && !personal.has(x))) {
        const rule = ruleOf(repoRoot, t);
        if (rule && !rule.shared) personal.set(t, rule);
        else opened.add(t);
        lines.push(`!/${t}/`, ...(rule && !rule.shared ? [] : [`/${t}/*`]));
      }
      const n = addGitignoreLines(repoRoot, [...lines, ...left.underTops, ...left.lines]);
      added += n;
      left = initLib.ignoredOwned(repoRoot, paths);
      if (!n) break;
    }
    if (added) done.push(`.gitignore: added ${added} ${s(added, 'line')} so git keeps the toolkit's files${opened.size ? ` (everything else in ${[...opened].join(', ')} stays hidden, as before)` : ''}`);
    for (const [t, rule] of personal) review.push(`Your own git settings hide the ${t} folder (line ${rule.line} of ${rule.file}, "${rule.pattern}"), so the repo's .gitignore now opens it to keep the toolkit's files. Your own files in ${t} show in git status from now on: the commit step names any that are not the toolkit's.`);
    for (const top of left.tops) {
      const rule = ruleFor(repoRoot, top);
      todo.push([`${rule[0].toUpperCase()}${rule.slice(1)} hides the whole ${top} folder, after the lines the install added to keep the toolkit's files.`, `Move that line above the line "${GITIGNORE_HEADER}" in .gitignore, then run the install again.`]);
    }
    const rest = left.ignored.filter((f) => !left.tops.includes(f.split('/')[0]));
    if (rest.length) todo.push([`git still ignores ${rest.length} of the toolkit's ${s(rest.length, 'file')} (${list(rest, 3)}), by ${ruleFor(repoRoot, rest[0])}.`, 'Change that rule so it no longer matches these files (or add a line starting with "!" for each), then run the install again.']);
    covered.push(...left.ignored);

    // 7. Check, naming every finding not already named above.
    const findings = check(ctx, repoRoot).filter((f) => !covered.some((c) => f.startsWith(`${c}:`)));
    return report(true, findings);
  }
}

// The files under `rel` (a folder) git ignores once step 6 has opened .claude/ and .claude/skills/,
// as it does when a rule hides them and the toolkit's files are inside: git's command-line patterns
// outrank every ignore file, so "!/.claude/" and "!/.claude/skills/" stand in for the lines it adds,
// and every other rule (one for the skill's folder or its files, its own .gitignore) still counts.
// None when git fails, so every file counts as exposed.
function ignoredOnceOpened(repoRoot, rel) {
  return (gitText(repoRoot, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--exclude=!/.claude/', '--exclude=!/.claude/skills/', '--', rel]) || '').split('\0').filter(Boolean);
}

// The files under `rel` (a folder), as repo-relative posix paths.
function walkFiles(repoRoot, rel) {
  const abs = path.join(repoRoot, rel);
  if (!fs.statSync(abs).isDirectory()) return [rel];
  return fs.readdirSync(abs).flatMap((name) => walkFiles(repoRoot, `${rel}/${name}`));
}

module.exports = { install, gitHolds, settingsToCheck };
