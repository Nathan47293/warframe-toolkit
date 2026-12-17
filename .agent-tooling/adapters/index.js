'use strict';
// The adapter registry. A fourth tool is one more file here: `render(model)` returning the
// tool's files as [{ path, content }], plus a golden fixture (see docs/REFERENCE.md). A tool that loads
// .claude/rules/ also sets `readsClaudeRules: true`, and gets the rules rendered from .cursor/rules/.

module.exports = {
  claude: require('./claude.js'),
  cursor: require('./cursor.js'),
  grok: require('./grok.js'),
};
