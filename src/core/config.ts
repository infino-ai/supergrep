// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Paths, tuning constants, and the hosted settings shared by the CLI and MCP server.

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseHostedUrl, DEFAULT_TIMEOUT_MS, DEFAULT_COLD_START_SECS, type HostedTarget } from "./hosted.js";
import { isAnalyzer, type Analyzer } from "./analyzer.js";
import { keyFilePath, readStoredAccount, readStoredKey, type StoredAccount } from "./keystore.js";
import { databaseNameFor } from "./account-api.js";

/** Directory name of the on-disk index, created in the repo root: the local
 * catalog, the two manifests, the file state, the usage ledger and build
 * spills. */
export const INDEX_DIR_NAME = ".infino";

// --- the platform database -----------------------------------------------------------
//
// A platform database (--db <url>) holds the same repository's chunks table
// beside the local index, reached over HTTPS: every build and sync writes
// both, and `search` reads it. Its settings are
// command-line flags: the CLI parses them once into a HostedSettings
// (hostedSettingsFromFlags) and installs it with configureHosted(); every
// layer below reads that object through the accessor functions. Nothing here
// reads the environment except the API key, the one value that must never be
// an argument - argv is visible to every process on the machine - so it comes
// from a file named by --api-key-file, from INFINO_API_KEY, or from this
// machine's own stored account (keystore.ts), in that order.

/** The environment variable holding the bearer key when --api-key-file is not
 * given. The engine's remote binding and the platform read this one name,
 * so code-context does too. It is only ever read into a
 * HostedTarget - never logged or echoed. */
export const API_KEY_ENV = "INFINO_API_KEY";

/** Infino Cloud's endpoint: the platform `cx login` signs in to when nothing
 * names another. */
export const DEFAULT_PLATFORM_URL = "https://api.platform.infino.ws";

/** The Infino Cloud console, where an account's API keys are created. */
export const CONSOLE_URL = "https://platform.infino.ws";

/** Environment override for the platform a sign-in goes to, for a shell or a
 * deployment working against another one. */
export const PLATFORM_URL_ENV = "CX_PLATFORM_URL";

/** Default per-request timeout: the client's own default, so the two cannot
 * drift apart (the rationale lives with it). */
export const DEFAULT_DB_TIMEOUT_MS = DEFAULT_TIMEOUT_MS;

/** Default cold-start budget: likewise the client's own default. */
export const DEFAULT_DB_COLD_START_SECS = DEFAULT_COLD_START_SECS;

/** Spellings that turn a boolean env flag off (`CX_AUTO_INDEX=0`, ...). */
const OFF_VALUES = ["0", "false", "no"];
/** The spellings that switch a default-off setting on. */
const ON_VALUES = ["1", "true", "yes"];

/** Who fills the platform table's vectors: `platform` (its embedding column
 * is filled and queried server-side with the platform's own model) or `local`
 * (the in-process model's vectors, shipped with the rows). The default is
 * `platform` - point at a database and the whole system works with nothing
 * else set. The local index always embeds locally; this never applies to it. */
export type EmbedProvider = "local" | "platform";

/** The default provider for the platform table. */
export const DEFAULT_HOSTED_EMBED_PROVIDER: EmbedProvider = "platform";

/** The account this machine is signed in to, when the platform target came
 * from it rather than from `--db`: the base URL every repository's database
 * hangs off, and the key. With this set, a repository other than the startup
 * root gets its own database on the same account (RepoRegistry), named from
 * its directory as `install` names it, so one server started anywhere
 * serves every directory a session opens. */
export interface AccountSettings {
  baseUrl: string;
  apiKey: string;
}

/** Everything the platform database is configured with, resolved and
 * validated once. */
export interface HostedSettings {
  target: HostedTarget;
  /** Set when the target was derived from the stored account (no `--db`). */
  account?: AccountSettings;
  embedProvider: EmbedProvider;
  /** Per-request wall clock, in milliseconds. */
  timeoutMs: number;
  /** How long retryable "not ready yet" answers are re-issued before giving
   * up, in seconds. */
  coldStartSecs: number;
  /** The FTS analyzer the platform table's content index is created with,
   * when --analyzer named one. Absent, a build keeps the analyzer the table
   * already has (or HOSTED_DEFAULT_ANALYZER for a first load) and a sync
   * asks for nothing - only an explicit, differing request forces a rebuild. */
  analyzer?: Analyzer;
}

