// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What is moving out of this package. The tools over an Infino account's data
// and over a local Infino database are served by the Infino MCP server
// (`@infino-ai/mcp-server`), under `infino_`-prefixed names; this package
// keeps code search. This file is the one table of what moves where: the
// notices a server, a hook or a command prints are written from it, and
// docs/plugins.md carries the same rows (test/moved.test.ts holds the two
// together).
//
// A notice goes to stderr, once per process for each setting or tool, never
// once per call. Nothing else changes: every setting and tool here still
// works in this release.

/** The package the data tools are served by. */
export const DATA_SERVER_PACKAGE = "@infino-ai/mcp-server";

/** One thing that is moving: what it is called here, and what replaces it in
 * the Infino MCP server. A null replacement means there is none: the
 * capability is being removed. */
export interface Moved {
  name: string;
  replacement: string | null;
}

/** The settings that are moving. `CX_TABLE` moves only where it names a
 * table that is not the code index; naming the code index's own table it
 * stays. */
export const MOVED_SETTINGS: readonly Moved[] = [
  { name: "CX_TABLE", replacement: "INFINO_MCP_URI=https://<host>/<database> with INFINO_API_KEY, and INFINO_MCP_TABLE=<table>" },
  { name: "CX_LOCAL_DB", replacement: "INFINO_MCP_URI=<folder>, and INFINO_MCP_TABLE=<table> for the table a call reads by default" },
  { name: "CX_ACCOUNT_DATA", replacement: "INFINO_MCP_SCOPE (account, database or table)" },
  { name: "CX_READ_ONLY", replacement: "INFINO_MCP_READ_ONLY=1" },
  { name: "CX_WEB_FETCH", replacement: "INFINO_MCP_WEB_FETCH=1" },
  { name: "CX_CARD_TIER", replacement: null },
  { name: "CX_MEMORY", replacement: null },
  { name: "CX_PLAYBOOK", replacement: null },
  { name: "CX_STARTUP_CACHE_SECS", replacement: null },
];

/** The tools that are moving, and the one argument of the tools that stay. */
export const MOVED_TOOLS: readonly Moved[] = [
  { name: "tables", replacement: "infino_list_databases, infino_list_tables and infino_describe_table" },
  { name: "describe_columns", replacement: "infino_describe_columns" },
  { name: "join_keys", replacement: "infino_join_keys" },
  { name: "hydrate", replacement: "infino_hydrate (from a bucket or a prefix of the database's storage)" },
  { name: "hydrate_status", replacement: "infino_hydrate_status" },
  { name: "hydrate_cancel", replacement: "infino_hydrate_cancel" },
  { name: "table_card", replacement: "infino_table_card (with INFINO_MCP_API_TOOLS=1)" },
  { name: "validate", replacement: "infino_validate (with INFINO_MCP_API_TOOLS=1)" },
  { name: "page", replacement: "infino_page" },
  { name: "web_fetch", replacement: "infino_web_fetch (with INFINO_MCP_WEB_FETCH=1)" },
];

/** The argument of find, search and sql that reaches another database of the
 * account. */
export const MOVED_DATABASE_ARGUMENT: Moved = {
  name: "database",
  replacement: "the database argument of infino_find, infino_hybrid_search and infino_sql",
};

/** The Stop hook `cx install` writes that keeps each turn in the database's
 * memory, with the recall `CX_MEMORY` turns on. */
export const MOVED_MEMORY_HOOK: Moved = { name: "cx hook memory", replacement: null };

/** What a notice says of one moving thing. `what` is how it is named to the
 * reader: a setting by its variable, a tool as a tool. */
export function movedNotice(moved: Moved, what = moved.name): string {
  return moved.replacement === null
    ? `code-context: ${what} is being removed in a future release of this package, with no replacement.`
    : `code-context: ${what} is moving to the Infino MCP server (${DATA_SERVER_PACKAGE}): use ${moved.replacement} there. ` +
        "A future release of this package removes it here.";
}

/** The moving settings `env` sets. `CX_TABLE` is not among them: only the
 * server knows whether the table it names is the code index (see
 * `noteMovedTable`). */
export function movedSettingsSet(env: NodeJS.ProcessEnv = process.env): Moved[] {
  return MOVED_SETTINGS.filter((s) => s.name !== "CX_TABLE" && (env[s.name] ?? "").trim() !== "");
}

/** What this process has said already. */
const said = new Set<string>();

/** Say `moved` on stderr, the first time this process is asked to. */
export function noteMoved(moved: Moved, what = moved.name, log: (line: string) => void = console.error): void {
  if (said.has(what)) return;
  said.add(what);
  log(movedNotice(moved, what));
}

/** Say every moving setting `env` sets, each once. */
export function noteMovedSettings(env: NodeJS.ProcessEnv = process.env, log?: (line: string) => void): void {
  for (const setting of movedSettingsSet(env)) noteMoved(setting, setting.name, log);
}

/** Say that `CX_TABLE` names a table that is not the code index. */
export function noteMovedTable(log?: (line: string) => void): void {
  noteMoved(MOVED_SETTINGS[0], "CX_TABLE naming a table that is not the code index", log);
}

/** Say that the tool `name` is moving, when it is one that is. */
export function noteMovedTool(name: string, log?: (line: string) => void): void {
  const tool = MOVED_TOOLS.find((t) => t.name === name);
  if (tool) noteMoved(tool, `the ${name} tool`, log);
}
