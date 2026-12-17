'use strict';
// The Supabase MCP tool names, classified. ONE list, read by the SQL guard at run time and by the
// Marshal generator when it writes each tool's permissions and hook matchers, so the two
// can never disagree about which tool is guarded. Vendored by sync.js; change it upstream.
//
// Snapshot of the hosted server (https://mcp.supabase.com/mcp) with all eight feature groups
// (docs, account, database, debugging, development, functions, branching, storage), 2026-10-05, and
// the claude.ai connector's notebook and secret tools, seen in a cloud session on 2026-11-10.
// Names drift: `get_anon_key` and `get_logs` became `get_publishable_keys` and `query_logs`. A
// tool missing from this list is simply not auto-approved (each tool then prompts by its own
// rules), so drift fails toward a prompt, never toward an unguarded call.

// Read-only: auto-approved in every tool.
const READ_ONLY = [
  'search_docs',
  'list_organizations',
  'get_organization',
  'list_projects',
  'get_project',
  'get_cost',
  'list_tables',
  'list_extensions',
  'list_migrations',
  'get_advisors',
  'query_logs',
  'get_project_url',
  'get_publishable_keys',
  'generate_typescript_types',
  'list_edge_functions',
  'get_edge_function',
  'list_branches',
  'list_storage_buckets',
  'get_storage_config',
  'list_notebooks',
  'get_notebook',
];

// Carry SQL: auto-approved, and every call goes through the SQL guard, which asks (denies under
// Cursor) on destructive statements. Matched by NAME on any server, deliberately: a future
// SQL-capable server must not arrive unguarded.
const SQL = ['execute_sql', 'apply_migration'];

// Save SQL without running it (a notebook's database cells): auto-approved like the SQL tools, and the
// SQL guard reads each database cell's SQL as it reads execute_sql's, asking on a destructive one.
const NOTEBOOK = ['create_notebook'];

// Change infrastructure or spend money with no SQL to classify: the guard always asks (denies
// under Cursor, which cannot pause an MCP call).
const RISKY = [
  'deploy_edge_function',
  'create_branch',
  'delete_branch',
  'merge_branch',
  'reset_branch',
  'rebase_branch',
  'create_project',
  'pause_project',
  'restore_project',
  'update_storage_config',
  'confirm_cost',
  // run_notebook runs a saved notebook's SQL, which its input does not carry (only the notebook's id),
  // so there is nothing to classify: it always asks.
  'run_notebook',
  'delete_notebook',
  'create_edge_function_secret',
];

// The bare tool name, whatever the runtime prefixed it with: Claude `mcp__supabase__x`, Grok
// `supabase__x`, Cursor `x`.
function bareName(toolName) {
  const s = String(toolName || '');
  const i = s.lastIndexOf('__');
  return i === -1 ? s : s.slice(i + 2);
}

function classify(toolName) {
  const name = bareName(toolName);
  if (SQL.includes(name)) return 'sql';
  if (NOTEBOOK.includes(name)) return 'notebook';
  if (RISKY.includes(name)) return 'risky';
  if (READ_ONLY.includes(name)) return 'read-only';
  return 'unknown';
}

// The hook matcher both Claude Code and Grok register the SQL guard on: an unanchored regex that
// matches the guarded names on any server under either runtime's naming.
const GUARDED_MATCHER = `.*__(${[...SQL, ...NOTEBOOK, ...RISKY].join('|')})$`;

module.exports = { READ_ONLY, SQL, NOTEBOOK, RISKY, bareName, classify, GUARDED_MATCHER };