/** The platform flags as commander parses them: camelCase of `--db`,
 * `--api-key-file`, `--embed-provider`, `--db-timeout-ms`, `--cold-start-secs`,
 * `--analyzer`. Every value is the raw string; validation is here, in one
 * place, so a bad value is an error at startup and not on the first call. */
export interface HostedFlags {
  db?: string;
  apiKeyFile?: string;
  embedProvider?: string;
  dbTimeoutMs?: string;
  coldStartSecs?: string;
  analyzer?: string;
  /** `cx mcp --sign-in <url>`: each session brings its own key, so `--db`
   * names the platform alone. */
  signIn?: string;
}

/** The flags that mean nothing without --db, by their command-line spelling. */
const HOSTED_ONLY_FLAGS: Array<[keyof HostedFlags, string]> = [
  ["apiKeyFile", "--api-key-file"],
  ["embedProvider", "--embed-provider"],
  ["dbTimeoutMs", "--db-timeout-ms"],
  ["coldStartSecs", "--cold-start-secs"],
  ["analyzer", "--analyzer"],
  ["signIn", "--sign-in"],
];

/** A positive-integer flag value, or its default when the flag was not given.
 * A value that is not a positive integer is an error - a NaN timeout would
 * disable the timeout. */
function positiveIntFlag(flag: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  return n;
}

/** A positive-integer flag that has no default: absent when not given. */
function optionalPositiveIntFlag(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  return positiveIntFlag(flag, raw, 0);
}

/** What a command without `--db` may fall back on: the directory whose
 * database the stored account would serve, and - for tests - where the account
 * is read from. With no `accountRoot` there is no fallback, and no `--db` means
 * no platform, as it always did. */
export interface AccountFallback {
  /** The repository the command runs for: its directory names its database. */
  accountRoot?: string;
  storedAccount?: () => StoredAccount | undefined;
}

/** Resolve the platform settings from the command line, or null when --db was
 * not given (no platform database: the local index alone).
 *
 * The key comes from the first of three sources that has one, most explicit
 * first: `--api-key-file`, then INFINO_API_KEY in `env`, then this machine's
 * stored account (`~/.infino/key`, written by `cx login`). The store is last
 * so a flag or an environment variable always wins - a CI job or a one-off
 * against another platform must not silently pick up the developer's own
 * account - and it exists at all so that, once signed in, nothing has to name
 * a key again: `cx install` in a new repository is one command with no flags.
 *
 * A database with no key from any of the three is refused here rather than
 * failing on the first request. Any other platform flag without --db is a
 * usage error rather than a silently ignored option.
 *
 * Without `--db`, the stored account stands in when the caller names the
 * repository it runs for (`fallback.accountRoot`) and the person at this
 * machine has agreed to uploads (`uploadConsentAt`, recorded by `cx login`):
 * the database is the one `cx install` would have registered for that
 * directory, on the account's platform. This is what lets the Claude Code
 * plugin - whose MCP entry names no database, because it is one entry for
 * every project - serve the platform tools in any directory a session opens,
 * with no file written anywhere. A stored account without that agreement is
 * not used: the thing being consented to is file contents leaving the machine,
 * and a `login` that only stored a key never asked. */
