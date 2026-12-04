// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What moved out of this package. The tools over an Infino account's data
// and over a local Infino database are served by the Infino MCP server
// (`@infino-ai/mcp-server`), under `infino_`-prefixed names; this package is
// code search. This file is the one table of what went where: what a server
// says when it is started with a setting it no longer has is written from
// it, and docs/plugins.md carries the same rows (test/moved.test.ts holds
// the two together).
//
// A server started with a removed setting never starts as a code-search
// server over something else. A setting that chose what the server served,
// or how far it reached, stops it at startup (`refuse`). A setting that only
// added something on top of the same code index is said in one line and
// the server starts (`note`).

/** The package the data tools are served by. */
export const DATA_SERVER_PACKAGE = "@infino-ai/mcp-server";

/** One thing that moved: what it was called here, and what replaces it in
 * the Infino MCP server. A null replacement means there is none. */
export interface Moved {
  name: string;
  replacement: string | null;
}

/** A removed setting, and what a server started with it does.
 * - `refuse`: stop, since ignoring it would serve something other than what
 *   was configured. `was` names what the setting did.
 * - `note`: say so in one line and start. `was` says why nothing is lost. */
export interface RemovedSetting extends Moved {
  startup: "refuse" | "note";
  was: string;
}

/** The removed settings. `CX_TABLE` is removed only where it names a table
 * that is not the code index; naming the code index's own table it stays,
 * and only the server can tell the two apart (`removedTableRefusal`). */
export const MOVED_SETTINGS: readonly RemovedSetting[] = [
  {
    name: "CX_TABLE",
    replacement: "INFINO_MCP_URI=https://<host>/<database> with INFINO_API_KEY, and INFINO_MCP_TABLE=<table>",
    startup: "refuse",
    was: "serving a table of an Infino account that is not the code index",
  },
  {
    name: "CX_LOCAL_DB",
    replacement: "INFINO_MCP_URI=<folder>, and INFINO_MCP_TABLE=<table> for the table a call reads by default",
    startup: "refuse",
    was: "serving a local Infino database",
  },
  {
    name: "CX_ACCOUNT_DATA",
    replacement: "INFINO_MCP_SCOPE (account, database or table)",
    startup: "refuse",
    was: "how much of an Infino account's data the server reached",
  },
  {
    name: "CX_READ_ONLY",
    replacement: "INFINO_MCP_READ_ONLY=1",
    startup: "note",
    was: "this server offers no tool that writes",
  },
  {
    name: "CX_WEB_FETCH",
    replacement: "INFINO_MCP_WEB_FETCH=1",
    startup: "note",
    was: "this server offers no web_fetch tool",
  },
  {
    name: "CX_CARD_TIER",
    replacement: null,
    startup: "note",
    was: "the sql text folds in the code table's enriched card, or its lean one where it has no enriched card",
  },
  {
    name: "CX_MEMORY",
    replacement: null,
    startup: "note",
    was: "this server recalls no memory beside a search",
  },
  {
    name: "CX_PLAYBOOK",
    replacement: null,
    startup: "refuse",
    was: "the playbook whose bullets joined the server's instructions",
  },
  {
    name: "CX_STARTUP_CACHE_SECS",
    replacement: null,
    startup: "note",
    was: "this server reads the code table's card afresh at each start",
  },
];

/** The removed tools. */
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

/** The removed argument of find, search and sql, which reached another
 * database of the account. */
export const MOVED_DATABASE_ARGUMENT: Moved = {
  name: "database",
  replacement: "the database argument of infino_find, infino_hybrid_search and infino_sql",
};

/** The removed Stop hook `cx install` wrote, which kept each turn in the
 * database's memory. */
export const MOVED_MEMORY_HOOK: Moved = { name: "cx hook memory", replacement: null };

/** Where a removed thing went, as a sentence. */
function whereItWent(moved: Moved): string {
  return moved.replacement === null
    ? "It has no replacement."
    : `It moved to the Infino MCP server (${DATA_SERVER_PACKAGE}): use ${moved.replacement} there.`;
}

/** The removed settings `env` sets. `CX_TABLE` is not among them: only the
 * server knows whether the table it names is the code index. */
export function movedSettingsSet(env: NodeJS.ProcessEnv = process.env): RemovedSetting[] {
  return MOVED_SETTINGS.filter((s) => s.name !== "CX_TABLE" && (env[s.name] ?? "").trim() !== "");
}

/** The one line a server that starts anyway says of a removed setting. */
export function removedNote(setting: RemovedSetting): string {
  return `code-context: ${setting.name} was removed and is ignored: ${setting.was}. ${whereItWent(setting)}`;
}

/** The paragraph a server that will not start says: every removed setting
 * that stops it, what each did, and what replaces it. */
export function removedRefusal(settings: readonly RemovedSetting[]): string {
  return (
    "this server is code search only and will not start with " +
    `${settings.map((s) => s.name).join(", ")} set. ` +
    settings.map((s) => `${s.name} was ${s.was}. ${whereItWent(s)}`).join(" ") +
    ` Unset ${settings.length === 1 ? "it" : "them"} to serve this repository's code index.`
  );
}

/** The paragraph for `CX_TABLE` naming a table the code index does not hold. */
export function removedTableRefusal(table: string): string {
  const setting = MOVED_SETTINGS[0];
  return (
    `this server is code search only and will not start with CX_TABLE=${table}: the code index here holds no table ` +
    `${table}, and ${setting.was} was removed. ${whereItWent(setting)} Unset CX_TABLE to serve this repository's code index.`
  );
}

/** Hold a server's start to the removed settings: throw the refusal when
 * `env` sets one that stops it, else say each of the others in one line. */
export function checkRemovedSettings(env: NodeJS.ProcessEnv = process.env, log: (line: string) => void = console.error): void {
  const set = movedSettingsSet(env);
  const refused = set.filter((s) => s.startup === "refuse");
  if (refused.length > 0) throw new Error(removedRefusal(refused));
  for (const setting of set) log(removedNote(setting));
}

/** The one line a removed hook says when an entry an earlier install wrote
 * still runs it. */
export function removedHookNote(): string {
  return `code-context: the memory hook (${MOVED_MEMORY_HOOK.name}) was removed and wrote nothing. ${whereItWent(MOVED_MEMORY_HOOK)} Run \`cx install\` again to take its entry out.`;
}
