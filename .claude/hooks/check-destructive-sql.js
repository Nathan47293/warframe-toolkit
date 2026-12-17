#!/usr/bin/env node
// PreToolUse guard for the Supabase MCP tools that write: `execute_sql` / `apply_migration`, the
// notebooks that save SQL (`create_notebook`, each database cell read like execute_sql's), and the
// tools that carry no SQL to read (edge-function deploys and secrets, branch and project lifecycle,
// storage config, running or deleting a saved notebook). Vendored by Marshal's sync.js; change
// it upstream.
//
// SQL tools: auto-allows non-destructive SQL (INSERT, CREATE, safe ALTER ... ADD, UPDATE with a
// WHERE, SELECT) and forces an interactive confirmation ("ask") on destructive or high-risk
// statements. Fail-safe: anything it cannot confidently classify as safe (unparseable payload,
// empty SQL) is escalated to "ask".
// Infrastructure tools: always "ask".
// Under Cursor, which cannot pause an MCP call, every "ask" is a "deny" carrying a one-time code;
// the developer's `confirm <code>` reply lets the identical retry through once
// (lib/confirmations.js). Claude Code and Grok honour "ask" and keep it.
//
// Registration: Claude Code and Grok match the guarded names with lib/supabase-tools.js's
// GUARDED_MATCHER (both runtimes' MCP naming, any server). Cursor's beforeMCPExecution fires for
// EVERY MCP call, so the guard routes by tool name itself and stays out of everything else.
//
// The tool list lives in lib/supabase-tools.js, which the generator also reads, so registration
// and enforcement cannot drift apart. That file is also where to look when a tool is renamed.

'use strict';

// If the shared core is missing, a hook that throws fails OPEN under every runtime here, so this
// asks (denies under Cursor) on anything that looks like a Supabase write, and allows the rest.
function fallback(reason) {
  let raw = '';
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    const writes = /execute_sql|apply_migration|deploy_edge_function|_branch|_project|update_storage_config|confirm_cost|run_notebook|create_notebook|delete_notebook|create_edge_function_secret/;
    const cursor = /"hook_event_name"\s*:\s*"beforeMCPExecution"/.test(raw);
    const msg = `The database guard cannot run (${reason}), so it cannot classify this call. Confirm it by hand, and restore the guard with Marshal's sync.`;
    if (writes.test(raw) || !cursor) {
      process.stdout.write(
        cursor
          ? JSON.stringify({ permission: 'deny', user_message: msg, agent_message: msg })
          : JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: msg } }),
      );
    } else {
      process.stdout.write(JSON.stringify({ permission: 'allow' }));
    }
    process.exitCode = 0;
  });
}

let core;
let tools;
try {
  core = require('./lib/guard-core.js');
  tools = require('./lib/supabase-tools.js');
} catch (e) {
  core = null;
  if (require.main === module) fallback(`its shared module is missing: ${String(e && e.message).slice(0, 80)}`);
}

