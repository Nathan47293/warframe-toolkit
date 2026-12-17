'use strict';
// Where a checkout's git data lives, read from its files (no git process): the context autopilot finds
// the live orchestrated runs under the git common dir, and the milestone hook finds the checkouts beside
// the main one when a merge names another repository.
// Vendored by Marshal's sync.js; change it upstream, never in a consumer repo.

const fs = require('node:fs');
const path = require('node:path');

// The git common dir of the checkout at `root`: its .git folder, or for a linked worktree the folder
// its .git file points to, through that folder's `commondir`. Null when neither can be read.
function gitCommonDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!m) return null;
    const gitDir = path.resolve(root, m[1]);
    try {
      return path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    } catch {
      return gitDir;
    }
  } catch {
    return null;
  }
}

// The repo's main checkout: the folder that holds the git common dir, or `root` itself when that is
// no `.git` folder (no git, a bare layout).
function mainCheckout(root) {
  const common = gitCommonDir(root);
  return common && path.basename(common).toLowerCase() === '.git' ? path.dirname(common) : root;
}

module.exports = { gitCommonDir, mainCheckout };