export function hostedSettingsFromFlags(
  flags: HostedFlags,
  env: NodeJS.ProcessEnv = process.env,
  storedKey: () => string | undefined = readStoredKey,
  fallback: AccountFallback = {},
): HostedSettings | null {
  let baseUrl: string;
  let database: string;
  let apiKey: string;
  let account: AccountSettings | undefined;
  if (flags.signIn !== undefined && (flags.db === undefined || flags.db === "")) throw new Error("--sign-in needs --db <url>: the platform the accounts are on");
  if (flags.db === undefined || flags.db === "") {
    const stored = fallback.accountRoot !== undefined ? (fallback.storedAccount ?? readStoredAccount)() : undefined;
    const key = stored?.uploadConsentAt !== undefined ? (env[API_KEY_ENV] ?? storedKey() ?? "") : "";
    if (!stored || key.length === 0) {
      const stray = HOSTED_ONLY_FLAGS.find(([key]) => flags[key] !== undefined);
      if (stray) throw new Error(`${stray[1]} needs --db <url>: it configures the platform database`);
      return null;
    }
    baseUrl = stored.baseUrl.replace(/\/+$/, "");
    database = databaseOverride(env) ?? databaseNameFor(fallback.accountRoot!);
    apiKey = key;
    account = { baseUrl, apiKey };
  } else {
    ({ baseUrl, database } = parseHostedUrl(flags.db));
    // With sign-in the process holds no key, not even one it could find.
    apiKey =
      flags.signIn !== undefined
        ? ""
        : flags.apiKeyFile !== undefined
          ? readFileSync(flags.apiKeyFile, "utf8").trim()
          : (env[API_KEY_ENV] ?? storedKey() ?? "");
    if (apiKey.length === 0 && flags.signIn === undefined) {
      throw new Error(
        `--db needs a key, and this machine has none: run \`cx login --db ${baseUrl}\` to store one ` +
          `(it goes in ${keyFilePath()}, mode 600), or pass --api-key-file <path>, or set ${API_KEY_ENV}`,
      );
    }
  }
  const providerRaw = (flags.embedProvider ?? DEFAULT_HOSTED_EMBED_PROVIDER).toLowerCase();
  if (providerRaw !== "local" && providerRaw !== "platform") {
    throw new Error(`--embed-provider must be "platform" or "local", got "${flags.embedProvider}"`);
  }
  if (flags.analyzer !== undefined && !isAnalyzer(flags.analyzer)) {
    throw new Error(`--analyzer must be "ascii_lower" or "standard", got "${flags.analyzer}"`);
  }
  return {
    target: { baseUrl, database, apiKey },
    ...(account ? { account } : {}),
    embedProvider: providerRaw,
    timeoutMs: positiveIntFlag("--db-timeout-ms", flags.dbTimeoutMs, DEFAULT_DB_TIMEOUT_MS),
    coldStartSecs: positiveIntFlag("--cold-start-secs", flags.coldStartSecs, DEFAULT_DB_COLD_START_SECS),
    ...(flags.analyzer !== undefined ? { analyzer: flags.analyzer } : {}),
  };
}

/** The process-wide platform settings: installed once by the CLI at startup
 * (null when no --db was given), read by every layer through the accessors
 * below. There is no "hosted mode": the local index is always the one `find`,
 * `search` and `sql` read, and these settings name the platform database
 * that holds the same repository's chunks table for `search`. Every
 * build and every sync writes both, so the two are one index in two
 * places. */
let hosted: HostedSettings | null = null;

export function configureHosted(settings: HostedSettings | null): void {
  hosted = settings;
}

export function hostedSettings(): HostedSettings | null {
  return hosted;
}

/** Whether a platform database is configured (--db). */
export function isHosted(): boolean {
  return hosted !== null;
}

/** The platform target, or null when none is configured. The key travels only
 * inside the returned object; callers log `hostedLabel(target)`, never the
 * target. */
export function hostedTarget(): HostedTarget | null {
  return hosted?.target ?? null;
}

/** The account the platform target came from, or null when `--db` named the
 * database (then there is one database, the named one) or no platform is
 * configured. */
export function hostedAccount(): AccountSettings | null {
  return hosted?.account ?? null;
}

/** The platform target of the repository at `root` on the stored account:
 * its own database, named from its directory. */
export function accountTargetFor(account: AccountSettings, root: string): HostedTarget {
  return { baseUrl: account.baseUrl, database: databaseNameFor(root), apiKey: account.apiKey };
}

/** Who fills the platform table's embedding column: the --embed-provider
 * setting, `platform` by default. The local index always embeds with the
 * local model; this never applies to it. */
export function embedProvider(): EmbedProvider {
  return hosted?.embedProvider ?? DEFAULT_HOSTED_EMBED_PROVIDER;
}