// Comments and literals out, in ONE left-to-right pass, so keywords inside data (a row value
// containing "DROP") don't trip the guard. One pass matters: stripping comments before strings let
// a `--` INSIDE a string literal swallow the rest of its line, and a `DROP TABLE` after it read as
// safe. Strings collapse to '' and quoted identifiers to "" (the rules below look for those);
// comments and dollar-quoted bodies (any $tag$) become a space.
function stripSql(sql) {
  let out = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];
    if (c === '-' && d === '-') {
      const j = sql.indexOf('\n', i);
      i = j === -1 ? n : j;
      out += ' ';
      continue;
    }
    if (c === '/' && d === '*') {
      // PostgreSQL nests block comments: each `/*` opens a level and each `*/` closes one, and an
      // unterminated comment runs to the end. Ending at the first `*/` read `/* /* */ ' */ DROP …`
      // as a comment and then a string, while Postgres runs the DROP.
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (sql[j] === '/' && sql[j + 1] === '*') {
          depth++;
          j += 2;
        } else if (sql[j] === '*' && sql[j + 1] === '/') {
          depth--;
          j += 2;
        } else j++;
      }
      i = j;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"') {
      // E'…' strings take backslash escapes; everywhere a doubled quote is an embedded quote.
      const backslash = c === "'" && /[eE]/.test(sql[i - 1] || '') && !/\w/.test(sql[i - 2] || '');
      let j = i + 1;
      while (j < n) {
        if (backslash && sql[j] === '\\') {
          j += 2;
          continue;
        }
        if (sql[j] === c) {
          if (sql[j + 1] === c) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      i = j + 1;
      out += c + c;
      continue;
    }
    // A `$` right after an identifier character belongs to that identifier (`x$a$` is a legal name),
    // so it cannot open a dollar quote. Reading it as one swallowed `; DROP TABLE t;` up to a later
    // `$a$` and let the DROP through.
    if (c === '$' && !/[A-Za-z0-9_$]/.test(sql[i - 1] || '')) {
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 66));
      if (m) {
        const j = sql.indexOf(m[0], i + m[0].length);
        i = j === -1 ? n : j + m[0].length;
        out += ' ';
        continue;
      }
    }
    out += c;
    i++;
  }
  return out.replace(/\s+/g, ' ').trim();
}

