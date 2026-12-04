// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The dedicated MCP server: three tools over the local code index, and two
// more over the same index's platform copy when a database is configured.
//
//   find     - the grep door: every line containing an exact string, cited
//              path:line - complete and unranked
//   search   - find code: exact terms AND meaning in one ranked pass
//   sql      - the power door: relevance-ranked aggregation over the search
//              table functions (bm25_search / hybrid_search + GROUP BY)
//   read     - the numbered lines of the files the others named - or, over
//              a hosted table of documents, of its documents - several at once
//
// Each tool is a different question: where does this exact text occur, what
// is most relevant to this, how much of what is where, what do the rows say.
// Freshness is not a tool: the first query on an unindexed
// repo builds the index (both places, with --db), and every query re-syncs
// it against the working tree (auto-sync, below). A reindex tool used to be
// one more; measured, no Sonnet run ever called it and Haiku called it where
// it hurt, and every tool in the list is prompt text on every turn.
// `cx index --full` is the forced rebuild.
// No near-duplicate retrieval tools - those worsen the agent's tool
// selection - so find is unranked and complete where search is ranked and
// top-k, and hybrid search's keyword half already ranks exact identifiers.
// Every sentence in the descriptions below is paid for on every turn and
// was measured to steer selection: change them with a measurement, not by
// taste. The harness lives with the demo it also drives, not here.
// Results carry took_ms - server-side time for the call (query embedding
// included where one happens; no transport).
//
// With a platform database the hosted chunks table is the index `search`
// reads, and a `sql` statement that embeds a query (a `{{q}}` placeholder -
// a vector function's) runs on the platform: the platform embeds it with
// the table's own model, and the local side is lexical - `find`, plain SQL.
// No call asks the platform what it is about to run against, so a local
// tool never waits on the platform.
//
// This server is code search only. The tools over an Infino account's data
// and over a local Infino database are the Infino MCP server's
// (`@infino-ai/mcp-server`); a server started with one of the settings that
// chose them stops at startup and says where they went (core/moved.ts).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
import { connect } from "@infino-ai/infino";
import {
  indexDir,
  resolveRoot,
  TABLE,
  DEFAULT_TABLE,
  DEFAULT_CAPS,
  DEFAULT_SEARCH_K,
  DEFAULT_FIND_LIMIT,
  MAX_FIND_LIMIT,
  hostedTarget,
  hostedAccount,
  hostedLabel,
  hostedAnalyzer,
  embedProvider,
  autoIndexEnabled as autoIndexSetting,
  autoSyncEnabled as autoSyncSetting,
  platformReadOnly,
  apiToolsEnabled,
  memoryEnabled,
} from "../core/config.js";
import { MEMORY_RECALL_TIMEOUT_MS, recallMemory, type Recalled } from "../core/memory.js";
import { checkRemovedSettings, removedTableRefusal } from "../core/moved.js";
import { keyFilePath, readStoredAccount } from "../core/keystore.js";
import { accountFeatures, createDatabase } from "../core/account-api.js";
import { readManifest, readPlatformManifest, type Manifest } from "../core/manifest.js";

/** The one refusal whose fix is a person rather than a retry: the account has
 * nothing left to spend. It names the account to add the card to - this same
 * one, not a new sign-up - where to do it, and what keeps working meanwhile,
 * because the three local tools are unaffected and a model told only "402"
 * concludes the whole server is down and stops using any of them. */
export function outOfCreditSteps(): string {
  const where = readStoredAccount()?.consoleUrl ?? "the Infino console";
  return (
    `this Infino account has no credit left. find, sql and read keep working - they run on the ` +
    `local index and cost nothing - but search needs a balance. To restore it, the ` +
    `account's owner adds their billing details and a card to this same account at ${where} ` +
    `(the key on this machine keeps working and nothing needs reinstalling), then retries`
  );
}

/** The platform a first sign-in asks for a free account, when the deployment
 * that installed this server named one (the plugin's MCP entry carries it).
 * Nothing in the source names a host: which platform a published client
 * signs people up to is a release decision (see `install`). */
const PLATFORM_URL_ENV = "CX_PLATFORM_URL";

/** What a server with no account says, in its instructions and on the calls
 * that need one: which tools are off, which are on, and the one command that
 * turns the rest on - run by the person, in a terminal. Said that way on
 * purpose. The step creates an account and agrees to file contents leaving
 * the machine, and the agent must never be the one who agrees (the rule is
 * core/consent.ts's): so the model is told whose command it is and told not
 * to run it, and the command asks the person itself before it does anything.
 * No key is ever typed into a conversation. */
export function noAccountSteps(): string {
  const platform = process.env[PLATFORM_URL_ENV]?.trim() || "<the platform's URL>";
  return (
    "search is off on this server: this machine has no Infino account, or has not agreed to uploads. " +
    "find, sql and read run on the local index and need nothing. To turn search on, the person - not " +
    `you - runs once, in a terminal: \`npx -y @infino-ai/code-context login --platform ${platform}\`. It asks ` +
    "them first, creates a free account (no email, no card), stores its key on this machine, and every " +
    "directory they open after that has search too once the session restarts. Do not run that command " +
    "yourself, and never ask for or paste a key"
  );
}

/** A key the platform would not accept. Names the file, because a machine can
 * hold a key for a different platform than the one this server points at. */
export function keyRefusedSteps(): string {
  return (
    `the Infino key this server is using was refused - expired, revoked, or issued by a different ` +
    `platform than the one configured. Run \`cx login\` to store a new one (it goes in ` +
    `${keyFilePath()}, mode 600). find, search and sql are unaffected`
  );
}

/** What to tell the model - and through it the person reading - when the
 * platform refused a call for a reason no rephrasing will fix. Three of those
 * matter and they have three unrelated fixes, so they get three sentences
 * rather than one status code:
 *
 * - capacity (429): a wait. The client already backed off inside the call's
 *   own budget, so a later call is all that is left.
 * - an empty balance (402): a person adding a payment method - the one fix
 *   not available to the agent at all, so it spells out the steps.
 * - a refused key (401): a sign-in, naming the command that does it.
 *
 * Anything else keeps the server's own words, already in the message. */
export function refusalHint(err: unknown): string {
  if (!(err instanceof HostedError)) return "";
  if (err.atCapacity) return " - the platform is at capacity right now; ask again in a moment";
  if (err.paymentRequired) return ` - ${outOfCreditSteps()}`;
  if (err.unauthenticated) return ` - ${keyRefusedSteps()}`;
  return "";
}

import { hostedDbFor, localDb, newHostedMemo, platformLabel, platformTableReady, type IndexHandle } from "../core/context.js";
import { builtByEarlierVersion } from "../core/analyzer.js";
import { budgetSqlRows, foldValidationFacts, rankRows, sqlBudgetHint } from "../core/facts.js";
import { HostedError, type HostedDb, type HostedOptions, type PromptCards, type ReadChecks, type RowRecord } from "../core/hosted.js";
import {
  analyzerOf,
  find,
  overPool,
  overPoolNote,
  searchHosted,
  runSql,
  runSqlRows,
  embedsAQuery,
  guardSql,
  jsonify,
  normalizeQueryPlaceholders,
  numberRowLines,
  partialIndex,
  readFiles,
  readHits,
  readNextCalls,
  readRanges,
  READ_LINES_CAP,
  READ_PATHS_MAX,
  withoutComments,
  callTelemetry,
  hostedTelemetry,
  type CallTelemetry,
  CONTENT_COLUMN,
  MAX_FIND_CONTEXT,
  MAX_FIND_PAGES,
  AUTO_CHUNK_CONTEXT,
} from "../core/searcher.js";
import { renderFind } from "../core/find-text.js";
import {
  newSession,
  receiptEnabled,
  findEntry,
  readEntry,
  searchEntry,
  sqlEntry,
  withCalls,
  withMemoryTokens,
  formatReceipt,
  recordUsage,
} from "../core/usage.js";
import { expandAcrossGraph, newExpansionMemory, type GraphExpansion, type Searched } from "../core/graph-expand.js";
import { topKAggregateRefusal } from "../core/topk-aggregate.js";
import {
  indexRepoStaged,
  syncRepo,
  syncInProgress,
  type IndexOptions,
  type SyncOutcome,
  type IndexStats,
  type StagedIndexRun,
} from "../core/indexer.js";
import { otherHolder, tryLockIndex, type IndexLock, type LockAttempt } from "../core/index-lock.js";
import {
  createEmbedder,
  createIndexingEmbedder,
  embedderInfo,
  platformEmbedderInfo,
  type Embedder,
} from "../core/embedder.js";
import { RepoRegistry, type RepoCtx } from "./repos.js";
import { ensureIndexed, type EnsureResult } from "./ensure.js";
import { SEARCH_RULE_SENTENCE, TASK_CHECKLIST_SENTENCE } from "./wording.js";

export { SEARCH_RULE_SENTENCE, TASK_CHECKLIST_SENTENCE } from "./wording.js";

/** The `sql` tool's description, named because every clause of it is there
 * for a reason an edit that reads better can undo. Five of its clauses are
 * load-bearing in that sense and `test/tool-text.test.ts` asserts each one,
 * each assertion shown to fail when its clause is rewritten: hybrid named
 * before bm25 (a function named second is rarely the one a model uses); the
 * placeholder marked as the caller's to fill (otherwise a model copies it
 * literally); the total named `ranked_lines` and reported as ranked, since
 * fusion unions the keyword and meaning arms so a row can place in the top k
 * without holding the terms; the pair that says a path filter narrows a
 * search but is never the topic - otherwise an aggregation tends to be a
 * directory guess measuring file lengths; and the scan clause naming every
 * predicate rather than ILIKE alone. */
/** The card tier folded into the `sql` description on a platform database:
 * the enriched card, and the lean one where the code table has no enriched
 * card (`codeCard`). */
const CARD_TIER = "enriched";
/** The tier every swept table has a card at. */
const LEAN_CARD_TIER = "lean";
/** The platform's answer for a table with no card at the tier asked for. */
const HTTP_NOT_FOUND = 404;

/** The code table's stored card at `CARD_TIER`, or the lean one where the
 * optimizer has written no card at that tier yet. `onNote` hears the
 * fallback. Only "no card at that tier" falls back: any other failure - a
 * database still starting, a refused key - would fail the lean read the
 * same way, so it rejects at once rather than ask twice (a cold start must
 * not hold the session's startup for a second attempt). Rejects as the lean
 * read does when there is no card at all. */
export async function codeCard(hosted: Pick<HostedDb, "tableCard">, table: string, onNote?: (line: string) => void): Promise<RowRecord> {
  try {
    return await hosted.tableCard(table, CARD_TIER);
  } catch (err) {
    if (!(err instanceof HostedError && err.status === HTTP_NOT_FOUND)) throw err;
    onNote?.(`no ${CARD_TIER} card for ${table} (${err.message}); folding in the ${LEAN_CARD_TIER} card`);
    return hosted.tableCard(table, LEAN_CARD_TIER);
  }
}

/** A keyword search called in a statement: its terms are words the
 * platform's graph searches its facts by. */