/** The loggable name of a platform database: `https://host/<database>`, no key. */
export function hostedLabel(target: { baseUrl: string; database: string }): string {
  return `${target.baseUrl.replace(/\/+$/, "")}/${target.database}`;
}

/** The platform client's tuning, in the shape HostedOptions takes. */
export function hostedClientOptions(): { timeoutMs: number; coldStartSecs: number } {
  return {
    timeoutMs: hosted?.timeoutMs ?? DEFAULT_DB_TIMEOUT_MS,
    coldStartSecs: hosted?.coldStartSecs ?? DEFAULT_DB_COLD_START_SECS,
  };
}

/** The analyzer --analyzer asked for the platform table's `content` index, or
 * undefined when the flag was not given: then a build keeps the analyzer the
 * table already has (HOSTED_DEFAULT_ANALYZER for a first load) and a sync
 * asks for nothing. The indexer sends the value it settles on to the platform
 * explicitly and records it in the platform manifest. */
export function hostedAnalyzer(): Analyzer | undefined {
  return hosted?.analyzer;
}

/** Whether a first query on an unindexed repo builds the index (CX_AUTO_INDEX,
 * default on). A build writes both the local index and, when a platform
 * database is configured, its chunks table: the two are one index in two
 * places and are never allowed to differ. */
export function autoIndexEnabled(): boolean {
  return !OFF_VALUES.includes((process.env.CX_AUTO_INDEX ?? "").toLowerCase());
}

/** The database the stored account's platform tools use for this
 * repository (CX_DATABASE), instead of the one named from its directory:
 * a checkout that reads a shared index - one repository's default branch,
 * kept current by its own pushes - names that index's database. Unset or
 * empty, the database is named from the directory, as before. */
export const DATABASE_ENV = "CX_DATABASE";
export function databaseOverride(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = (env[DATABASE_ENV] ?? "").trim();
  return name === "" ? undefined : name;
}

/** Whether this checkout leaves the platform database alone
 * (CX_PLATFORM_READ_ONLY): the local index is built and synced as always,
 * and nothing is loaded into, or deleted from, the platform's chunks table,
 * which the MCP `search` tool still reads; no database is registered; and the
 * memory hooks write nothing.
 *
 * Unset, it is on when CX_DATABASE named the stored account's database, and
 * off otherwise (no platform, or a database `--db` named, where CX_DATABASE
 * is not read). A checkout naming a shared index - one repository's default
 * branch - reads it: with no local record of the platform table, its first
 * build would drop that table and load it again from this checkout's tree,
 * and its memory would be recalled by every other checkout. Whatever keeps
 * the shared index current sets CX_PLATFORM_READ_ONLY=0. */
export const PLATFORM_READ_ONLY_ENV = "CX_PLATFORM_READ_ONLY";
export function platformReadOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = (env[PLATFORM_READ_ONLY_ENV] ?? "").trim().toLowerCase();
  if (ON_VALUES.includes(value)) return true;
  if (OFF_VALUES.includes(value)) return false;
  return hosted?.account !== undefined && databaseOverride(env) !== undefined;
}

/** Whether queries re-sync the index against the working tree (CX_AUTO_SYNC,
 * default on). A sync applies the same diff to the local index and to the
 * platform table when one is configured - deletes and appends to both at
 * once - so the two stay in step. */
export function autoSyncEnabled(): boolean {
  return !OFF_VALUES.includes((process.env.CX_AUTO_SYNC ?? "").toLowerCase());
}

/** The switch for memory (core/memory.ts), and the value `cx install` sets it
 * to on the server entry it writes beside the memory hook. */
export const MEMORY_ENV = "CX_MEMORY";
export const MEMORY_ON = "1";

/** Whether the MCP server recalls the database's memory beside the
 * platform's searches (CX_MEMORY, default off). On only where `cx install`
 * wrote the memory hook, so a server that never wrote memory never reads
 * any: a database shared by several people never shows one person
 * another's turns unless it was set up to. */
export function memoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ON_VALUES.includes((env[MEMORY_ENV] ?? "").toLowerCase());
}

