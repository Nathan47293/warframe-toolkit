'use strict';
// The small TOML subset the Grok adapter writes: strings, numbers, booleans, string arrays and
// inline tables of strings, under [section] and [section.sub] headers. Not a general serialiser.

function str(s) {
  return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

function key(k) {
  return /^[A-Za-z0-9_-]+$/.test(k) ? k : str(k);
}

function value(v) {
  if (typeof v === 'string') return str(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    if (!v.length) return '[]';
    return `[\n${v.map((x) => `  ${value(x)},`).join('\n')}\n]`;
  }
  if (v && typeof v === 'object') return `{ ${Object.entries(v).map(([k, x]) => `${key(k)} = ${value(x)}`).join(', ')} }`;
  throw new Error(`toml: unsupported value ${JSON.stringify(v)}`);
}

// sections: [{ header: ['mcp_servers', 'supabase'], entries: { url: '...' } }, ...]
function render(sections, headerComment) {
  const out = [];
  if (headerComment) out.push(...headerComment.split('\n').map((l) => (l ? `# ${l}` : '#')), '');
  for (const s of sections) {
    out.push(`[${s.header.map(key).join('.')}]`);
    for (const [k, v] of Object.entries(s.entries)) out.push(`${key(k)} = ${value(v)}`);
    out.push('');
  }
  return `${out.join('\n').replace(/\n+$/, '')}\n`;
}

module.exports = { render, str };