// Classify one SQL text. Returns null when safe, else the reason to ask. Exported for the suite.
function classifySql(sql) {
  const U = stripSql(sql).toUpperCase();

  // Procedural/dynamic SQL can hide destructive ops inside a body or string the classifier can't
  // see (dollar-quoted bodies are stripped above), so fail closed.
  if (/(^|;)\s*DO\b/.test(U) || /\bEXECUTE\b/.test(U)) {
    return 'SQL uses a procedural/dynamic block (DO / EXECUTE) whose body cannot be statically classified. Confirm before applying to production.';
  }

  const destructive = [
    // Any DROP: listing object kinds missed DROP PROCEDURE, DROP OWNED and others.
    [/\bDROP\b/, 'DROP of a database object'],
    [/\b(CREATE|ALTER)\s+(ROLE|USER)\b/, 'role or user change (logins and privileges)'],
    [/\bALTER\s+SYSTEM\b/, 'server configuration change (ALTER SYSTEM)'],
    [/\bCOPY\b[\s\S]*\bPROGRAM\b/, 'COPY … PROGRAM (runs a shell command on the database server)'],
    [
      /\bCREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|PROCEDURE)\b/,
      'function/procedure definition (opaque dollar-quoted body; CREATE OR REPLACE can silently replace security-definer logic)',
    ],
    [/\bCREATE\s+(OR\s+REPLACE\s+)?(CONSTRAINT\s+)?TRIGGER\b/, 'trigger definition'],
    [/\bTRUNCATE\b/, 'TRUNCATE'],
    [/\bALTER\s+TABLE\b[\s\S]*\bDROP\b/, 'ALTER TABLE ... DROP'],
    [/\bALTER\s+TABLE\b[\s\S]*\b(DISABLE|ENABLE|FORCE|NO\s+FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/, 'row-level-security change'],
    [/\bALTER\s+COLUMN\b[\s\S]*\bTYPE\b/, 'column type change (possible data loss)'],
    [/\b(GRANT|REVOKE)\b/, 'privilege (GRANT/REVOKE) change'],
    [/\b(CREATE|ALTER|DROP)\s+POLICY\b/, 'RLS policy change'],
    [/\bDELETE\s+FROM\b/, 'DELETE'],
    [/\bMERGE\b/, 'MERGE (can insert/update/delete rows)'],
    [/\bLOCK\s+TABLE\b/, 'LOCK TABLE (can block concurrent access)'],
  ];
  for (const [re, why] of destructive) {
    if (re.test(U)) return `SQL contains a destructive/high-risk operation (${why}). Confirm before applying to production.`;
  }

  // UPDATE without a clear top-level WHERE = mass update. A subquery makes the top-level WHERE
  // ambiguous to a regex, so any UPDATE containing a SELECT is unclassifiable and fails closed.
  for (const stmt of U.split(';')) {
    const t = stmt.trim();
    // A data-modifying CTE (WITH … UPDATE) hides the write behind the CTE.
    if (/^WITH\b/.test(t) && /\bUPDATE\b/.test(t)) {
      return 'CTE-wrapped UPDATE (WITH … UPDATE) whose WHERE the guard cannot structurally verify. Confirm before applying to production.';
    }
    // EXPLAIN ANALYZE actually EXECUTES the wrapped statement.
    if (/^EXPLAIN\b/.test(t) && /\bANALYZE\b/.test(t) && /\bUPDATE\b/.test(t)) {
      return 'EXPLAIN ANALYZE executes the wrapped statement, and this one contains an UPDATE the guard cannot verify. Confirm before applying to production.';
    }
    // A tautological predicate (WHERE TRUE / 1=1 / ''='') matches every row. String literals are
    // already collapsed to '' above; one or more opening parens are allowed before the predicate.
    const tautologicalWhere = /\bWHERE\s+\(*\s*(TRUE\b|1\s*=\s*1\b|''\s*=\s*'')/.test(t);
    if (/^UPDATE\b/.test(t) && (!/\bWHERE\b/.test(t) || tautologicalWhere || /\bSELECT\b/.test(t))) {
      return 'UPDATE without an effective top-level WHERE (missing, tautological like WHERE TRUE/1=1, or a subquery the guard cannot structurally verify): treat it as a mass update. Confirm before applying to production.';
    }
  }
  return null;
}

module.exports = core ? { classifySql, stripSql } : {};

if (require.main === module && core) main();

async function main() {
  const raw = await core.readStdin();
  const payload = core.readHookPayload(raw);
  const out = core.createEmitter(payload, 'sql');

  if (payload.kind === 'unreadable') {
    return out.ask('Could not parse the hook payload; confirm this Supabase call manually.');
  }

  // Route by tool name. Claude Code and Grok only call this for guarded names (their matcher), but
  // Cursor calls it for every MCP tool. A payload with no tool name at all cannot be routed, so it
  // is classified as SQL: the conservative reading.
  const kind = payload.toolName ? tools.classify(payload.toolName) : 'sql';
  if (kind === 'risky') {
    return out.ask(
      `Supabase tool "${tools.bareName(payload.toolName)}" changes infrastructure or spending (no SQL to classify). Confirm before running it against a real project.`,
    );
  }
  if (kind === 'notebook') return judgeNotebook(payload.input, out);
  if (kind !== 'sql') return out.allow();

  const input = payload.input;
  const rawSql = input.query ?? input.sql;
  // A non-string query (object/array) would become "[object Object]" and sail through as "safe".
  if (rawSql != null && typeof rawSql !== 'string') {
    return out.ask('Supabase tool payload carries a non-string SQL field; cannot classify it. Confirm manually.');
  }
  const sql = (rawSql ?? '').toString();
  if (!sql.trim()) return out.ask('No SQL found in the Supabase tool call; confirm manually.');

  const why = classifySql(sql);
  return why ? out.ask(why) : out.allow();
}

// create_notebook: the notebook is saved, not run (running it asks, above), but it is shared with the
// whole project and its SQL may later be run by anyone, so each database cell is judged as execute_sql
// would judge it. Log cells read only the logs table; markdown carries no SQL. A payload whose cells
// cannot be read is asked about.
function judgeNotebook(input, out) {
  const cells = input && input.content && input.content.cells;
  if (!Array.isArray(cells)) return out.ask('Supabase create_notebook payload carries no readable cells; cannot classify its SQL. Confirm manually.');
  for (const [i, cell] of cells.entries()) {
    if (!cell || typeof cell !== 'object') return out.ask(`Supabase create_notebook cell ${i + 1} cannot be read; confirm manually.`);
    if (cell.type !== 'database') continue;
    if (typeof cell.sql !== 'string' || !cell.sql.trim()) return out.ask(`Supabase create_notebook database cell ${i + 1} carries no readable SQL; confirm manually.`);
    const why = classifySql(cell.sql);
    if (why) return out.ask(`Notebook database cell ${i + 1}: ${why}`);
  }
  return out.allow();
}