/** Whether the MCP server offers the platform's own API routes as tools the
 * model calls itself (CX_API_TOOLS, default off): `table_card`, `validate`
 * and `cite`. On, `sql` hands back rows alone - no card in its text, no
 * verdict on its result - so the model reads the table's shape, checks a
 * result against the question, and checks its answer's citations by
 * choosing to, the way a caller driving its own retrieval against the
 * platform would. Off by default: the card and the verdict ride inside
 * `sql`, because a check the model may call is a check it often declines. */
export function apiToolsEnabled(): boolean {
  return ON_VALUES.includes((process.env.CX_API_TOOLS ?? "").toLowerCase());
}

/** Whether the MCP server offers no tool that writes (CX_READ_ONLY, default
 * off): `hydrate` and `hydrate_cancel` are then neither registered nor named
 * in the instructions. The shape of a server shared through one URL with no
 * sign-in - a public connector over public data - where a write would be
 * anyone's. The `--read-only` flag of `cx mcp` sets the same thing. */
export function readOnlyEnabled(): boolean {
  return ON_VALUES.includes((process.env.CX_READ_ONLY ?? "").toLowerCase());
}

/** How much of the account a server with a platform reaches
 * (CX_ACCOUNT_DATA):
 * - `account` (the default): every database the key may see, through the
 *   `tables` and `hydrate` tools and the `database` argument of the query
 *   tools.
 * - `database`: its own database only - every table in it, joins between
 *   them - and none of the account's other databases.
 * - `table`: the one table it was started for (CX_TABLE, or the code
 *   index's) and nothing else of its database: the other tables are not
 *   described, `join_keys` is not offered, and a `sql` statement that names
 *   one, bare or qualified (`hr.payroll`, `"public"."payroll"`), is refused.
 *   The database's tables are listed for every statement, so a table made a
 *   moment ago is refused too.
 * Whatever the key could see beyond that, the server does not reach. */
export type AccountDataScope = "account" | "database" | "table";

/** The scope CX_ACCOUNT_DATA names. `1`/`true`/`yes`/`on` read as `account`
 * and `0`/`false`/`no`/`off` as `database`, the switch's first two states.
 * Any other value stops the server at startup rather than serving more than
 * was meant. */
export function accountDataScope(env: NodeJS.ProcessEnv = process.env): AccountDataScope {
  const value = (env.CX_ACCOUNT_DATA ?? "").trim().toLowerCase();
  if (value === "" || value === "account" || value === "on" || ON_VALUES.includes(value)) return "account";
  if (value === "database" || value === "off" || OFF_VALUES.includes(value)) return "database";
  if (value === "table") return "table";
  throw new Error(`CX_ACCOUNT_DATA=${value} is not a scope: account, database or table`);
}

/** Hosted tables beside the primary that `sql` may join (CX_SIBLING_TABLES,
 * comma-separated, default none). Named, the server reads each one's schema
 * at startup and puts it in the sql tool's text with the primary's, and
 * every sql statement runs on the platform, where a JOIN across them is one
 * call - the local index holds the primary table alone. Built 2026-09-24
 * for a demo corpus of code, issues and test logs (the owner: "cross corpus
 * questions that would need joins to work well so we can show a competitive
 * advantage"). */
export function siblingTables(): string[] {
  return (process.env.CX_SIBLING_TABLES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
}

/** What the model is told about the siblings beyond their columns - the
 * keys that join them, in the deployment's words (CX_SIBLING_NOTES). The
 * schema says what the columns are; only the corpus knows which ones match. */
export function siblingNotes(): string {
  return (process.env.CX_SIBLING_NOTES ?? "").trim();
}
/** The variable that gives a run the platform's web page reads. */
const WEB_FETCH_ENV = "CX_WEB_FETCH";

/** Whether the MCP server offers `web_fetch` (CX_WEB_FETCH, default off): the
 * platform reads a web page a search named - a published series the database
 * does not hold - and hands back its text. On where the deployment gives a
 * run the web; the read itself runs on the platform, which reads only the
 * public internet. */
export function webFetchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return ON_VALUES.includes((env[WEB_FETCH_ENV] ?? "").toLowerCase());
}

/** The card tiers the platform serves, the lean one first: the card every
 * swept table has, and the one a missing richer card falls back to. */
