'use strict';
// Managed blocks: a region the generator owns inside a file people also edit. Everything outside
// the markers belongs to the repo and is never touched; the region itself is regenerated whole.
//
//   markdown  <!-- agent-tooling:begin <id> -->  …  <!-- agent-tooling:end <id> -->
//             with Prettier's range-ignore markers just inside, so a pre-commit Prettier pass on
//             *.md leaves the block exactly as generated
//   hash      # >>> agent-tooling <id>           …  # <<< agent-tooling <id>
//
// A missing block is appended (after one blank line), or placed `after` another block, or at the
// `top` (below the file's `# ` title when the file opens with one, else above everything). Once a block exists it stays wherever someone moved it. A file
// with a begin marker but no matching end marker is refused rather than guessed at: that is a hand
// edit gone wrong, and "fixing" it could eat the rest of the file.

const { toLF } = require('./fsutil.js');

const STYLES = {
  markdown: (id) => ({ begin: `<!-- agent-tooling:begin ${id} -->`, end: `<!-- agent-tooling:end ${id} -->`, open: '<!-- prettier-ignore-start -->', close: '<!-- prettier-ignore-end -->' }),
  hash: (id) => ({ begin: `# >>> agent-tooling ${id} (generated; edit .agent-tooling/repo.json, not this block)`, end: `# <<< agent-tooling ${id}` }),
};

function style(name, id) {
  const f = STYLES[name];
  if (!f) throw new Error(`blocks: unknown style ${name}`);
  return f(id);
}

function markers(name, id) {
  const m = style(name, id);
  return [m.begin, m.end];
}

// The block's current body, or null when absent. Throws on a broken pair.
function read(text, name, id) {
  const m = style(name, id);
  const s = toLF(text || '');
  const i = s.indexOf(m.begin);
  if (i === -1) return null;
  const j = s.indexOf(m.end, i + m.begin.length);
  if (j === -1) throw new Error(`a "${m.begin}" marker has no matching end marker`);
  let body = s.slice(i + m.begin.length, j).replace(/^\n/, '').replace(/\n$/, '');
  if (m.open && body.startsWith(`${m.open}\n`)) body = body.slice(m.open.length + 1);
  if (m.close && body.endsWith(`\n${m.close}`)) body = body.slice(0, -(m.close.length + 1)).replace(/\n+$/, '');
  return body;
}

// `text` with the block set to `body` (inserted when missing; see the header for where).
function upsert(text, name, id, body, { position, after } = {}) {
  const m = style(name, id);
  const s = toLF(text || '');
  const inner = body.replace(/\n+$/, '');
  // A blank line before Prettier's range end: right after a list item, the end marker would be read
  // as part of that item, and Prettier would indent it, and with it the block's own end marker.
  const block = [m.begin, ...(m.open ? [m.open] : []), inner, ...(m.close ? ['', m.close] : []), m.end].join('\n');
  const i = s.indexOf(m.begin);
  if (i === -1) {
    if (!s.trim()) return `${block}\n`;
    const insertAt = (cut) => `${s.slice(0, cut)}\n\n${block}\n\n${s.slice(cut).replace(/^\n+/, '')}`.replace(/\n+$/, '\n');
    const prevEnd = after ? style(name, after).end : null;
    const k = prevEnd ? s.indexOf(prevEnd) : -1;
    if (k !== -1) return insertAt(k + prevEnd.length);
    if (position === 'top') {
      // Below the title only when the file opens with it. Anything else first (another tool's managed
      // region, such as the one `next dev` writes into AGENTS.md) puts the block above everything,
      // never inside a region someone else regenerates.
      const title = /^\n*(# .*)$/m.exec(s);
      return title && title.index === 0 ? insertAt(title[0].length) : `${block}\n\n${s.replace(/^\n+/, '')}`;
    }
    return `${s.replace(/\n*$/, '')}\n\n${block}\n`;
  }
  const j = s.indexOf(m.end, i + m.begin.length);
  if (j === -1) throw new Error(`a "${m.begin}" marker has no matching end marker`);
  return s.slice(0, i) + block + s.slice(j + m.end.length);
}

module.exports = { read, upsert, markers };