const KEYWORD_SEARCH_CALL = /\b(?:hybrid|bm25)_search\s*\(/i;

/** Every tool here reads the index; none writes. Said out loud because a
 * caller that runs a message's tool calls concurrently only when each one is
 * read-only - Claude Code does exactly that - otherwise runs them one at a
 * time. Without this, platform calls issued together run one after another
 * - the wait is the sum rather than the slowest - so every sentence below
 * that asks for calls side by side would be a promise the client cannot
 * keep. */
const READ_ONLY = { readOnlyHint: true } as const;

/** The largest `read` result, in bytes as sent, that Claude Code shows the
 * model inline. Past its limit it writes the result to a file and the model
 * sees only a preview (`<persisted-output>`): a read of 60,000 characters,
 * escaped and encoded, goes out as some 64 KB and lands in a file, while
 * one just under 50,000 comes back whole. */
export const READ_INLINE_MAX_BYTES = 49_000;

/** The bytes a `read` result's numbered lines may take as sent, JSON-escaped
 * and UTF-8 encoded, before each path's share (`readBudget`):
 * READ_INLINE_MAX_BYTES less room for what every result carries besides -
 * `index`, `took_ms`, the usage line. Counted as sent rather than as text,
 * since escaping inflates it. */
export const READ_BUDGET_BYTES = 45_000;

/** What one file of a `read` result carries besides its lines and its path,
 * as sent: its span and total, its `more`, the note on a file the budget
 * left out, and its entry in `next` - about 300 bytes of pretty JSON, with
 * room over. */
const READ_FILE_FIELDS_BYTES = 320;

/** The bytes the numbered lines of a read of `paths` may take: the budget
 * less each path's share - its fields, and the path itself twice, in its file
 * and in `next` - so a read naming sixteen long paths stays under
 * READ_INLINE_MAX_BYTES as one naming two does. */
export function readBudget(paths: readonly string[]): number {
  return paths.reduce((left, path) => left - READ_FILE_FIELDS_BYTES - 2 * Buffer.byteLength(JSON.stringify(path)), READ_BUDGET_BYTES);
}

/** A value sent as the JSON text of itself, read as the value: `"[559, 592]"`
 * as the list, `"12"` as the number. Anything else passes through for the
 * schema to judge. */
function jsonOrAsIs(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

/** A line number or a list of them, for read's from and to. A list sent as
 * its JSON text - `from: "[559, 592, 623]"`, which smaller models send - is
 * read as the list: a schema that refused it would cost the call a turn. */
export const lineOrLines = z.preprocess(jsonOrAsIs, z.union([z.number().int().positive(), z.array(z.number().int().positive()).min(1)]));

/** How long `sql` waits for the platform's verdict on its rows before
 * returning them without one. Short on purpose: the rows are the answer and
 * the verdict is advice about them, so a platform that is slow or down must
 * cost the caller a few seconds at most, never the answer.
 *
 * Measured the other way first. The verdict went through the client's normal
 * path, which reads a 503 as a cold start and retries for its whole budget
 * (two minutes by default). On 2026-09-11 the worker's S3 credential expired
 * mid-demo, every hosted call went 503, and a LOCAL `sql` - rows already in
 * hand - sat for 116 s waiting on a best-effort check. That is a regression
 * against the tool as it was, and a platform outage must not become one. */
const VERDICT_TIMEOUT_MS = 3_000;
/** What a reranked `sql` result that left rows out says beside the count:
 * how to get every row instead. The platform keeps a statement's own order,
 * and returns every row, when it groups or orders by anything but a
 * search's score. */
const OVER_POOL_SQL_HINT = "A statement with its own GROUP BY, or an ORDER BY on anything but a search's score, is not reranked and returns every row it finds";
/** The budget one graph expansion has: it adds to a result already in
 * hand, so it never holds that result longer than this. */
const GRAPH_TIMEOUT_MS = 5_000;
/** How long expansion pauses after a failure that may pass (a timeout, a
 * 429, a 5xx) before it is tried again. */
const GRAPH_BACKOFF_MS = 60_000;
/** The answers that say the graph is not there for this account or
 * deployment, and will not be within a session. */
const GRAPH_LASTING_STATUSES = new Set([401, 403, 404, 501]);
/** What a result carries from the graph - `connected`, or `graph` saying
 * why there is none - and the metered call behind it, for the receipt. */
type GraphResult = { section: { connected: GraphExpansion } | { graph: string } | Record<string, never>; call?: CallTelemetry };
const NO_GRAPH_RESULT: GraphResult = { section: {} };
/** How long the startup waits on the account's features before reading it
 * as an account without the agent routes. */
const ACCOUNT_FEATURES_TIMEOUT_MS = 3_000;

/** What `sql` says about its verdict when a platform is there to give one.
 * It names the parameter and the field, and says what the verdict is NOT,
 * because the one misreading that costs an answer is taking "valid" for
 * "correct". Absent without a platform: there is then no 'validation' field,
 * and a description promising one would be wrong.
 *
 * `sql` ONLY. It rode on search and find too and was measured worse: blind
 * pairwise over 16 questions (lean-0559 against validate-1305, 2026-09-11),
 * the arm with the verdict lost 8-6-2 overall, and the split was exactly the
 * tool split - every aggregation question used sql alone and won 6-3-1,
 * every comprehension question used search/find alone and lost 0-5-1, with
 * unsupported claims rising 10 to 29 on that half. The anchor check is a
 * poor judge of a ranked search: a conceptual question's anchors are
 * capitalized words and identifiers that often do not appear literally in
 * rows that are genuinely relevant, so it refused good retrievals and sent
 * the model querying again (calls 37 to 48, tokens +25%) for longer answers
 * carrying more unsupported claims. The checks that CAN fire on a search are
 * the ones it does not need: a search result is never an aggregate, and no
 * rows is already plain. Keep it where the statement's shape is real. */
const VALIDATION_NOTE =
  " Pass the question you are answering as 'question' and the result carries 'validation': " +
  "whether these rows would be accepted as answering it - no rows, an aggregate of zeros, or rows " +
  "naming nothing the question named are refused, with the reason. A refusal names the question's " +
  "terms that occur nowhere in the index ('absent': no query will find them, so do not search for " +
  "them again) and the ones that do (query for those), and carries a 'suggestion' statement when " +
  "the one that ran should be rewritten. Query again on a refusal rather than answering from it. " +
  "Valid means the result answers the question's terms, not that it is correct. " +
  // The two columns the platform adds to a ranked aggregate's rows, named
  // here so the model expects them and reads them as what they are. The
  // measured failure they answer is in core/facts.ts.
  "On a ranking grouped by path, every row also carries file_lines, the file's whole length, and " +
  "term_lines, how many of its lines hold each search term: a ranked total is a share of file_lines, " +
  "never the file's size, and a file whose term_lines are all zero was ranked by meaning alone, so " +
  "say so or leave it out rather than renumber the rest.";

/** What introduces the code table's card in the `sql` description. Stated as
 * the table's own shape, because that is what it is: the optimizer computed
 * it from the table after optimizing it, so the distinct counts and ranges
 * are the table's, not an estimate. */
const NARROW_CARD_PREAMBLE =
  ` The table's own measured shape, computed from it - use it to choose columns and write the ` +
  `statement without discovering the shape first:\n`;

/** The `question` a search or a find takes: with it the platform's grader
 * orders the hits for the question before they come back - the triage pass
 * the platform's own retrieval loop ranks its results by - over a hosted table. */
export const RERANK_QUESTION_PARAM =
  "The question you are answering, in the words it was asked. With it, over a hosted table, the " +
  "platform's grader orders the hits for that question - a search takes a wider pool and returns the " +
  "k it puts first - before they come back.";

/** Three rules the platform's retrieval loop writes its statements under,
 * given to the caller too, because both write statements over the same
 * tables. The first two are the loop's words, word for word.
 *
 * A question about some of the rows is answered over those rows alone:
 * "which centuries come up in village articles" was once answered by a
 * count over every article. */
export const KEEP_CONDITIONS_SENTENCE =
  "Keep every condition the question names in the statement: a question about some of the rows (the village " +
  "articles, one project's files) is answered over those rows alone, never over the whole table. ";
/** "Related to" in a question is a join or a question of meaning (the owner,
 * 2026-09-30), so the statement ranks by meaning. Said only where the table
 * has a vector to rank by. */
export const RELATED_TO_SENTENCE =
  "A question asking what is related to something is a join or a question of meaning: include hybrid_search or " +
  "vector_search in the statement or the search. ";
/** A question asking how many is answered with the counts: asked which
 * threats to species come up most, the Infino arm's answer had no numbers,
 * where the index-only and Snowflake arms gave a count per threat
 * (2026-09-30). The loop's sentence is about its statement; this one is
 * about the caller's statement and its answer. */
export const COUNTS_IN_THE_ANSWER =
  "A question that asks how many (a count, a total, which have the most) is answered with the aggregated values " +
  "themselves: a statement that returns each count beside the column naming its group, and an answer that states them.";

/** The instructions with `TASK_CHECKLIST_SENTENCE` after them, whatever the
 * table: a habit of finishing a task, not of reading any one shape. */
export function withTaskChecklist(instructions: string): string {
  return `${instructions}\n${TASK_CHECKLIST_SENTENCE}`;
}

/** The whole question in one statement. Asked which sources a set of
 * articles cites most and which subjects cite them, a caller left alone
 * writes a statement per source, slowly, and gets the counts wrong; one
 * statement - a UNION ALL of one token_match per source, grouped by subject
 * and ranked per source with ROW_NUMBER() - answers both parts at once.
 * Worded with no search function's name, since a table with no full-text
 * column is told none. The platform's own loop carries the same sentence. */
export const ONE_STATEMENT_SENTENCE =
  "Put as much of the question as you can into one statement: WITH, UNION ALL, joins, CASE, GROUP BY and window " +
  "functions such as ROW_NUMBER() OVER (PARTITION BY ...) compose in one, so a question in several parts - several " +
  "things each counted, the top rows of each group, a count beside the rows it counts - is one statement, never a " +
  "query per part. ";
/** Several terms counted in one statement, over a table that can match
 * words: one token_match per term, so a row holding two counts for both. The
 * run above grouped by regexp_match over a pattern of alternatives, which
 * reads the first match alone (ROWS_REGEX_SENTENCE), and counted each article
 * for the first outlet it named: 13,216 for the New York Times where one
 * count per outlet gives 23,719. Run on the platform before it was written
 * here. The platform's own loop carries the same sentence. */
export function severalTermsSentence(table: string, column: string): string {
  return (
    `Several terms counted at once are one token_match per term, side by side in a UNION ALL - SELECT 'a' AS term, ` +
    `COUNT(*) AS n FROM token_match('${table}','${column}','a','and') UNION ALL SELECT 'b', COUNT(*) FROM ` +
    `token_match('${table}','${column}','b','and') - so a row holding two of them counts for both. `
  );
}

/** A `card` TOOL was built and measured first and is deliberately not here.
 * Registered, offered and working, it was simply not called: asked a real
 * aggregation question the model went straight to `sql` (2026-09-11), which
 * is the failure the note on `SQL_DESCRIPTION` below already records for a
 * tool named second. The reason is visible in that description - it already
 * names every column, so from the model's side a card tool adds nothing it
 * can see it needs, while what the card actually adds is the statistics. A
 * fact that cannot be declined has to be in the text, not behind a call. */
/** The first sentence of the sql text: what the statement runs over. */
export const SQL_DESCRIPTION_OPENING =
  "Read-only SQL, one SELECT or WITH, over " +
  `${TABLE}(path, start_line, end_line, lang, symbol, content[, embedding]) - lang is the ` +
  "file extension, e.g. 'rs' - for counts, rankings, and GROUP BY across the whole repo. ";

export const SQL_DESCRIPTION =
  SQL_DESCRIPTION_OPENING +
  "The search functions are table-valued: a ranked search is a relation, so WHERE, GROUP BY, " +
  "ORDER BY and joins compose with it in one pass, and one query replaces the several round " +
  "trips of searching, then filtering, then counting. Rank through a search relation rather " +
  "than scanning the whole table - with ILIKE, LIKE, regexp_like, or a bare filter on path " +
  "or lang: a scan has no relevance ranking, reads every chunk, and answers 'contains this " +
  "substring' when the question asked which code is about something. " +
  `Rank with hybrid_search('${TABLE}','content','terms','embedding', {{q}}, k) - 'terms' and ` +
  "{{q}} are yours to fill in, not literals to copy - unless you have " +
  "a reason not to: it fuses exact terms with meaning, so it reaches the code whether or not " +
  "the question's words are the code's words, and they rarely are. That covers a concept, a " +
  "subsystem, 'code about X', 'files that do Y' - the shape of almost every ranking question. " +
  RELATED_TO_SENTENCE +
  KEEP_CONDITIONS_SENTENCE +
  ONE_STATEMENT_SENTENCE +
  SEARCH_RULE_SENTENCE +
  `bm25_search('${TABLE}','content','terms', k) is keyword only: reach for it when the topic ` +
  "is itself a literal string you know appears in the source and you want counts a reader can " +
  `check as occurrences. vector_search('${TABLE}','embedding', {{q}}, k) is meaning alone - for a ` +
  "question whose words will not be the code's words: SELECT path, start_line, content FROM " +
  `vector_search('${TABLE}','embedding', {{q}}, 20). token_match('${TABLE}','content','the terms','and') is ` +
  "every row holding every WORD given, unranked and complete - a count a reader can check: " +
  `SELECT count(*) FROM token_match('${TABLE}','content','<the words>','and'). Its unit is the word: ` +
  "in_bulk is the two words in and bulk, and 122 Django files hold both where 30 hold the identifier. " +
  "An identifier, an error text, an exact phrase is find's, never token_match's. " +
  severalTermsSentence(TABLE, CONTENT_COLUMN) +
  `exact_match('${TABLE}','content','value') is the rows whose whole value equals the string - a lookup on ` +
  "a short indexed column, never on content. " +
  "The {{name}} placeholders are filled server-side from the embed " +
  "map, so they cost you nothing but the name. " +
  // The whole question as one statement, each clause one job - count,
  // group, join, filter, keyword search, semantic search - in place of a
  // ranking example that showed the aggregate alone. Run on the platform
  // before it was written here; the platform's own loop carries the same
  // shape in its table's names.
  "The whole question as one statement, each clause one job - filter, keyword and meaning search, " +
  "group, count - with your own words in place of the example's: SELECT path, SUM(end_line - start_line + 1) " +
  `AS ranked_lines, COUNT(*) AS chunks FROM hybrid_search('${TABLE}','content','merge small superfiles','embedding', {{q}}, 300) WHERE ` +
  "path LIKE 'src/%' AND lang = 'rs' GROUP BY path ORDER BY ranked_lines DESC LIMIT 15, with embed " +
  '{"q":"how small superfiles are merged into larger ones"}: the terms are the keyword job and the {{q}} ' +
  "text the meaning job, the WHERE the filter, the GROUP BY with its aggregates the which and the how many; " +
  `a second table joins into the same statement (FROM ... AS ${TABLE} JOIN <other> ON <its keys>) where the ` +
  "database has one - one call, not a search, then a filter, then a count. Where the topic is a literal " +
  "string you want counted as occurrences, the same shape over " +
  `bm25_search('${TABLE}','content','compaction', 300) instead - every row then holds the word, ` +
  "so a reader can check it. " +
  "What such a total means: a search relation holds only the top k chunks of that query, so a " +
  "SUM or COUNT over it is the lines or chunks that ranked within the top k - a share of the " +
  "file about the topic - and never the file's length or the repository's count; report it as " +
  "'lines ranked in the top 300 for <topic>', and expect files outside the top k, including " +
  "large ones, to be missing from it. A question with no topic in it - a file's length, the " +
  `largest files, a count over the whole repository - comes from ${TABLE} with no search ` +
  `function: SELECT path, MAX(end_line) AS lines FROM ${TABLE} WHERE lang IN ('rs','ts','py') ` +
  "GROUP BY path ORDER BY lines DESC. Name the languages you mean, as that example does, on " +
  "any question about code: an unfiltered ranking over a real repository comes back topped by " +
  "generated data - benchmark result JSON, fixtures, vendored blobs - which genuinely are the " +
  "longest files and are never the answer. `lang` is the file extension, so the filter is the " +
  "cheapest way to say 'code, not data', and it works the same inside a ranked search's " +
  "aggregate. A path prefix is not a topic: filtering on WHERE path LIKE 'src/thing/%' and " +
  "measuring lengths answers how big those files are, not which code is about the thing, and " +
  "it guesses the answer from a directory name instead of retrieving it. " +
  // Reading is sql's too, and it has to be said with the statements written
  // out: on the demo's 64-project corpus (2026-09-24) the model ranked the
  // longest test logs with sql and then read them with the shell - wc, grep,
  // awk, cut | sort | uniq -c - because nothing here said how a file or a
  // log is read and shaped in sql. The owner: "we should be more explicit
  // maybe with better examples." Each statement below was run on the
  // platform before it was written here.
  "sql is also how you READ here, and never the shell, Grep or Read - with the search functions doing " +
  `the finding: the lines of a file, SELECT start_line, content FROM ${TABLE} WHERE path = 'src/x.rs' ORDER BY ` +
  "start_line (a stretch: AND start_line BETWEEN 380 AND 440), and whole files the index named with read, " +
  "several in one call; every place a phrase occurs, complete and " +
  `unranked, token_match('${TABLE}', 'content', 'the terms', 'and') - how often, SELECT count(*) FROM ` +
  `token_match('${TABLE}', 'content', 'the terms', 'and') WHERE path LIKE 'x/%'; the lines about something, ` +
  "ranked, bm25_search or hybrid_search as above; what a long file or log is made of, the shell's " +
  "cut | sort | uniq -c, SELECT substr(line, 1, 50) AS head, count(*) AS n FROM (SELECT " +
  `unnest(string_to_array(content, chr(10))) AS line FROM ${TABLE} WHERE path = '...') GROUP BY head ORDER BY n ` +
  "DESC LIMIT 20; the kinds of error in a log, the same unnest over " +
  `bm25_search('${TABLE}', 'content', 'Error Exception', 200) WHERE path = '...', then regexp_replace(line, ` +
  "'^.*?([A-Za-z.]+(Error|Exception)).*$', '\\1') AS kind, count(*) ... GROUP BY kind - the search function " +
  "finds the windows, string functions only shape their lines, and a LIKE or regexp_like scan over the whole " +
  "table is the one form to avoid. Rows are windows that overlap by a few lines, so a per-line count runs a " +
  "little high and the ranking is right; log lines may carry colour codes, so match inside an unnested line " +
  "(LIKE '%FAILED%'), never at its start. " +
  // The dialect, where the model wrote functions it does not have: on the
  // demo (2026-09-24) regexp_extract failed as unknown, regexp_match came
  // back as a list this side cannot render, and the third try was a scan
  // of whole windows past the result budget - then the shell.
  "The dialect is Apache DataFusion: regexp_like, regexp_replace, substr, position, split_part, " +
  "string_to_array with unnest, CASE WHEN; regexp_match returns a list this side cannot show, so shape " +
  "with regexp_replace instead, and there is no regexp_extract. A result past the tool's budget keeps " +
  "every row's keys and places and cuts the text, so select the lines you mean rather than whole windows. " +
  "Select start_line beside content whenever you mean to read or cite the code: a row's text " +
  "comes back with each line's own number in the file when the row carries its start line, and " +
  "unnumbered when it does not, since nothing then places the text. " +
  "The result includes a 'usage' field, a one-line receipt of tokens returned and rows.";

/** Two sentences every model that reads these instructions is told, word for
 * word the ones the hosted retrieval loop's own answer writer is told, so the
 * outer model and the loop cite under one instruction and reach for tools the
 * same way. They ride in the server's instructions, which Claude Code adds to
 * its own system prompt beside the user's; nothing of the user's prompt is
 * replaced. The first is what a citation is: a place copied from a tool
 * result, never remembered. The second is what a sweep is: one call to a
 * tool built for it, not a walk through files by hand. */
export const CITE_EXACTLY =
  "Cite the places your tool results gave you exactly as they gave them - the path and line numbers " +
  "copied, never recalled or adjusted.";
/** Where the place to copy is: every hit carries its own citation as
 * `cite` (`citeOf` in core/searcher.ts). Said beside CITE_EXACTLY wherever
 * hits are described, because a caller told only to copy composed a
 * citation of its own from the hit's fields, and one model's own was a
 * class name with a line that nothing reads as a citation. */
export const CITE_FROM_HIT =
  " Each hit's cite is its place in that form: keep its path exactly as it is there, and narrow " +
  "the numbers to the lines the content numbers.";
export const SWEEP_TO_A_TOOL =
  "Be efficient: prefer few, well-chosen tool calls, and hand a sweep across many files to a tool " +
  "built for it rather than searching by hand.";

/** The most queries one find, search or sql call carries. */
export const BATCH_MAX = 16;

/** Independent calls in one reply. Measured 2026-09-26 on the live demo: a
 * caller issued 25 index calls one per turn, each turn re-sending the whole
 * transcript, where one call with `queries` or several calls side by side
 * would have run them at the same time. The reads it makes after the index
 * has named the files are the same shape. One sentence, shared by the
 * instructions and the three tools' own text. */
export const CALLS_TOGETHER =
  "Independent calls go in one reply, never one per turn: several finds, searches or statements as one " +
  "call with queries, or side by side; and once the index has named the files, read them with read, " +
  "every path in one call, never one Read per file.";

/** The tools' names as a client lists them, not as these instructions write
 * them. The instructions and every tool text say "search", "sql", "find" - the
 * bare names - and Claude Code registers each tool as `mcp__code-context__<name>`;
 * a model that copies the bare name is refused ("No such tool available:
 * sql"), spends the turn, and calls again under the full name. Measured on
 * the demo's Wikipedia runs, 2026-10-03: 4 of some 60 Infino arms in ninety
 * minutes, up to three refusals in one run (the owner: "it should say
 * infino:sql why is it just saying sql"). One sentence at the end of every
 * variant of the instructions (`withListedNames`), since the instructions are
 * fixed before the client has named itself. */
export const CALL_BY_LISTED_NAME =
  "Call each tool by the name your client lists for it - in Claude Code that is mcp__code-context__search, " +
  "mcp__code-context__sql, mcp__code-context__find and so on - never by the bare name written here, which " +
  "the client refuses as no such tool.";

/** The instructions with `CALL_BY_LISTED_NAME` as their last line. */
export function withListedNames(instructions: string): string {
  return `${instructions}\n${CALL_BY_LISTED_NAME}`;
}

/** The order among the tools a model holds beside this server's: the index
 * first. Claude Code's own prompt prefers dedicated file and search tools
 * over shell commands, and Grep and Glob are as dedicated as ours, so
 * nothing the model read ranked them - a code question still went to Bash
 * again and again beside its index calls. One sentence sets the order and names
 * the tools this server actually registers; Read keeps its place, the tool
 * for a hit marked truncated. A rows table has no files behind it and does
 * not carry the sentence. */
/** How a definition is found with an exact-text tool: by the bare name with
 * `defines`, never by a signature the model has composed. Told in find's
 * description, and again in the result when a find for a phrase or a
 * signature comes back empty (`findHint`) - the moment the model would
 * otherwise reach for a regex grep. */
export const FIND_BY_BARE_NAME =
  "Find a definition by its bare name with defines - `refresh(` lists every refresh declared - never by " +
  "a signature you have composed: find matches characters, so a guessed line matches nothing.";

/** The count per project (the first path segment) or per file, as one sql
 * statement over the unranked complete match: what a model otherwise writes
 * as `rg | awk | sort | uniq -c` in the shell (the demo, 2026-09-27: "how
 * does each project cache..." went to a five-stage pipeline for exactly this
 * table). Told in find's description and again on a flood. */
export const PER_PROJECT_COUNT =
  "SELECT split_part(path,'/',1) AS project, count(*) AS lines FROM token_match('chunks','content','<the " +
  "term>','and') GROUP BY 1 ORDER BY 2 DESC (GROUP BY path for the count per file).";

/** The form a find carries its matches in, from what the caller set. Given
 * neither chunks nor context, each match comes in its block trimmed to
 * AUTO_CHUNK_CONTEXT lines around it - the comment above it and the lines
 * below - rather than as the matching line alone: a question about what each
 * match does or relies on is answered by those lines, and a caller handed
 * the bare lines reads a window per match to find them. Tool text saying
 * when to set chunks is not followed by every model; a default applies to
 * all of them. Either option set is the caller's choice and stands: chunks false is the
 * matching line alone (with context, grep's -B/-A lines), chunks true the
 * whole block. `aroundByDefault` is set when the default applied, so the
 * result can say so and name the other forms. */
export function findForm(
  chunks: boolean | undefined,
  context: number | undefined,
): { chunks?: boolean; context?: number; aroundByDefault?: number } {
  if (chunks === undefined && context === undefined) {
    return { chunks: true, context: AUTO_CHUNK_CONTEXT, aroundByDefault: AUTO_CHUNK_CONTEXT };
  }
  return { chunks, context };
}

/** The hint on an empty find, or null when the result needs none: a query
 * with spaces is a phrase or a signature, which one exact line may never
 * hold; with `defines` on and nothing found, the name itself is in doubt.
 * A bare identifier that is simply absent gets no hint - zero is the answer. */
export function findHint(
  query: string,
  total: number,
  defines: boolean,
  withText = total,
  listed = total,
  blocks = false,
  pages?: number[],
  skip = 0,
): string | null {
  // Pages: the result names where each following page starts, so the rest
  // is one reply of finds with skip - not one find per file, and never a
  // read per line.
  if (pages && pages.length > 0) {
    const tail = pages.length >= MAX_FIND_PAGES ? " The last of them names where the next pages start." : "";
    return (
      `This result carried ${withText} of the ${total} matching lines${blocks ? " with their blocks" : " with their text"}. ` +
      `For the rest, find again with the same query and options and skip set to each of ${pages.join(", ")} - all ` +
      `of them in the same reply, one call each; together they carry every remaining match, so no find per file ` +
      `is needed.${tail} A saved result is not for the shell to read.`
    );
  }
  // A flood: the counts are complete, every place within the limit is
  // listed, and the text of the rest is one sql away - never the shell over
  // a saved result (the demo, 2026-09-24: a 58,000-character find went to a
  // file and Bash read it).
  // A page from `skip` answers for the matches from there on: the last page
  // carries all of those, and the ones before it came on earlier pages, so
  // it needs no hint sending the caller back for them.
  const from = Math.min(Math.max(0, skip), total);
  if (total - from > withText) {
    const beyond =
      total - from > listed ? ` ${total - from - listed} more are in the total and the per-file counts but not listed.` : "";
    // A chunks find past its budget: the rest's blocks are one more chunks
    // find away, not a read per line.
    if (blocks) {
      return (
        `${withText} of ${total} matching lines came with their block; the rest are listed by path and line after ` +
        `them.${beyond} For their blocks, find again with chunks and skip. A saved result is not for the shell to read.`
      );
    }
    return (
      `${withText} of ${total} lines carry their text; the rest are listed by path and line after them.${beyond} ` +
      "For a line's text, sql: SELECT start_line, content FROM the table WHERE path = '...' AND start_line <= " +
      "<line> AND end_line >= <line>. To see less, narrow the terms or add under; to count per file or per " +
      "project, sql: " +
      PER_PROJECT_COUNT +
      " A saved result is not for the shell to read."
    );
  }
  if (total > 0) return null;
  const words = query.trim().split(/\s+/);
  if (words.length > 1) {
    const name = /[A-Za-z_][A-Za-z0-9_]*\s*\(/.exec(query)?.[0].replace(/\s+/g, "") ?? null;
    return (
      "No line holds this exact text. " +
      (name
        ? `For the declaration, find the bare name with defines: query "${name}", defines: true. `
        : "For a definition, find the bare name with defines. ") +
      "For words that may not sit on one line, use search."
    );
  }
  if (defines) return `Nothing declares "${query}". Check the name: find it without defines to see where it is used, or search for what it does.`;
  return null;
}

/** The routing line for the citation pass, the platform's route offered as
 * a tool (CX_API_TOOLS). */
export const CITE_INSTRUCTION =
  "\n- cite - check the citations of the answer you drafted against the index: each path:line is " +
  "repaired where the index says it belongs and each cited sentence is graded against its lines. " +
  "Run it on your draft before you reply, and reply with the answer it returns.\n";

/** What a server with an account says of the account's data, once: these
 * tools are for the repository's code, and the data is the Infino MCP
 * server's (`@infino-ai/mcp-server`), which `cx install` writes beside this
 * one. */
export const CODE_ONLY_SENTENCE =
  "find, search, sql and read here are for this repository's code; the data in the Infino account is the " +
  "Infino MCP server's, whose tools are prefixed infino_.";

/** Whether an index is an index of logs: more of its chunks are log windows
 * than anything else. The chunker tags `.log`, `.out` and `.err` files
 * `log`. */
export function isLogIndex(manifest: { languages?: Record<string, number>; chunks?: number } | undefined): boolean {
  const logs = manifest?.languages?.log ?? 0;
  const total = manifest?.chunks ?? Object.values(manifest?.languages ?? {}).reduce((n, c) => n + c, 0);
  return logs > 0 && logs * 2 > total;
}

/** What the instructions say for one shape of index - a code checkout, a
 * directory of logs: the opening frame, the tool lines in the order the
 * shape wants them read, what comes before the sweep sentence, what a hit
 * is and how it is cited, and the closing clauses. One builder,
 * `instructionsFor`, lays every shape out the same way, so a sentence every
 * shape needs - the sweep, the counts - is added once and reaches them all.
 * Separate texts, each edited where a failure showed, drift apart. Each
 * shape's own sentences are kept as they were; what the shapes share is said
 * once. */
export interface InstructionSurface {
  /** The opening, ending in a period: what code-context is an index of and
   * what the first move is. The builder follows it with the tool lines. */
  frame: string;
  /** The tool lines, each `- name - ...` ending in a newline, in the order
   * the shape wants them read; empty for a shape with nothing to route. */
  doors: string[];
  /** What is said between the tool lines and the sweep sentence: the
   * index-first sentence of a checkout, the start-with paragraph of the
   * logs; ends in a newline, or is empty. */
  beforeSweep: string;
  /** What a hit is and how a place is cited, ending in a period; empty for
   * a shape with no hits. */
  hits: string;
  /** The closing sentences, each ending in a period. */
  tail: string[];
  /** Said after the sweep sentence, on its line: how independent calls are
   * made together (`CALLS_TOGETHER`), where the shape's tools batch. */
  afterSweep?: string;
}

/** The instructions for `surface`, the one layout every shape takes: the
 * frame, "Which tool for which question", the tool lines, what comes before
 * the sweep, the sweep sentence, the hits sentence and the closing clauses. */
export function instructionsFor(surface: InstructionSurface, hostFiles = true): string {
  // A server that reads no files on its host (`hostFiles`, false over
  // HTTP) offers no 'path', so its text names none.
  const closing = [surface.hits, ...surface.tail.filter((sentence) => hostFiles || sentence !== PATH_OPTION_CODE)]
    .filter((sentence) => sentence !== "")
    .join(" ");
  return (
    `${surface.frame} Which tool for which question:\n` +
    surface.doors.join("") +
    surface.beforeSweep +
    `${SWEEP_TO_A_TOOL}${surface.afterSweep ? ` ${surface.afterSweep}` : ""}\n` +
    closing
  );
}

/** The optional root every tool takes, as a checkout's text says it. */
const PATH_OPTION_CODE = "Every tool takes an optional 'path' (an absolute repo root) to target another repository.";
/** What a `partial` marker on a result means, over an index with a file cap. */
const PARTIAL_MARKER_SENTENCE =
  "A 'partial' marker means files over the index cap were left out, so a missing match is not proof of absence.";

/** The surface of a code checkout. Told nothing, the model's first move is
 * ls and cat CLAUDE.md, before any of these tools: it looks around a
 * checkout it knows nothing about. It has been told: the table's columns, what is in it and how to read it are in the
 * sql tool's text, so the looking around is named as not needed. */
export function codeSurface(table: string): InstructionSurface {
  return {
    frame:
      "code-context is a local index of this repository: every file's lines are in it" +
      ", and what the repository holds is in the sql tool's text, so begin with these tools, not with ls, " +
      "cat or a look at CLAUDE.md.",
    doors: [
      "- find - every line containing an exact string, where you would grep.\n",
      "- search - how does X work, where is Y handled, code by meaning.\n",
      "- sql - counts, rankings, and aggregates across the repo, " +
        "Ranking files by how much of them is about a topic goes through hybrid_search, not bm25, when the " +
        "topic is a concept; a total over a search relation is the top k's matched lines, never a file's " +
        "length - sizes and whole-repo counts come from the chunks table with no search function.\n",
      "- read - the numbered lines of the files the index named, several paths in one call; a range with from and to.\n",
    ],
    beforeSweep: `${indexFirst(table)}\n`,
    hits:
      "Hits carry the code: when a hit answers the question, answer from it. A hit's content shows " +
      "each line with its own number in the file, so cite a place as path:line or path:start-end " +
      "from those numbers and only where the thing you name sits - never the hit's whole line " +
      "range, which spans the chunk.",
    tail: [
      CITE_EXACTLY,
      CITE_FROM_HIT.trim(),
      COUNTS_IN_THE_ANSWER,
      "Read the files the index named with read, every path in one call; Claude's own Read only for a hit marked truncated.",
      PATH_OPTION_CODE,
      PARTIAL_MARKER_SENTENCE,
    ],
    afterSweep: CALLS_TOGETHER,
  };
}

/** The instructions of a code checkout (`codeSurface`). */
export function codeInstructions(table: string): string {
  return instructionsFor(codeSurface(table));
}

/** The surface of an index of log files, in the words of the thing
 * indexed. The code instructions say "this repository" and "code", and on
 * the demo's CI-logs corpus (2026-09-23) Opus read a folder of `.log` files
 * as not that: three arms, three Bash-only runs, zero calls to find,
 * search or sql, with "Look with the index first" in front of it. So: the
 * tools named for logs, find and sql first, and the one thing not to do
 * said plainly. */
export function logSurface(files: number, chunks: number): InstructionSurface {
  return {
    frame:
      `code-context is an index of the ${files} log files in this directory - every line of every log, in ` +
      // Told nothing, the first move is `ls -S` of the directory and then a
      // run of Bash calls with none of these tools; it is told the looking
      // around is not needed.
      `${chunks} windows. Begin with these tools, not with ls or a look at the directory: what the logs hold ` +
      "is here.",
    doors: [
      "- find - every line in every log containing an exact string (an error text, a test name, a step name), " +
        "with the count per log, and with context the lines around each - what grep -B/-A shows. Where you would " +
        "grep, use this.\n",
      "- search - which log windows are about X: exact terms and meaning in one ranked pass over every log.\n",
      "- sql - counts and rankings across the logs in one statement: which logs mention X and how many lines " +
        "each (rank through bm25_search or hybrid_search over the chunks table and GROUP BY path) - and the lines " +
        "themselves: what fills a log, how often a pattern occurs, the kinds of error. The statements are in the " +
        "sql tool's text; they replace the shell's grep, cut, sort and uniq.\n",
    ],
    beforeSweep:
      "Start with find or sql - a literal, a count, a ranking across the logs. " +
      "Do not open, read or grep the log files with Bash, Grep or Read: the index holds every line of every log " +
      "and answers in one call, and a single log here can run to tens of thousands of lines. A hit marked " +
      "truncated is its window, one sql statement away. A find that lists places without their text is a flood: every place is " +
      "listed, the text of any line is one sql statement away, and the next move is narrower terms, under, " +
      "or a count with sql - never the shell.\n",
    hits:
      "Hits carry the lines: when a hit answers the question, answer from it. A hit's content shows each line " +
      "with its own number in the file, so cite a place as path:line or path:start-end from those numbers and " +
      "only where the thing you name sits - never the hit's whole line range, which spans the window.",
    tail: [CITE_EXACTLY, CITE_FROM_HIT.trim(), COUNTS_IN_THE_ANSWER, PARTIAL_MARKER_SENTENCE],
  };
}

/** The instructions of an index of logs (`logSurface`). */
export function logIndexInstructions(files: number, chunks: number): string {
  return instructionsFor(logSurface(files, chunks));
}

export function indexFirst(table = "chunks"): string {
  const tools = "find, search and sql";
  // "only for what the index could not give you" left the model the judge
  // of what the index gives, and it judged reading a file's lines as not
  // that: a run ranks the longest test logs with one sql JOIN and then reads
  // the logs with Bash - wc, grep, tail and sed - when their lines are one
  // statement away. So the statement is written out, and the file tools are
  // named as not the way to read.
  return (
    `Look with the index first: ${tools} cover every file in one call and return the lines themselves, ` +
    "the files they name are one read away, every path in one call, " +
    `and the lines of any file or row are one sql statement away (SELECT start_line, content FROM ${table} ` +
    "WHERE path = '...' ORDER BY start_line), and ranked when you want the lines about something rather " +
    `than all of them - hybrid_search, bm25_search or vector_search inside the statement (SELECT path, ` +
    `start_line, content FROM hybrid_search('${table}', 'content', '<terms>', 'embedding', {{q}}, 50) ` +
    "WHERE ...). Do not open the checkout with Grep, Glob, Bash or Read for what they can answer."
  );
}

/** The `read` tool's description: the numbered lines of the files of the
 * index. */
export function readDescription(): string {
  const [one, many] = ["file", "files"];
  return (
    "The numbered lines of the files named - several files in one call, from the index, each line " +
    "as path:line. Use it after find, search or sql have named the files you want, for every " +
    "file at once, in place of one Read per file. " +
    `from and to cut every ${one} to a line range; lists in both name several ranges in one call, paired in order ` +
    "(from [559, 1938], to [610, 1975] reads 559-610 and 1938-1975), for the windows around several places in a " +
    `${one} - never one read per range. A ${one} over ${READ_LINES_CAP} lines, or past the result's budget, comes ` +
    `back a page at a time, with more saying where its next page starts, and the result's next lists the read ` +
    `calls that fetch the rest of every ${one} cut short - make them, all in one reply. A path the index ` +
    `does not hold comes back as a miss beside the others. The result includes a 'usage' field, a one-line receipt ` +
    `of tokens returned and ${many}.`
  );
}

/** What a test injects: a transport in place of stdio, and the platform
 * client's options (a scripted fetch) for every client the server builds. */
export interface ServeOptions {
  transport?: Transport;
  hostedOptions?: HostedOptions;
  /** `--read-only`, which the HTTP transport still passes: the server
   * offers no tool that writes whatever this says, so it is said once on
   * stderr as the removed setting it is (core/moved.ts) and changes nothing. */
  readOnly?: boolean;
  /** The key this session's platform calls carry instead of the configured
   * one (the server over HTTP with sign-in). The repository the server was
   * started for is then not served at all (see `signedIn`). */
  apiKey?: string;
  /** Whether a query tool's `path` may name any directory but the one the
   * server was started for. False over HTTP, where the machine this server
   * runs on is not the caller's: its files are the server's own. */
  hostFiles?: boolean;
}

/** What a signed-in caller is told when a tool would read the repository
 * the server was started for: the server's own, which the account the
 * caller signed in with holds no copy of. */
const SIGNED_IN_ROOT = "this server's own repository is not served to a signed-in account";

/** The version the server reports to a client: the package's own, read from
 * the package.json npm ships beside dist/ (src/mcp and dist/mcp are both two
 * levels down), so a release never leaves it behind. */
const PACKAGE_VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

export async function serveMcp(rootPath?: string, serveOptions: ServeOptions = {}): Promise<void> {
  const { hostedOptions } = serveOptions;
  const hostFiles = serveOptions.hostFiles ?? true;
  // The settings that moved to the Infino MCP server (core/moved.ts): one
  // that chose what the server served stops it here, before anything is
  // read or served, and the rest are said in a line each. `--read-only` is
  // CX_READ_ONLY as a flag.
  checkRemovedSettings(serveOptions.readOnly ? { ...process.env, CX_READ_ONLY: "1" } : process.env);
  const defaultRoot = resolveRoot(rootPath);
  // With sign-in, every call runs on the caller's account, which holds no
  // copy of this server's repository: the default root carries no platform
  // client, nothing builds or syncs it, and every tool that would read it
  // says so (SIGNED_IN_ROOT). A build would otherwise write this server's
  // chunks into whatever database of the caller's account `--db` names.
  const signedIn = serveOptions.apiKey !== undefined;

  // The platform database (--db <url>), when one is configured: the default
  // root's chunks table also lives there, written by every build and sync
  // beside the local index and read by `search`.
  // Resolved once here - a bad URL or a missing key fails the server at
  // startup, not on the first tool call. The key stays inside the target;
  // only `hostedLabel` ever reaches a log line.
  const configured = hostedTarget();
  const hosted = configured !== null && serveOptions.apiKey !== undefined ? { ...configured, apiKey: serveOptions.apiKey } : configured;
  // The account the target came from, when no --db named a database: then
  // every repository a session opens gets its own database on it (see
  // RepoRegistry), registered here before its first build.
  const account = serveOptions.apiKey !== undefined ? null : hostedAccount();

  const noEmbed = Boolean(process.env.CX_NO_EMBED);
  // The local model exists for exactly one job now: `--embed-provider local`
  // computes the vectors the PLATFORM table's embedding column carries.
  // Locally is always lexical (owner, 2026-09-09: "all vector search happens
  // on the cloud"), so nothing here ever runs without an account, and never
  // when the provider is the platform's own model.
  const wantsLocalEmbed = hosted !== null && !noEmbed && embedProvider() === "local";
  let embedder: Embedder | null = null;
  const getEmbedder = (): Embedder | null => (wantsLocalEmbed ? (embedder ??= createEmbedder()) : null);

  // --- per-repo state ---------------------------------------------------------
  // One server serves every repo a session touches: the optional `path` tool
  // arg targets one, defaulting to the startup root. Each repo keeps its own
  // connection, auto-sync clock, and mutation lock, held in a small LRU so a
  // session that roams across many repos doesn't accumulate connections. Only
  // the default root's context carries the platform client (see RepoRegistry),
  // and not under sign-in. Without host files, the default root is the only
  // one served.
  const registry = new RepoRegistry(defaultRoot, {
    connect,
    ...(hosted && !signedIn ? { hosted: { target: hosted, ...(hostedOptions ? { options: hostedOptions } : {}) } } : {}),
    ...(account ? { account } : {}),
    ...(hostFiles ? {} : { defaultOnly: true }),
  });
  const repoFor = (requested?: string): RepoCtx => registry.get(requested);

  // The manifest is re-read per call so staged vector readiness is noticed
  // the moment it lands. A local index built under another analyzer than
  // this engine's (an earlier version's `ascii_lower`, which the engine no
  // longer opens) reads as no index, so the first query rebuilds it the way
  // it builds a missing one, rather than refusing until the next sync.
  const getHandle = (ctx: RepoCtx): IndexHandle | null => {
    if (!existsSync(ctx.dir)) return null;
    const manifest = readManifest(ctx.dir);
    if (!manifest) return null;
    if (builtByEarlierVersion(manifest)) return null;
    return { root: ctx.root, dir: ctx.dir, target: ctx.target, db: ctx.db, manifest };
  };

  /** Whether a root's local index holds `table`: find, read and a plain sql
   * run on the local index under the table's name. A root with no index dir
   * holds nothing. A listing that fails is said on stderr and read as
   * holding the table: the path a built index always took, rather than a
   * refusal decided by a passing fault. */
  const localIndexHolds = (ctx: RepoCtx, table: string): boolean => {
    if (!existsSync(ctx.dir)) return false;
    try {
      return ctx.db.listTables().includes(table);
    } catch (err) {
      console.error(`could not list the local index at ${ctx.dir}: ${(err as Error).message}`);
      return true;
    }
  };
  // CX_TABLE names the code index's table, here and on the platform. With a
  // platform, a name the local index does not hold is a table something
  // else loaded - an account's data, which the Infino MCP server serves -
  // and this server stops rather than start as code search over it.
  if (hosted && TABLE !== DEFAULT_TABLE && !localIndexHolds(registry.get(), TABLE)) throw new Error(removedTableRefusal(TABLE));

  // Whether the account may use the agent routes - graph expansion - read
  // once from the account plane. An account without them answers it 403, so
  // it is not called unless the account says it has them (`accountFeatures`:
  // a refusal, a timeout or a platform without the route all read as no).
  const agentApis =
    hosted !== null
      ? await accountFeatures(
          { baseUrl: hosted.baseUrl, apiKey: hosted.apiKey },
          { ...(hostedOptions?.fetch ? { fetch: hostedOptions.fetch } : {}), timeoutMs: ACCOUNT_FEATURES_TIMEOUT_MS },
        )
          .then((f) => f.agentApis)
          .catch((err) => {
            console.error(`account features unavailable, agent tools off: ${(err as Error).message}`);
            return false;
          })
      : false;

  /** The indexer options a build or sync of `ctx` shares: the local index
   * always, and the platform table when the context carries the client - the
   * two are written together, so no path here ever writes one without the
   * other. CX_NO_EMBED means keyword-only in both places, as --no-embed does
   * on the CLI: with no local embedder, the `local` provider gives the
   * platform table no embedding column either. The analyzer is passed only
   * when a flag named one; otherwise a build keeps the table's own. */
  const analyzer = hostedAnalyzer();
  const indexTargets = (ctx: RepoCtx): Pick<IndexOptions, "root" | "db" | "hosted" | "indexDirPath" | "embedProvider" | "analyzer" | "caps"> => ({
    root: ctx.root,
    db: localDb(ctx),
    indexDirPath: ctx.dir,
    caps: DEFAULT_CAPS,
    // A checkout reading a shared index (CX_PLATFORM_READ_ONLY) syncs its
    // local index alone; search still reads the platform's copy.
    ...(ctx.hosted && !platformReadOnly()
      ? { hosted: ctx.hosted, embedProvider: noEmbed ? "local" : embedProvider(), ...(analyzer !== undefined ? { analyzer } : {}) }
      : {}),
  });

  // --- freshness: one index mutation at a time per repo, auto-sync on queries -
  // Queries are not queued behind syncs; they run against the current index and
  // the next query sees the fresh one. CX_AUTO_SYNC=0 disables; the debounce
  // keeps the stat walk off the hot path (~20ms to ~2s depending on repo size).
  // A sync writes the platform table too, so the two never drift.
  const autoSyncEnabled = !signedIn && autoSyncSetting();
  const syncIntervalMs = Number(process.env.CX_SYNC_INTERVAL_SECS ?? 30) * 1000;
  // A search/sql on a never-indexed repo builds the index inline, then answers
  // on the same call (staged: keyword search live in seconds). Off restores the
  // strict "index it first" error.
  const autoIndexEnabled = !signedIn && autoIndexSetting();

  // A terse, local, factual receipt appended to each query result (tokens
  // returned, files touched, whole-file size it stood in for, session running
  // total). Default on - the trust signal only works when it's there; silence
  // it with CX_NO_RECEIPT. One accumulator per session (this long-lived process).
  const receiptOn = receiptEnabled();
  const session = newSession();
  /** Run an index mutation on a repo exclusively; null if one is in flight,
   * here or in another process (a `cx index` beside this server holds the
   * index's lock file, core/index-lock.ts). `fn` gets the lock, for a build
   * whose completion holds it past this call (`backfill`). */
  const exclusive = <T,>(ctx: RepoCtx, fn: (lock: IndexLock) => Promise<T>): Promise<T> | null => {
    if (ctx.mutation) return null;
    let attempt: LockAttempt;
    try {
      attempt = tryLockIndex(ctx.dir);
    } catch (err) {
      return Promise.reject(err); // an index dir that cannot be written: the caller reports it
    }
    if (!("lock" in attempt)) return null;
    const { lock } = attempt;
    const p = fn(lock).finally(() => {
      ctx.mutation = null;
      lock.release();
    });
    ctx.mutation = p.catch(() => undefined); // guard must not reject
    return p;
  };

  /** Fresh build-scoped embedder: full builds embed in a child process so the
   * bulk pipeline's memory leaves with it (issue #9). Query and sync
   * embedding keep the warm in-process singleton via getEmbedder(). */
  const buildEmbedder = (): Embedder | null => (wantsLocalEmbed ? createIndexingEmbedder() : null);

  /** Let the build finish in-process - vectors backfill (the manifest flips
   * to "ready"), then the platform table loads when one is configured - and
   * release the build's embedder. The rest of the build is held on
   * `ctx.completion` so no sync starts under it and the platform tools can say
   * the table is being loaded. `completion` never rejects by contract, but
   * nothing on this chain may take that on faith - an unhandled rejection
   * here would kill the whole server. A failed platform load is logged: the
   * next sync asks for a build, which retries it. */
  const backfill = (ctx: RepoCtx, run: StagedIndexRun, emb: Embedder | null, lock: IndexLock) => {
    lock.retain();
    const held = run.completion
      .then((stats) => {
        if (stats.hostedError) console.error(`platform load failed for ${ctx.root}: ${stats.hostedError} (the next sync reloads it)`);
      })
      .catch(() => undefined)
      .finally(() => {
        if (ctx.completion === held) ctx.completion = null;
        lock.release();
        void emb?.dispose?.()?.catch(() => undefined);
      });
    ctx.completion = held;
  };

  /** On the stored account, the repository's database has to exist before
   * its table can: registered here once per repository for the server's
   * life, as `cx install` registers it - a name the account already holds is
   * the outcome wanted, not a failure. Nothing to do when `--db` named the
   * database: it was registered by whoever named it. A refusal (a key the
   * platform will not take, an account that cannot spend) fails the build
   * with the platform's words and the fix, and the next query tries again.
   * Nothing either under CX_PLATFORM_READ_ONLY: its builds write no platform
   * table, and a name the account does not have (a mistyped CX_DATABASE) is
   * left unregistered: search fails against it rather than an empty
   * database being made under that name. */
  const registered = new Set<string>();
  const ensureDatabase = async (ctx: RepoCtx): Promise<void> => {
    if (!account || !ctx.hosted || platformReadOnly() || registered.has(ctx.root)) return;
    const database = ctx.hosted.target.database;
    try {
      await createDatabase(account, database, { fetch: hostedOptions?.fetch });
    } catch (err) {
      throw new Error(`could not register the database ${database} on ${account.baseUrl} for ${ctx.root}: ${(err as Error).message}${refusalHint(err)}`);
    }
    registered.add(ctx.root);
  };

  /** Acquire the repo's mutation lock and run a staged build; resolves at
   * keyword-live with stage-1 stats, or null if a build is already in flight.
   * The build's completion (vectors, then the platform table when one is
   * configured) runs on in the background, held on `ctx.completion`. */
  const buildIndex = (ctx: RepoCtx): Promise<IndexStats> | null =>
    exclusive(ctx, async (lock) => {
      await ensureDatabase(ctx);
      const emb = buildEmbedder();
      const run = await indexRepoStaged({ ...indexTargets(ctx), embedder: emb });
      backfill(ctx, run, emb, lock);
      return run.text;
    });

  const doSync = async (ctx: RepoCtx, lock: IndexLock): Promise<SyncOutcome> => {
    await ensureDatabase(ctx);
    const outcome = await syncRepo({ ...indexTargets(ctx), embedder: getEmbedder() });
    // A rebuild for every reason, "a build is already in flight" (the vector
    // stage, or the platform load) among them: this runs under the index's
    // lock, which every writer holds until its build's completion settles,
    // and never under this context's own completion (maybeAutoSync), so a
    // manifest still marked in flight here was left by a build that stopped
    // before it finished (a server killed mid-backfill). Left alone, it
    // would refuse every sync until someone rebuilt it by hand.
    if (outcome.action === "rebuild-required") {
      if (syncInProgress(outcome)) console.error(`${ctx.root}: rebuilding an index whose last build did not finish (${outcome.reason})`);
      const emb = buildEmbedder();
      const run = await indexRepoStaged({ ...indexTargets(ctx), embedder: emb });
      backfill(ctx, run, emb, lock);
    }
    return outcome;
  };

  /** Whether this process may write the platform table a build or sync of
   * `ctx` would write: the context carries no platform client (a repo named
   * by `path` writes its local index alone), or the table is the default one
   * this client builds. A CX_TABLE override names a table something else
   * loaded - a hydrated corpus - and a build DROPS and recreates it, a sync
   * appends this repository's chunks to it; neither may happen because a
   * query found no index or a stale one. Ownership, not the table's columns:
   * a hydrated table that happens to carry path and start_line is no more
   * this process's than one that does not. `cx index` is the explicit path
   * and is not gated here. */
  const ownsTable = (ctx: RepoCtx): boolean => !ctx.hosted || TABLE === DEFAULT_TABLE;

  const maybeAutoSync = (ctx: RepoCtx) => {
    // Never under a build's completion: a diff or a second build would race
    // the vector stage or the platform load. The clock is not advanced, so
    // the first query after the build lands syncs. And never against a
    // table this process does not own (ownsTable).
    if (!autoSyncEnabled || !ownsTable(ctx) || ctx.completion || performance.now() - ctx.lastSyncCheck < syncIntervalMs) return;
    ctx.lastSyncCheck = performance.now();
    // Deferred so the triggering query's engine call runs first; the sync's
    // stat walk still shares the process, so on very large repos a
    // concurrent query can feel it. Queries are never queued behind syncs.
    setImmediate(() => {
      const p = exclusive(ctx, (lock) => doSync(ctx, lock));
      p?.catch((err) => console.error(`auto-sync failed: ${(err as Error).message}`));
    });
  };

  /** The client the verdict is asked through: the same database, a few
   * seconds' budget, and NO cold-start retries (`coldStartSecs: 0`). The
   * repo's own client (`ctx.hosted`) is tuned for calls whose answer IS the
   * result and therefore worth waiting a cold start out for; the verdict is
   * not one of those, and sharing that client made a platform outage into
   * a minute-long stall on a local query (see VERDICT_TIMEOUT_MS). */
  const verdictDb = hosted ? hostedDbFor(hosted, { ...hostedOptions, coldStartSecs: 0, timeoutMs: VERDICT_TIMEOUT_MS }) : null;

  /** The client memory is recalled through (core/memory.ts), when memory is
   * on (`memoryEnabled`): no cold-start retries and a short budget
   * (`MEMORY_RECALL_TIMEOUT_MS`), like the verdict's, since a platform search
   * answering in milliseconds must not wait seconds on it. */
  const memoryDb =
    hosted && agentApis && memoryEnabled() ? hostedDbFor(hosted, { ...hostedOptions, coldStartSecs: 0, timeoutMs: MEMORY_RECALL_TIMEOUT_MS }) : null;

  /** The memory nearest a question, with the call it made for the ledger:
   * started beside a platform call and awaited after it. Only the tools that
   * already wait on the platform recall - the platform's searches -
   * since a local tool never waits on it. */
  const recallFor = (question: string): Promise<Recalled> =>
    memoryDb ? recallMemory(memoryDb, question) : Promise.resolve({ block: null, call: null });

  /** `call`'s result with the telemetry of the platform call that answered
   * it, read the moment it resolves: a tool that then waits on a recall or a
   * verdict must not read the client's last call afterwards, by when a
   * concurrent tool call may have replaced it. */
  const answeredBy = <T>(call: Promise<T>, ctx: RepoCtx): Promise<{ value: T; own: CallTelemetry | undefined }> =>
    call.then((value) => ({ value, own: hostedTelemetry(ctx) }));

  /** The platform's verdict on a `sql` result as the model reads it.
   * `anchors` and `rows` are the check's own working, not news to the
   * caller, and on a valid result the whole verdict is one word; the reason
   * is the part worth prompt space - with the terms the corpus does not hold
   * and the rewrite to run, when the platform found them. A ranked
   * aggregate's verdict also carries the facts about its groups (each
   * file's whole length, its lines holding each search term) and the note
   * saying what they measure; the caller folds the facts into the rows
   * (foldValidationFacts) and shows the note. One shaping for a verdict the
   * platform gave in the query's own answer (`validate` on `query_sql`) and
   * one it gave on rows posted back (`platformVerdict`). */
  const verdictForModel = (verdict: Record<string, unknown>): Record<string, unknown> => {
    const facts = {
      ...(typeof verdict.group_column === "string" && Array.isArray(verdict.groups) && verdict.groups.length > 0
        ? { group_column: verdict.group_column, groups: verdict.groups }
        : {}),
      // The note travels on its own: a ranking whose groups the table does
      // not name still has totals that read as sizes.
      ...(typeof verdict.note === "string" ? { note: verdict.note } : {}),
    };
    if (verdict.valid === true) return { valid: true, check: verdict.check, ...facts };
    const absent = Array.isArray(verdict.absent) && verdict.absent.length > 0 ? { absent: verdict.absent } : {};
    const suggestion = typeof verdict.suggestion === "string" ? { suggestion: verdict.suggestion } : {};
    return { valid: false, check: verdict.check, reason: verdict.reason, ...absent, ...suggestion };
  };

  /** The platform's verdict on a `sql` result, or undefined when there is no
   * platform to ask or it could not answer within VERDICT_TIMEOUT_MS.
   *
   * The platform's answering loop gates every query it runs on this check;
   * a caller driving retrieval itself has the same problem and could not
   * ask. It is attached to the result rather than offered as a tool because
   * a check the model may call is a check the model declines - measured on
   * the card tool the same day (2026-09-11). `statement` is the statement the
   * caller wrote, read only to tell an aggregate from rows; `question` is the
   * caller's question, not the query: the query's own words count for
   * nothing, which is the defect the check exists to catch. Without a
   * question the empty and aggregate halves still apply.
   *
   * `sql` alone calls this; see VALIDATION_NOTE for the measurement that took
   * it off `search` and `find`.
   *
   * Best-effort throughout: the rows are the answer and a check that failed
   * must not take them with it. A caller without a platform database (the
   * local-only server) gets no verdict at all rather than a second
   * implementation of the rules here, which would drift from the loop's.
   *
   * The refusal is diagnosed against the chunks table's content column. */
  const platformVerdict = async (
    ctx: RepoCtx,
    statement: string,
    rows: readonly object[],
    question?: string,
  ): Promise<{ verdict?: Record<string, unknown>; telemetry?: { rttMs: number; readTokens?: number; resultBytes?: number } }> => {
    const judge = ctx.hosted ? verdictDb : null;
    if (!judge) return {};
    try {
      const verdict = await judge.validate({
        table: TABLE,
        column: CONTENT_COLUMN,
        statement,
        rows,
        ...(question ? { question } : {}),
      });
      // The validate call is a metered platform read (a floor Read Token),
      // so its cost belongs in the ledger like a search's - otherwise the
      // gateway bills it and the demo's "our charge" never shows it. Captured
      // here, right after the await, so a concurrent verdict cannot overwrite
      // `lastCall` before the caller reads it. It goes through its own client,
      // which is why `withPlatform(entry, ctx)` (reading ctx.hosted) would
      // miss it.
      const telemetry = callTelemetry(judge.lastCall());
      return { verdict: verdictForModel(verdict), telemetry };
    } catch (err) {
      console.error(`validation unavailable: ${(err as Error).message}`);
      return {};
    }
  };

  // The value behind an ok result, kept beside it so a batch can put the
  // results of its queries into one object without parsing its own output,
  // and the text a tool wrote in place of the JSON (find writes grep's
  // shape), so a batch of such results is written the same way.
  const values = new WeakMap<object, unknown>();
  const texts = new WeakMap<object, string>();
  const ok = (value: unknown, text?: string) => {
    const result = { content: [{ type: "text" as const, text: text ?? jsonify(value, true) }] };
    values.set(result, value);
    if (text !== undefined) texts.set(result, text);
    return result;
  };
  const fail = (message: string) => ({
    content: [{ type: "text" as const, text: message }],
    isError: true,
  });
  type ToolResult = ReturnType<typeof ok> | ReturnType<typeof fail>;

  /** One call, several queries. With `queries`, each runs through `single`
   * at the same time and the results come back in the same order, each
   * under its query, a failed one as its message beside the others rather
   * than in place of them; every query files its own receipt. Without it,
   * `query` runs alone as it always did. Neither is a refusal that says so.
   * The cap on `queries` is the schema's (BATCH_MAX), enforced before the
   * call reaches here. */
  const batched = async <A extends { query?: string; queries?: string[] }>(
    tool: string,
    args: A,
    single: (args: A & { query: string; share?: number }) => Promise<ToolResult>,
  ): Promise<ToolResult> => {
    const { queries, query, ...rest } = args;
    if (queries && queries.length > 0) {
      const t0 = performance.now();
      // `share` is how many queries the call carries, so a tool with a text
      // budget can divide it: a batch is one result and gets one budget.
      const results = await Promise.all(queries.map((q) => single({ ...(rest as A), query: q, share: queries.length })));
      const each = results.map((r, i) =>
        "isError" in r ? { query: queries[i], error: r.content[0]?.text ?? "failed" } : { query: queries[i], ...(values.get(r) as object) },
      );
      const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
      // A tool that writes text writes its batch as text too: each query's
      // result under a heading naming it, a failed one as its message.
      const written = results.every((r) => "isError" in r || texts.has(r));
      const text = written
        ? results
            .map((r, i) => `== ${tool} "${queries[i]}"\n${"isError" in r ? `error: ${r.content[0]?.text ?? "failed"}` : texts.get(r)}`)
            .join("\n\n") + `\n\ntook ${tookMs} ms`
        : undefined;
      return ok({ results: each, took_ms: tookMs }, text);
    }
    if (typeof query !== "string" || query.length === 0) return fail(`${tool}: give query, or queries for several at once`);
    return single({ ...(rest as A), query });
  };
  const noIndex = (ctx: RepoCtx) => {
    const other = otherHolder(ctx.dir);
    return other
      ? fail(`no index for ${ctx.root} yet - another process (pid ${other.pid}) is indexing it now; retry when it finishes.`)
      : fail(`no index for ${ctx.root} yet - run \`cx index\` there once (keyword search is live in seconds).`);
  };

  /** The refusal when a query would build the index but the process does
   * not own the platform table a build writes (ownsTable): CX_AUTO_INDEX is
   * not consulted, because no setting makes dropping another loader's table
   * the right answer to "no index yet". */
  const foreignTable = (ctx: RepoCtx) =>
    fail(
      `no index for ${ctx.root} yet, and this server will not build one: CX_TABLE=${TABLE} names a table this ` +
        `process does not own at ${platformLabel(ctx.hosted!)} (a build drops and recreates it) - build it with ` +
        "`cx index` explicitly if that is what you mean",
    );

  /** The local index a door runs over: the one there is, or the one this
   * call builds when auto-index is on and the process owns the table its
   * build would write. Every local door goes through here, so the ownership
   * rule cannot be missed by one of them. */
  const localIndex = async (ctx: RepoCtx): Promise<{ handle: IndexHandle; autoIndexed?: IndexStats } | { failed: ReturnType<typeof fail> }> => {
    if (signedIn) return { failed: fail(SIGNED_IN_ROOT) };
    const before = existsSync(ctx.dir) ? readManifest(ctx.dir) : null;
    let ensured: EnsureResult;
    try {
      ensured = await ensureIndexed(ctx, { autoIndexEnabled: autoIndexEnabled && ownsTable(ctx), getHandle, build: buildIndex });
    } catch (err) {
      return { failed: fail(`indexing failed: ${(err as Error).message}`) };
    }
    if ("needsIndex" in ensured) return { failed: ownsTable(ctx) ? noIndex(ctx) : foreignTable(ctx) };
    if (ensured.autoIndexed && before && builtByEarlierVersion(before)) replacedBuilds.add(ensured.autoIndexed);
    return ensured;
  };

  /** The builds that replaced an index an earlier version built, so the call
   * that made one says so rather than that no index existed. */
  const replacedBuilds = new WeakSet<IndexStats>();

  /** Marker attached to a query result when this call built the index. */
  const autoIndexNote = (stats: IndexStats) => ({
    files: stats.files,
    chunks: stats.chunks,
    note:
      (replacedBuilds.has(stats)
        ? "rebuilt the index an earlier version of code-context built, which this version cannot read, on this call"
        : "no index existed - built one on this call") +
      "; keyword search is live now" +
      (stats.vectors === "building" ? " and vectors are backfilling in the background" : ""),
  });

  /** The platform tools' first precondition, checked before any build: the
   * context carries the platform client. A repo other than the default root
   * never does - the database holds one chunks table - and building its local
   * index for a tool that will not serve it would be waste. Null when it does. */
  const noPlatform = (tool: string, ctx: RepoCtx): ReturnType<typeof fail> | null =>
    ctx.hosted
      ? null
      : signedIn
        ? fail(`${tool}: ${SIGNED_IN_ROOT}`)
        : fail(`${tool} works on the repository the server was started for, whose index is also on the platform database; ${ctx.root} is served by find, search and sql only`);

  /** The platform tools' second precondition, after the index exists: the
   * platform's chunks table does too. A table not there yet is either being
   * loaded by the build in flight (its completion, or a sync's rebuild) or was
   * never loaded. Null when ready. */
  const platformNotReady = async (tool: string, ctx: RepoCtx): Promise<ReturnType<typeof fail> | null> => {
    const missing = noPlatform(tool, ctx);
    if (missing) return missing;
    // This probe is a network call, so it fails the same ways the tool itself
    // does - a refused key and an empty balance among them. It runs before the
    // tool's own try/catch, so without this one an authentication or billing
    // refusal escaped as a raw thrown HostedError and the model saw a stack
    // trace instead of what to do about it.
    let ready: boolean;
    try {
      ready = await platformTableReady(ctx.hosted!, (ctx.hostedMemo ??= newHostedMemo()));
    } catch (err) {
      return fail(`${tool} failed: ${(err as Error).message}${refusalHint(err)}`);
    }
    if (ready) return null;
    const label = platformLabel(ctx.hosted!);
    return fail(
      ctx.mutation || ctx.completion
        ? `the ${TABLE} table at ${label} is being loaded by the index build in progress - retry when it finishes`
        : platformReadOnly()
          ? `no ${TABLE} table at ${label} yet - this checkout leaves it to whatever keeps that database current (CX_PLATFORM_READ_ONLY); check that CX_DATABASE names the right database`
          : `no ${TABLE} table at ${label} yet - run \`cx index --db ${label}\` to load it`,
    );
  };

  // The platform tool (`search`) is registered whenever a platform database
  // is configured. A tool's routing line joins the instructions only when
  // the tool is registered: the instructions are prompt text on every turn,
  // and a line for a tool that is not there costs tokens and steers toward
  // nothing - a client that hides a tool still sends its line here, and the
  // caller spends a turn calling into the refusal. `platformTools`
  // also keeps what belongs to the database: the sql text's card and
  // validation note.
  const platformTools = hosted !== null;
  // The citation pass, the platform's own route as a tool the model calls
  // (CX_API_TOOLS).
  const apiTools = platformTools && apiToolsEnabled();

  let card: RowRecord | undefined;
  const noCard = (err: unknown) => console.error(`no table card in the sql description: ${(err as Error).message}`);
  // The platform is asked about the code table at startup with no
  // cold-start wait: this runs before `server.connect`, so a platform that
  // is cold or answering 503 at spawn would otherwise hold the MCP handshake
  // for the whole cold-start budget (two minutes), past the client's startup
  // timeout (Claude Code gives a server 30 s), and the session would lose
  // find and sql - local tools - to a read that is only a help.
  // None of it under sign-in: the default root's table is this server's
  // own, and the caller's account holds no copy of it.
  const describer = hosted && !signedIn ? hostedDbFor(hosted, { ...hostedOptions, coldStartSecs: 0 }) : null;
  if (describer) {
    // The table's card, folded into the `sql` description once at startup so
    // every statement is written knowing the table's shape. Measured worth:
    // 37% off the wall clock of aggregation questions, with quality level and
    // cost flat. It is fetched here rather than offered as a
    // tool because a tool was measured and not called.
    //
    // Best-effort, and deliberately so: a card is a help, not a precondition.
    // A platform that cannot serve one (no card computed for this table yet -
    // the optimizer writes it after it first optimizes the table - a refused
    // key, a database still coming up) leaves `sql` with the description it
    // always had. Failing the server here would make a help into a
    // dependency, and the one thing worse than a slower first statement is no
    // server at all. No cold-start retries (`coldStartSecs: 0`), for the
    // reason above: one attempt, and the handshake goes ahead.
    try {
      const record = await codeCard(describer, TABLE, (line) => console.error(line));
      card = (record.card ?? record) as RowRecord;
    } catch (err) {
      noCard(err);
    }
  }

  // The card as the platform's loop renders it for its prompt - the same
  // layout and character budget the loop reads by (core/hosted.ts,
  // `promptCards`), folded into the sql text unchanged. A platform that
  // predates the form, or a rendering that shows no card whole, leaves the
  // card as read.
  let promptCards: PromptCards | null = null;
  if (describer && card) {
    try {
      const rendered = await describer.promptCards([TABLE], CARD_TIER);
      if (!rendered.ranked && rendered.shown.length > 0) promptCards = rendered;
    } catch (err) {
      console.error(
        `the platform did not render the cards (${(err as Error).message}); folding in the cards as read`,
      );
    }
  }

  // --- the graph, applied by this server to every hosted retrieval ----------
  //
  // The platform keeps a graph over the code table (what the code defines
  // and uses, the files linked by what they mention), and the rows a search
  // or a statement returns are handed to it: the platform walks from them
  // and what it reaches comes back beside the result as `connected`. Never
  // the model's to ask for: a model offered the graph functions does not
  // call them (core/graph-expand.ts). Whether the graph covers the table is
  // the platform's to say; when it does not, it is not asked about again
  // this session (`graphUncovered`).
  const graphTables = new Set<string>([TABLE]);
  // Off for the session when the account has no agent routes, or when the
  // platform answers that the graph is not there for it (403, 404, 501):
  // those answers do not change within a session. Any other failure - a
  // timeout, a 429, a 5xx - pauses expansion for GRAPH_BACKOFF_MS and then
  // it is tried again. Either way the result the walk was to add to stands
  // without it.
  let graphOff = !agentApis;
  let graphPausedUntil = 0;
  // The client one expansion goes through: the repository's own database,
  // with a short budget of its own and no cold-start wait, so a cold or slow
  // graph never holds the result it was to add to. A client per expansion,
  // so the call it reports is this expansion's own request - or none, when
  // it made none - and never another call's.
  const graphClientFor = (ctx: RepoCtx): HostedDb =>
    hostedDbFor(ctx.hosted!.target, { ...hostedOptions, coldStartSecs: 0, timeoutMs: GRAPH_TIMEOUT_MS });
  // The tables the platform said its graph does not cover (or that it
  // builds no graph): each answered once, then not asked about again.
  const graphUncovered = new Set<string>();
  // What this session's expansions carried already: a seed is walked once
  // and a row shown once (core/graph-expand.ts, ExpansionMemory).
  const graphMemory = newExpansionMemory();
  /** The expansion of `rows` of `source` as the result carries it: the
   * `connected` section, or `graph`, one line saying why there is none
   * (no seeds on the rows, nothing reached, the walk failed) - in the
   * result rather than on stderr so a drive's records show whether the
   * graph was reached on every call. A failure ends expansion for the
   * session. `searched` - the search's words, or the statement - brings
   * back the facts matching them from every document too. */
  const connectAcrossGraph = async (
    ctx: RepoCtx,
    source: string,
    rows: readonly RowRecord[],
    searched?: Searched,
  ): Promise<GraphResult> => {
    if (graphOff || Date.now() < graphPausedUntil || !ctx.hosted || !graphTables.has(source) || graphUncovered.has(source)) return NO_GRAPH_RESULT;
    const trace: string[] = [];
    const client = graphClientFor(ctx);
    // Undefined when the expansion made no request (no seeds, every seed
    // walked already): nothing to bill.
    const metered = () => callTelemetry(client.lastCall());
    try {
      const connected = await expandAcrossGraph(client, source, rows, {
        trace: (line) => trace.push(line),
        memory: graphMemory,
        onUncovered: () => graphUncovered.add(source),
        searched,
      });
      if (!connected) return { section: { graph: trace.join("; ") || "nothing reached" }, call: metered() };
      return { section: { connected }, call: metered() };
    } catch (err) {
      const lasting = err instanceof HostedError && GRAPH_LASTING_STATUSES.has(err.status);
      if (lasting) graphOff = true;
      else graphPausedUntil = Date.now() + GRAPH_BACKOFF_MS;
      const why = `${lasting ? "graph expansion off for this session" : `graph expansion paused for ${GRAPH_BACKOFF_MS / 1000} s`}: ${(err as Error).message}`;
      console.error(why);
      return { section: { graph: why }, call: metered() };
    }
  };
  /** `TABLE` named in a statement, as an identifier or as the string
   * argument of a search function. */
  const namesTable = new RegExp(`(?<![\\w.])${TABLE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`, "i");
  /** The code table when a statement is over it, or null when it does not
   * name it or calls a graph function of its own. */
  const statementSource = (code: string): string | null =>
    !/\bgraph_(?:walk|rank)\s*\(/i.test(code) && namesTable.test(code) ? TABLE : null;

  /** A `sql` statement over the code table run on the platform: the
   * statement with its `{{name}}` placeholders folded into the platform's
   * own `{{q:"..."}}`, which it embeds with the table's model - no local
   * index and no local embedder come into it - then the platform's verdict
   * on the rows, diagnosed against the table's content column, and one
   * ledger line carrying both metered reads. The rows are chunks, whose
   * multi-line text is numbered from the row's start_line as the local path
   * numbers it. */
  const sqlOnPlatform = async (
    ctx: RepoCtx,
    query: string,
    embeds: Record<string, string> | undefined,
    question: string | undefined,
  ) => {
    try {
      const t0 = performance.now();
      // The graph's addition comes from the rows of the table the
      // statement is over; an aggregate's rows seed nothing, and its words
      // searched - the keyword terms in the statement, the texts it embeds -
      // still find the facts holding them.
      const db = ctx.hosted!;
      const source = statementSource(withoutComments(query));
      // The checks ride on the query itself: the verdict and the grader's
      // order come back with the rows, where before the rows went back up
      // to /validate in a second call. The rerank when there is a question
      // to rank for.
      const asked = question?.trim() ? question.trim() : undefined;
      const checks: ReadChecks = {
        ...(verdictDb ? { validate: { table_name: TABLE, field_name: CONTENT_COLUMN, ...(asked ? { question: asked } : {}) } } : {}),
        ...(asked ? { rerank: { question: asked } } : {}),
      };
      const checked = await runSqlRows(db, query, embeds, checks);
      const own = hostedTelemetry(ctx);
      const fromPlatform = checked.rows;
      const reranked = checked.rerank !== undefined && checked.rerank.skipped === undefined;
      const embedded = Object.values(embeds ?? {}).join(" ");
      const searched: Searched = { statement: query, ...(embedded.trim() ? { query: embedded } : {}) };
      const searchesWords = embedded.trim() !== "" || KEYWORD_SEARCH_CALL.test(query);
      const graph = source
        ? await connectAcrossGraph(ctx, source, fromPlatform, searched)
        : searchesWords
          ? await connectAcrossGraph(ctx, TABLE, [], searched)
          : NO_GRAPH_RESULT;
      const placed = fromPlatform.map(numberRowLines);
      // A check asked for and not answered - the checked read failed and the
      // rows came back plain - is asked of the verdict client on its own,
      // under its short cap with no cold-start wait, as the rows are posted
      // back; it never holds or fails the rows. A deployment that has said it
      // does not validate on a read is not asked again.
      const postedBack =
        checks.validate && !checked.validation && db.validatesOnRead
          ? await platformVerdict(ctx, query, placed, asked)
          : {};
      const judged = checked.validation ? verdictForModel(checked.validation) : postedBack.verdict;
      // A ranked aggregate's rows gain the platform's facts about their
      // groups - `file_lines`, `term_lines` - so a top-k total sits beside
      // the file's whole length in the row the model reads, and an ordered
      // result's rows carry their place in its order (core/facts.ts).
      const { rows: folded, verdict } = foldValidationFacts(placed, judged);
      // Ordered by what the statement's code says, not its comments - unless
      // the platform's grader ordered them, whose order they keep.
      const rowsOut = reranked ? folded : rankRows(folded, withoutComments(query));
      let usage: string | undefined;
      if (receiptOn) {
        // The statement, its verdict and its rerank are metered on the one
        // call - and a verdict posted back on its own is a second read.
        const entry = withCalls(sqlEntry(query, rowsOut), own, postedBack.telemetry, graph.call);
        recordUsage(ctx.dir, entry);
        usage = formatReceipt(entry, session);
      }
      const held = budgetSqlRows(rowsOut, (row) => jsonify(row).length);
      const hint = sqlBudgetHint(rowsOut.length, held.budget);
      // Rows the rerank's pool left out: said, so the reader does not take
      // the rows returned for every row there is.
      const cut = reranked ? overPool(checked.rerank) : 0;
      return ok({
        rows: held.rows,
        ...(hint ? { hint } : {}),
        ...(cut > 0 ? { over_pool: `${overPoolNote(cut)}. ${OVER_POOL_SQL_HINT}` } : {}),
        ...graph.section,
        ...(verdict ? { validation: verdict } : {}),
        index: "platform",
        took_ms: Math.round((performance.now() - t0) * 1000) / 1000,
        ...(usage ? { usage } : {}),
      });
    } catch (err) {
      return fail(`sql failed: ${(err as Error).message}${refusalHint(err)}`);
    }
  };

  let sqlDescription = SQL_DESCRIPTION;
  if (platformTools) {
    sqlDescription += VALIDATION_NOTE;
    // The platform's own rendering of the card when it serves one
    // (`promptCards`): what its loop's prompt carries, folded in unchanged,
    // so the model here reads the card the model inside the loop reads. The
    // card as read only for a platform that predates the form.
    // jsonify, not JSON.stringify: a card's statistics over a 64-bit column
    // are bigints, and a refusal here stops the server before it serves a
    // single tool.
    if (promptCards) sqlDescription += NARROW_CARD_PREAMBLE + promptCards.cards + (promptCards.vocabulary ? `\n\n${promptCards.vocabulary}` : "");
    else if (card) sqlDescription += NARROW_CARD_PREAMBLE + jsonify(card);
  }

  // What the local index holds, read once here: an index of logs gets its
  // instructions in log words (`logSurface`), a code index the code
  // surface's.
  const startManifest = readManifest(indexDir(defaultRoot));
  const logIndex = isLogIndex(startManifest);

  const server = new McpServer(
    { name: "code-context", version: PACKAGE_VERSION },
    {
      // One surface per shape of index, one builder for both
      // (`instructionsFor`), so what the shapes share is said once.
      instructions: withListedNames(withTaskChecklist(
        instructionsFor(
          logIndex ? logSurface(startManifest?.files ?? 0, startManifest?.chunks ?? 0) : codeSurface(TABLE),
          hostFiles,
        )) +
        // Without an account the platform tools are not registered, and a
        // model that finds them missing needs to know why and what the
        // person can do - once, from a terminal - rather than conclude the
        // server is broken or go looking for a key. With one, the account's
        // data is the Infino MCP server's, which `cx install` writes beside
        // this one, and one sentence says which tools are for which.
        (platformTools ? ` ${CODE_ONLY_SENTENCE}` : ` ${noAccountSteps()}.`) +
        (apiTools ? CITE_INSTRUCTION : "")),
    },
  );

  // The two tools that search. Their registrations keep the indentation they
  // had inside the condition that once chose between them and a table's.
  {
    // search is registered only with an account: the local index holds no
    // vectors (see wantsLocalEmbed above), so a local "search" would just be
    // a thinner bm25_search under a misleading name. Without an account, reach for sql's bm25_search/token_match instead.
    if (platformTools) {
      server.registerTool(
        "search",
        {
          title: "Code search (exact terms + meaning)",
          annotations: READ_ONLY,
          description: ("Ranked code search fusing exact keyword matching with semantic similarity, so it works " +
            "whether or not you know the words. " +
            "Use it for 'how does X work', 'where is Y handled', code by meaning, context before a " +
            "change, similar implementations. " +
            "Each hit carries path, line " +
            "range, and the chunk content: answer from the hits. The content shows each line with its " +
            "own number in the file, so cite from those numbers - the hit's line range spans the whole " +
            "chunk and is not the line a quoted or named thing sits on. Quote only text a hit shows, " +
            "from the lines you cite it to." +
            CITE_FROM_HIT +
            " When one " +
            "search is not enough, refine the query and search again. " +
            // Over long logs, the matching lines keep more of what matters
            // than whole chunks do for the same number of lines returned;
            // see focusLines.
            "Set lines to get each hit as only the lines carrying your query's words, with two lines " +
            "of context, in place of the whole chunk - for logs, test output and other long records, " +
            "where the matching lines are the answer; put the words you expect on those lines in the " +
            "query. For every occurrence of an exact " +
            "string use find; for counts and rankings use sql; for the whole files the hits name, read, " +
            "several in one call. Several searches at once: pass queries. The result includes a 'usage' field, a " +
            "one-line receipt of tokens returned, chunks and files."),
          inputSchema: {
            query: z.string().optional().describe("What you're looking for - terms, a phrase, or a description."),
            queries: z
              .array(z.string().min(1))
              .max(BATCH_MAX)
              .optional()
              .describe(
                "Several queries in one call, run at the same time; the results come back in the same order, " +
                  "each under its query. Use it in place of one call per query.",
              ),
            k: z.number().int().positive().max(50).default(DEFAULT_SEARCH_K).describe("Maximum hits."),
            question: z.string().optional().describe(RERANK_QUESTION_PARAM),
            lines: z
              .boolean()
              .optional()
              .describe(
                "Return each hit as only the lines of its chunk that carry one of the query's words, with " +
                  "two lines of context, each numbered with its line in the file - not the whole chunk. A " +
                  "hit reporting matchedLines 0 ranked on meaning alone and comes back whole.",
              ),
            path: z
              .string()
              .optional()
              .describe(
                "Absolute path to the repository root to search. Defaults to the server's configured root; " +
                  "set it to target a specific repo when a session spans more than one.",
              ),
          },
        },
        async (args) => batched("search", args, async ({ query, k, lines, path, question }) => {
          let ctx: RepoCtx;
          try {
            ctx = repoFor(path);
          } catch (err) {
            return fail((err as Error).message);
          }
          // Reading the hosted index needs no local index at all, so this comes
          // before ensureIndexed: requiring a local build first would make the
          // hosted path depend on the very thing it exists to do without.
          // ctx.hosted is set for the default root whenever this tool is
          // registered at all; it is unset only when `path` names a different,
          // local-only repository (RepoRegistry carries the platform client for
          // the default root alone) - there is no local vector fallback to fall
          // back to any more, so that case is a clear refusal, not a degraded run.
          if (!ctx.hosted) {
            if (signedIn) return fail(`search: ${SIGNED_IN_ROOT}`);
            return fail(
              "search needs an account; the default repository has one but " +
                `'${path}' does not. Use sql's bm25_search/token_match for keyword ranking there instead.`,
            );
          }
          const notReady = await platformNotReady("search", ctx);
          if (notReady) return notReady;
          try {
            const t0 = performance.now();
            // The hosted table's analyzer decides which lines carry a term
            // (`lines`): the platform manifest this machine wrote when it loaded
            // the table records it; a table loaded some other way is read with
            // the platform's default for a bare column, as analyzerOf says.
            const hostedAnalyzer = analyzerOf(readPlatformManifest(ctx.dir) ?? { origin: "hosted" });
            const [{ value: result, own }, recalled] = await Promise.all([
              answeredBy(searchHosted(ctx.hosted, query, k, { lines, analyzer: hostedAnalyzer, question }), ctx),
              recallFor(query),
            ]);
            // The hits seed the graph by their place: a chunk's path and
            // start line name its row.
            const graph = await connectAcrossGraph(
              ctx,
              TABLE,
              result.hits.map((hit) => ({ path: hit.path, start_line: hit.startLine })),
              { query },
            );
            let usage: string | undefined;
            if (receiptOn) {
              // The platform returns the tokens it metered for this call, and
              // without this a remote search's read tokens never reach the
              // ledger. Estimating them at a fixed rate per search would be a
              // made-up number standing in for one the response already
              // carries. The recall's read rides on the same line.
              const entry = withMemoryTokens(withCalls(searchEntry(result, ctx.root), own, callTelemetry(recalled.call), graph.call), recalled.block);
              recordUsage(ctx.dir, entry);
              usage = formatReceipt(entry, session);
            }
            return ok({
              ...result,
              ...graph.section,
              index: "platform",
              ...(recalled.block ? { memory: recalled.block } : {}),
              took_ms: Math.round((performance.now() - t0) * 1000) / 1000,
              ...(usage ? { usage } : {}),
            });
          } catch (err) {
            return fail(`search failed: ${(err as Error).message}${refusalHint(err)}`);
          }
        }),
      );
    }

    server.registerTool(
      "find",
      {
        title: "Find exact text (every occurrence, like grep -n)",
        annotations: READ_ONLY,
        description: ("Every line in the repository containing an exact string, like grep -n: complete and " +
          "unranked, written as grep writes it (path:line:text, one line per match, the enclosing " +
          "definition in brackets when known), with the repo-wide total and the per-file counts after " +
          "the matches (the grep -c answer). " +
          "Literal text within one line, case-sensitive unless ignoreCase. Use it where you would " +
          "grep: every use or definition of an identifier, an error message, a config key. Set defines " +
          "to get only where a name is defined rather than everywhere it appears. " +
          // A find for a guessed signature returns nothing and sends the model
          // to a regex Grep; the bare name with defines lists the declarations
          // on the first call.
          FIND_BY_BARE_NAME +
          // A flood keeps every place: the lines past the text budget come as
          // path and line numbers (`more`), and a line's text is a sql read.
          // A question about what each match does or relies on is answered
          // by the lines around it, so they come by default (findForm), and
          // the pages of a wide result are named so they come in one reply.
          ` Each match comes in the block of code it sits in, with the ${AUTO_CHUNK_CONTEXT} lines around it - the ` +
          "comment above it, the lines below - numbered as a file read is and merged where they meet, so what each " +
          "match does or relies on is in the result and no file need be opened. chunks: true carries whole blocks; " +
          "chunks: false the matching line alone, as grep -n does, and with context the lines before and after it " +
          "(grep -B/-A). When a result names further pages, ask for every one of them in the same reply with skip. " +
          "Never follow a find with a read per match. " +
          "A wide result lists every matching place: the first lines with their text, the rest by path and " +
          "line after them; a line's text is one sql statement away, and the per-file counts count them all. " +
          "A count per project or per file - which projects use X, how many times each - is one sql statement, " +
          "never a shell pipeline: " +
          PER_PROJECT_COUNT +
          " Not for a file you already know - read it, with every other file you need, in one read call, or its lines are " +
          `one sql statement away (SELECT start_line, content FROM ${TABLE} WHERE path = '...' ORDER BY start_line). ` +
          "For meaning or 'how does X work' use search; for rankings use sql. " +
          "Several finds at once: pass queries. " +
          "The result includes a 'usage' field, a one-line receipt of tokens returned, matches and files."),
        inputSchema: {
          query: z
            .string()
            .min(1)
            .optional()
            .describe(
              "The exact text to find, as it appears in the code - an identifier, a string, a key. Never a " +
                "signature or a line you have not read: one character off and nothing matches.",
            ),
          queries: z
            .array(z.string().min(1))
            .max(BATCH_MAX)
            .optional()
            .describe(
              "Several exact strings in one call, found at the same time; the results come back in the " +
                "same order, each under its query. Use it in place of one call per string.",
            ),
          ignoreCase: z
            .boolean()
            .optional()
            .describe("Match regardless of letter case. Default false: case-sensitive, like grep."),
          defines: z
            .boolean()
            .optional()
            .describe(
              "Keep only lines inside a definition of the query - where the name is declared, not every " +
                "place it is used. Answers 'where is X defined' in one call instead of reading use sites " +
                "until one turns out to be the declaration. The result reports definedFrom, how many " +
                "matching lines there were before the filter.",
            ),
          under: z
            .string()
            .optional()
            .describe(
              "Repo-relative path prefix to scope to - one repository of a workspace, one subtree of a " +
                "monorepo, one directory. The total and the per-file counts then describe that subtree, " +
                "and the result echoes `under` so the numbers are not mistaken for the whole repository. " +
                "Reach for it when a common name would return thousands of lines across everything: " +
                "scoping is exact here, because find retrieves every match and cuts afterwards.",
            ),
          limit: z
            .number()
            .int()
            .positive()
            .max(MAX_FIND_LIMIT)
            .default(DEFAULT_FIND_LIMIT)
            .describe(
              "Matching lines one result carries at most: a page, not a cap on the find. With more than this, the " +
                "result names the skip of each following page; the result reports the total either way.",
            ),
          question: z.string().optional().describe(RERANK_QUESTION_PARAM),
          context: z
            .number()
            .int()
            .min(0)
            .max(MAX_FIND_CONTEXT)
            .optional()
            .describe(
              `Lines around each match to carry. Unset, each match comes in its block with ${AUTO_CHUNK_CONTEXT} lines ` +
                "around it. With chunks true, each block keeps this many lines around its matches; given alone or " +
                "with chunks false, the matching line comes with this many lines before and after it, as grep -B/-A " +
                "shows. Up to 20; more than a few matches with context is a wide result.",
            ),
          chunks: z
            .boolean()
            .optional()
            .describe(
              `Unset, each match comes in the block of code it sits in, trimmed to ${AUTO_CHUNK_CONTEXT} lines around ` +
                "it, its lines numbered. true: the whole block - the chunk the index holds it in - for the body " +
                "around a match; past two pages of whole blocks they are trimmed too, and the result says so. " +
                "false: the matching line alone, as grep -n writes it - for a list of places or a count. A block " +
                "holding several matches comes once, and overlapping blocks are not repeated. The text budget " +
                "still applies; the matches of blocks past it are listed by path and line.",
            ),
          skip: z
            .number()
            .int()
            .min(0)
            .optional()
            .describe(
              "Matching lines to pass over before this result starts: the next page of a find its budget cut. A " +
                "result that could not carry every match names the skip of each following page; ask for all of " +
                "them in one reply, one call each, rather than one find per file.",
            ),
          path: z
            .string()
            .optional()
            .describe(
              "Absolute path to the repository root to search. Defaults to the server's configured root; " +
                "set it to target a specific repo when a session spans more than one. This is a different " +
                "index; `under` narrows within one.",
            ),
        },
      },
      // `question` is in the schema as it was, and read by nothing here: the
      // find over the code index is local, complete and unranked.
      async (args) => batched("find", args, async ({ query, ignoreCase, defines, under, limit, context, chunks, skip, path, share }) => {
        let ctx: RepoCtx;
        try {
          ctx = repoFor(path);
        } catch (err) {
          return fail((err as Error).message);
        }
        const ensured = await localIndex(ctx);
        if ("failed" in ensured) return ensured.failed;
        const { handle, autoIndexed } = ensured;
        if (!autoIndexed) maybeAutoSync(ctx); // a fresh build is already current
        try {
          const t0 = performance.now();
          // A batch shares the one text budget between its queries; the
          // pages a result names are worked out for calls of their own.
          const form = findForm(chunks, context);
          const result = await find(handle, query, { ignoreCase, defines, under, limit, context: form.context, chunks: form.chunks, skip, share });
          const listed = result.matches.length + (result.more ?? []).reduce((n, m) => n + m.lines.length, 0);
          const hint =
            findHint(query, result.total, Boolean(defines), result.matches.length, listed, Boolean(result.blocks), result.pages, result.skip) ??
            undefined;
          const noted = autoIndexed ? autoIndexNote(autoIndexed) : undefined;
          const tookMs = Math.round((performance.now() - t0) * 1000) / 1000;
          const aroundByDefault = form.aroundByDefault;
          // Written as grep writes it (`renderFind`); the receipt prices that
          // text, since it is what was returned, and rides on its last line.
          let usage: string | undefined;
          if (receiptOn) {
            const entry = findEntry(result, false, renderFind(result, { hint, autoIndexed: noted?.note, tookMs, aroundByDefault }));
            recordUsage(ctx.dir, entry);
            usage = formatReceipt(entry, session);
          }
          return ok(
            {
              ...result,
              ...(hint ? { hint } : {}),
              ...(noted ? { auto_indexed: noted } : {}),
              took_ms: tookMs,
              ...(usage ? { usage } : {}),
            },
            renderFind(result, { hint, autoIndexed: noted?.note, tookMs, usage, aroundByDefault }),
          );
        } catch (err) {
          return fail(`find failed: ${(err as Error).message}`);
        }
      }),
    );
  }

  server.registerTool(
    "sql",
    {
      title: "SQL over the code index",
      annotations: READ_ONLY,
      description: sqlDescription,
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("A single read-only SELECT or WITH statement. May use search table functions and {{name}} vector placeholders."),
        queries: z
          .array(z.string().min(1))
          .max(BATCH_MAX)
          .optional()
          .describe(
            "Several statements in one call, run at the same time and sharing embed and question; the " +
              "results come back in the same order, each under its statement. Use it in place of one " +
              "call per statement.",
          ),
        embed: z
          .record(z.string(), z.string())
          .optional()
          .describe('Map of placeholder name → query text, embedded server-side. E.g. {"q":"vector indexing"} fills {{q}}.'),
        question: z
          .string()
          .optional()
          .describe(
            "The question these rows are meant to answer, in the words it was asked. Used only to check " +
              "the rows against it - the result's 'validation' then says whether they answer it and what " +
              "is missing if not.",
          ),
        path: z
          .string()
          .optional()
          .describe(
            "Absolute path to the repository root to query. Defaults to the server's configured root; " +
              "set it to target a specific repo when a session spans more than one.",
          ),
      },
    },
    async (args) => batched("sql", args, async ({ query: written, embed, question, path }) => {
      let ctx: RepoCtx;
      try {
        ctx = repoFor(path);
      } catch (err) {
        return fail((err as Error).message);
      }
      const embeds = embed as Record<string, string> | undefined;
      // A query placeholder spelled close to the platform's `{{q:"..."}}` is
      // read as it, before anything else reads the statement: the checks
      // below, the routing, the platform and the verdict all see the one
      // statement that runs (core/searcher.ts). Only where a platform is
      // behind the context: the platform's form is the platform's alone, so
      // a statement for the local index stays as written, and the engine's
      // error, if it fails, names what the caller wrote.
      const query = ctx.hosted ? normalizeQueryPlaceholders(written) : written;
      // What the checks on the statement's text read: the statement without
      // its comments, since a search call or an ORDER BY named in one would
      // read to the top-k check and the row ranking as if the statement
      // wrote it. The statement itself runs with them - the engine reads
      // its own comments.
      const code = withoutComments(query);
      // The read-only guard first, before any check reads the statement or
      // the platform is asked anything about it; runSql and runSqlRows hold
      // it again where the statement runs.
      try {
        guardSql(query);
      } catch (err) {
        return fail(`sql failed: ${(err as Error).message}`);
      }
      // A GROUP BY over a ranked search's small top k ranks a share of those
      // rows, not the corpus; refused with the shapes that do, on every path
      // (core/topk-aggregate.ts). The one shape behind every ranking the
      // Infino arm lost on the 2026-09-24 panel, warned against in the text
      // above and written anyway by every caller family.
      const topK = topKAggregateRefusal("sql", code);
      if (topK) return fail(topK);
      // The chunks table's statement runs on the platform when it embeds a
      // query, whatever else is configured: a `{{q}}` is a vector function's,
      // the platform embeds it with the table's own model, and the local side
      // is lexical - a plain statement stays local (owner, 2026-09-09: "all
      // vector search happens on the cloud ... only pure sql runs locally").
      // Until 2026-09-12 every such statement ran on the local index. On the
      // engine corpus that ranked against the old local vectors while the
      // tool read as hosted; on a corpus whose local index was built
      // keyword-only (OpenSearch, in the side-by-side demo) it failed every
      // hybrid_search the model wrote, and the arm was graded on the keyword
      // fallback. Same readiness probe as search: the table has to be there.
      if (ctx.hosted && embedsAQuery(query)) {
        const notReady = await platformNotReady("sql", ctx);
        if (notReady) return notReady;
        return sqlOnPlatform(ctx, query, embeds, question);
      }
      // No account, and the statement embeds a query: there is nowhere for
      // it to run. The local index carries no vector column at all - only
      // the platform's copy ever does (see wantsLocalEmbed above) - so
      // refuse plainly rather than let the engine fail on a missing column.
      if (!ctx.hosted && embedsAQuery(query)) {
        if (signedIn) return fail(`sql: ${SIGNED_IN_ROOT}`);
        return fail(
          "this statement embeds a query (hybrid_search/vector_search), which needs an account - " +
            "there is no local vector index. Use bm25_search or token_match for keyword ranking instead. " +
            `${noAccountSteps()}.`,
        );
      }
      const ensured = await localIndex(ctx);
      if ("failed" in ensured) return ensured.failed;
      const { handle, autoIndexed } = ensured;
      if (!autoIndexed) maybeAutoSync(ctx); // a fresh build is already current
      try {
        const t0 = performance.now();
        // Numbered where the projection places the text, so a line cited out
        // of a SQL row is read off the row rather than counted. Numbered
        // before the receipt, not after: a receipt is only worth having if it
        // is the thing that was returned, and these rows are what the caller
        // gets.
        // Ranked the same way the platform path's rows are: an ordered
        // result carries each row's place in its order (core/facts.ts).
        const raw = await runSql(handle, getEmbedder(), query, embed as Record<string, string> | undefined);
        const rows = rankRows(raw.map(numberRowLines), code);
        const partial = partialIndex(handle.manifest);
        // The platform's own retrieval contract, applied to these rows before
        // they go back. The answering loop gates every query it runs on this
        // check; a caller writing its own SQL has the same problem and could
        // not ask. Attached to the result rather than offered as a tool
        // because a check the model may call is a check the model declines -
        // measured on the card tool the same day (2026-09-11).
        //
        // `question` is not the SQL: the statement's own text counts for
        // nothing here, which is the defect the check exists to catch. With
        // no question the aggregate half still applies, and that is the half
        // that matters for a ranking or a count - the case where a statement
        // runs, returns a row of zeros, and reads as an answer.
        const { verdict, telemetry } = await platformVerdict(ctx, query, rows, question);
        let usage: string | undefined;
        if (receiptOn) {
          const entry = sqlEntry(query, rows);
          // The validate call's metered Read Tokens: filed so "our charge"
          // reflects what the platform actually billed for this sql.
          if (telemetry) entry.platform = telemetry;
          recordUsage(ctx.dir, entry);
          usage = formatReceipt(entry, session);
        }
        const held = budgetSqlRows(rows, (row) => jsonify(row).length);
        const hint = sqlBudgetHint(rows.length, held.budget);
        return ok({
          rows: held.rows,
          ...(hint ? { hint } : {}),
          ...(verdict ? { validation: verdict } : {}),
          ...(partial ? { partial } : {}),
          ...(autoIndexed ? { auto_indexed: autoIndexNote(autoIndexed) } : {}),
          took_ms: Math.round((performance.now() - t0) * 1000) / 1000,
          ...(usage ? { usage } : {}),
        });
      } catch (err) {
        return fail(`sql failed: ${(err as Error).message}`);
      }
    }),
  );

  // The files the index named, read whole: several in one call. Without it,
  // once the index has named the files, the caller reads them with its own
  // Read one per turn, each turn re-sending the transcript. (The
  // registration keeps the indentation it had inside its old condition.)
  {
    server.registerTool(
      "read",
      {
        title: "Read files the index named (several at once)",
        annotations: READ_ONLY,
        description: readDescription(),
        inputSchema: {
          paths: z
            .array(z.string().min(1))
            .min(1)
            .max(READ_PATHS_MAX)
            .describe("Repo-relative paths, as find, search and sql cite them - every file you want, in one call."),
          from: lineOrLines
            .optional()
            .describe("First line to return, in every file named - or a list, one per range, paired with to. Default 1."),
          to: lineOrLines
            .optional()
            .describe("Last line to return, in every file named - or a list, one per range, paired with from. Default the end."),
          path: z
            .string()
            .optional()
            .describe(
              "Absolute path to the repository root to read from. Defaults to the server's configured root; " +
                "set it to target a specific repo when a session spans more than one.",
            ),
        },
      },
      async ({ paths, from, to, path }) => {
        let ctx: RepoCtx;
        try {
          ctx = repoFor(path);
        } catch (err) {
          return fail((err as Error).message);
        }
        let ranges: ReturnType<typeof readRanges>;
        try {
          ranges = readRanges(from, to);
        } catch (err) {
          return fail(`read failed: ${(err as Error).message}`);
        }
        const ensured = await localIndex(ctx);
        if ("failed" in ensured) return ensured.failed;
        const { handle, autoIndexed } = ensured;
        if (!autoIndexed) maybeAutoSync(ctx); // a fresh build is already current
        try {
          const t0 = performance.now();
          const files = await readFiles(handle, paths, { ranges, budget: readBudget(paths) });
          const got = readHits(files).filter((f) => f.lines !== "");
          let usage: string | undefined;
          if (receiptOn) {
            const entry = readEntry(got);
            recordUsage(ctx.dir, entry);
            usage = formatReceipt(entry, session);
          }
          const next = readNextCalls(files);
          return ok({
            files,
            ...(next.length > 0 ? { next } : {}),
            ...(autoIndexed ? { auto_indexed: autoIndexNote(autoIndexed) } : {}),
            took_ms: Math.round((performance.now() - t0) * 1000) / 1000,
            ...(usage ? { usage } : {}),
          });
        } catch (err) {
          return fail(`read failed: ${(err as Error).message}`);
        }
      },
    );
  }

  if (apiTools && hosted) {
    // The platform's citation pass as a tool (CX_API_TOOLS), with no
    // cold-start retries: a model asking for a check waits on the answer,
    // not on a database coming up.
    const apiDb = hostedDbFor(hosted, { ...hostedOptions, coldStartSecs: 0 });

    // The registration keeps the indentation it had inside its old condition.
    {
      server.registerTool(
        "cite",
        {
          title: "Check and repair an answer's citations, grade each cited sentence",
          annotations: READ_ONLY,
          description:
            "Check an answer's citations against the index: every path:line and path:start-end in your draft " +
            "is checked against the rows of the cited file, repaired where the index says it belongs, and each " +
            "cited sentence is graded against the lines it cites. Returns the answer as it stands after the " +
            "pass, how many citations held, what was repaired or could not be placed, and the grades. Run it " +
            "on your draft before you reply, and reply with the answer it returns.",
          inputSchema: {
            answer: z.string().min(1).describe("The answer you drafted, with its citations as you wrote them."),
            question: z.string().optional().describe("The question the answer answers, shown to the grader beside each claim."),
          },
        },
        async ({ answer, question }: { answer: string; question?: string }) => {
          try {
            const result = await apiDb.cite({ table: TABLE, column: CONTENT_COLUMN, answer, ...(question ? { question } : {}) });
            return ok(result as Record<string, unknown>);
          } catch (err) {
            return fail(`cite failed: ${(err as Error).message}${refusalHint(err)}`);
          }
        },
      );
    }
  }

  const transport = serveOptions.transport ?? new StdioServerTransport();
  await server.connect(transport);
  const manifest: Manifest | undefined = readManifest(indexDir(defaultRoot));
  // The platform's host and its embedder, never the key. The table's
  // readiness is not probed here: a cold database can take a while to answer,
  // and the first platform tool call reports "no chunks table" itself.
  const platform = hosted ? `, ${TABLE} table also at ${hostedLabel(hosted)} (embedder there: ${platformEmbedderInfo()})` : "";
  console.error(
    `code-context MCP server ready on ${serveOptions.transport ? "its transport" : "stdio"} (default root: ${defaultRoot}, index: ${
      manifest ? `${manifest.chunks} chunks, vectors ${manifest.vectors}` : "none yet"
    }, embedder: ${embedderInfo()}${platform}; tools accept an optional 'path' to target other repos)`,
  );
}