export const CARD_TIERS = ["lean", "enriched"] as const;
export type CardTierName = (typeof CARD_TIERS)[number];
export const LEAN_CARD_TIER: CardTierName = CARD_TIERS[0];
/** The tier the outer model's `sql` text folds in when nothing says
 * otherwise: the enriched card, or the lean one where a table has no
 * enriched card yet (fetchCard). The owner, 2026-10-01, on the measurement
 * at CARD_TIER in the MCP server: "lean card for inner loop and enriched
 * card for outer loop". */
export const DEFAULT_CARD_TIER: CardTierName = CARD_TIERS[1];

/** The card tier the `sql` text folds in (CX_CARD_TIER, default enriched):
 * the enriched card - the lean one plus the model-written semantic layer,
 * the dataset's description and each column's meaning, synonyms and format
 * - or the lean card alone: schema, statistics, samples and the decoded
 * codes. A name that is not a tier folds in the default, and `onNote` hears
 * why. */
export function configuredCardTier(onNote?: (line: string) => void): CardTierName {
  const name = (process.env.CX_CARD_TIER ?? "").trim();
  if (name === "") return DEFAULT_CARD_TIER;
  const tier = CARD_TIERS.find((t) => t === name);
  if (tier) return tier;
  onNote?.(`CX_CARD_TIER=${name} is not a card tier (${CARD_TIERS.join("|")}); folding in the ${DEFAULT_CARD_TIER} card`);
  return DEFAULT_CARD_TIER;
}

/** The table this client builds when nothing overrides the name: the one
 * table a process owns. A process whose `CX_TABLE` names anything else is a
 * search-only process over a table something else loaded (see TABLE), and
 * the MCP server refuses to build or sync against it on its own. */
export const DEFAULT_TABLE = "chunks";

/** The one table every tool reads. Stable across index stages: the staged
 * (keyword-only) build and the final (hybrid) build use the same name, so
 * SQL written against `chunks` keeps working as vectors arrive.
 *
 * `CX_TABLE` overrides it, which is how a second corpus is reached on a
 * database that already holds one. A hydrate job loaded the OpenSearch
 * checkout into `chunks_opensearch` on the same database as the infino
 * corpus, because a second DATABASE needs provisioning this key cannot do;
 * the table name is therefore the only thing that distinguishes them. Every
 * reader derives from this constant — including the tool text, which
 * interpolates it rather than writing "chunks" — so the override reaches the
 * SQL examples the model is shown as well as the queries the client runs.
 *
 * Unset it and nothing changes. Set it and remember that `cx index` DROPS and
 * recreates whatever it names, so it belongs on a search-only process: the
 * MCP server never auto-builds or auto-syncs a table the override names, only
 * an explicit `cx index` does. */
export const TABLE = process.env.CX_TABLE?.trim() || DEFAULT_TABLE;

/** The table CX_TABLE names, or null when it names none. Over a local
 * database (CX_LOCAL_DB) a table is picked from the database's own when it
 * names none (mcp/server.ts, `localPrimaryTable`): the default `chunks` is
 * this client's code index, which such a database does not hold. */
export const NAMED_TABLE = process.env.CX_TABLE?.trim() || null;

/** The variable naming a local database for the MCP server to serve
 * (core/local-db.ts): a folder holding an Infino database that another
 * process writes - such as an agent's memory plugin, under its profile's
 * home - whose tables find, search, sql and read then run over on this
 * machine, with no account and no --db. CX_TABLE names the table the doors
 * read when a call names none; unset, `memory` when the database holds it,
 * else its first table (NAMED_TABLE). */
export const LOCAL_DB_ENV = "CX_LOCAL_DB";

/** The local database CX_LOCAL_DB names, as an absolute path, or null when
 * it names none. */
export function localDatabasePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[LOCAL_DB_ENV]?.trim();
  return raw ? resolve(raw) : null;
}

/** Manifest file inside the index dir - the product's own record of what the
 * local index holds (the engine ignores foreign files in its catalog root). */
export const MANIFEST_NAME = "codecontext.json";

/** The platform table's manifest, beside the local one in the same index
 * dir: what the chunks table on the configured database holds, as loaded
 * from this machine. Two files because the two tables share nothing but the
 * directory - a local rebuild must not read as a platform reload. */
