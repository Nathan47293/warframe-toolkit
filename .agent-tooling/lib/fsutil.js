'use strict';
// File helpers. Everything the generator writes is LF, and every comparison or hash ignores CR,
// because `core.autocrlf=true` (the default on Windows) puts CRLF in the working tree even though
// the index holds LF. Comparing raw bytes there reports every file as hand-edited.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const toLF = (s) => String(s).replace(/\r\n/g, '\n');
const posix = (p) => p.split(path.sep).join('/');

function sha256(text) {
  return crypto.createHash('sha256').update(toLF(text)).digest('hex');
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// A file whose content is unchanged apart from line endings is left alone: rewriting a CRLF working
// copy as LF shows it as modified in git with nothing to commit.
function writeText(file, text) {
  const next = toLF(text);
  const prev = readText(file);
  if (prev !== null && toLF(prev) === next) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, next);
}

// Every file under `dir`, as posix paths relative to it, sorted.
function walk(dir, { skip = () => false } = {}) {
  const out = [];
  const visit = (abs, rel) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (skip(r, ent)) continue;
      if (ent.isDirectory()) visit(path.join(abs, ent.name), r);
      else if (ent.isFile()) out.push(r);
    }
  };
  if (fs.existsSync(dir)) visit(dir, '');
  return out.sort();
}

// Stable JSON: 2-space indent, trailing newline. Key order is the order the adapter built.
const json = (obj) => `${JSON.stringify(obj, null, 2)}\n`;

module.exports = { toLF, posix, sha256, readText, writeText, walk, json };