export const PLATFORM_MANIFEST_NAME = "platform.json";

/** Resolve the repo root a command operates on. */
export function resolveRoot(path?: string): string {
  return resolve(path ?? process.env.CX_ROOT ?? process.cwd());
}

/** Index directory for a repo root (override with CX_INDEX_DIR). */
export function indexDir(root: string): string {
  return process.env.CX_INDEX_DIR ?? join(root, INDEX_DIR_NAME);
}

export interface IndexCaps {
  /** Max indexable files per repo. */
  maxFiles: number;
  /** Max size of a single file, in bytes. */
  maxFileBytes: number;
}

/** The file cap is not a memory bound - chunks spool to an on-disk NDJSON
 * spill and vectors to a packed-f32 one, so no stage holds the tree at once.
 * It is a stop on the wrong target: an `index` aimed at a home directory or at
 * `/` would otherwise read and embed everything it can reach, for hours, and
 * only say so afterwards. Half a million files is past any repository and past
 * a laptop's own code, logs and docs, so a corpus somebody meant to index goes
 * in whole - and a tree that does reach the cap now says so on every build and
 * every sync, with the number to raise. */
export const DEFAULT_CAPS: IndexCaps = {
  maxFiles: Number(process.env.CX_MAX_FILES ?? 500_000),
  maxFileBytes: Number(process.env.CX_MAX_FILE_BYTES ?? 1024 * 1024),
};

/** Rows per engine append - each append is one atomic commit, so the table
 * becomes searchable as soon as the first batch lands. */
export const APPEND_BATCH = 512;

/** The fewest chunks a write to a platform-embedded table sends by one load
 * job rather than by appends (CX_LOAD_JOB_MIN_CHUNKS). An append answers at
 * once and embeds about 18 rows a second (APPEND_BATCH rows took about 27 s
 * each); a load job takes about 30 s before it starts, then embeds about 75
 * rows a second across the platform's hosts. They cross at about 700 chunks:
 * below that a write is appended, from that up it is loaded (measured on the
 * platform, 2026-11-16: 9,281 chunks appended in 8 min 34 s, loaded in
 * 124 s; 5 rows appended in 0.6 s, loaded in 35 s). */
export const DEFAULT_LOAD_JOB_MIN_CHUNKS = 700;

export function loadJobMinChunks(): number {
  const n = Number(process.env.CX_LOAD_JOB_MIN_CHUNKS);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LOAD_JOB_MIN_CHUNKS;
}

/** Chunks embedded per model call. */
export const EMBED_BATCH = 32;

/** Character cap on the text handed to the embedding model per chunk. The
 * model truncates to its token window anyway (256 tokens for the default
 * MiniLM), so anything past a few thousand characters never influences the
 * vector - but it DOES size the tokenizer/ONNX arenas. Capping here bounds
 * arena growth on pathological inputs (minified bundles, single-line data
 * files) without changing retrieval. */
export const EMBED_MAX_CHARS = Number(process.env.CX_EMBED_MAX_CHARS ?? 8000);

/** Default number of search hits. Configurable per call (the `k` tool param /
 * CLI `-k`) and via CX_SEARCH_K for config/CI-level defaults. */
export const DEFAULT_SEARCH_K = Number(process.env.CX_SEARCH_K ?? 10);

/** Hard cap on matching lines in one `find` result. At roughly fifty tokens
 * per returned line (path, line number, text) this is about 25k tokens: a
 * large tool result, but one a session survives, where an unbounded find of
 * a ubiquitous term could return a hundred thousand lines. A cut list still
 * carries the full total and the per-file counts. */
export const MAX_FIND_LIMIT = 500;

/** Default number of matching lines `find` returns when the caller passes no
 * limit: the cap itself, so the cut only ever lands on a flood, never on a
 * real answer (the largest measured lookup needed about 300 lines). The
 * result's `total` and `byFile` are complete either way. Configurable per call
 * (the `limit` tool param / CLI `--limit`) and via CX_FIND_LIMIT. */
export const DEFAULT_FIND_LIMIT = Number(process.env.CX_FIND_LIMIT ?? MAX_FIND_LIMIT);
