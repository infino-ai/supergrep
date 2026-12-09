// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The `ask` tool's request and result: one question handed to the platform's
// retrieval loop over the code index's platform copy (`POST
// /v1/sub_agent/{database}`), which answers with facts - the first k rows of
// the statement that validated, and that statement verbatim - and never with
// text a model wrote. This file builds the request and turns the response
// into the tool result: the statement, the rows that name a place in the
// code as search-shaped hits, the other rows as aggregate rows, and the
// platform's coverage of the statement's result. The loop's billed inference
// travels beside the result, to the usage ledger.

import type { HostedDb, RowRecord } from "./hosted.js";
import { DEFAULT_SEARCH_K } from "./config.js";
import { jsonify } from "./json.js";
import { citeOf, normalizeUnder, numberLines } from "./searcher.js";

/** Place-naming rows kept in one result: as many as a search returns by
 * default, so an ask's hits cost the caller what a search's do. The platform
 * retrieves and ranks more than this before answering; `hitsTotal` says what
 * was cut. */
export const MAX_HITS = DEFAULT_SEARCH_K;

/** Aggregate rows (a count or rank per path) kept in one result: small rows,
 * so a longer list still costs less than a few hits, but a ranking past
 * fifty paths is a survey, not an answer. */
export const MAX_ROWS = 50;

/** Characters kept of a hit's content: search's own cap on a chunk, so an
 * ask hit reads exactly like a search hit. */
export const HIT_CONTENT_CHARS = 4000;

/** Rows a cut result is completed to at most (`completeTruncated`). The
 * platform returns the first k of a statement's rows; when the statement
 * matched a few more, the client reads them with the statement so the caller
 * sees every row rather than a sample. Past this many the result is a
 * survey, and the caller is handed the statement to run or narrow instead.
 * With `REST_CONTENT_CHARS` this bounds a completed result at about 10 hits
 * of 4,000 characters and 40 of 200 (some 48 KB), so several asks in one
 * reply stay affordable. */
export const COMPLETE_ROWS_CAP = 50;

/** Characters of content a hit past the platform's first k keeps: enough to
 * say what the row is, with its place named so the caller reads it whole
 * when it matters. The first k keep `HIT_CONTENT_CHARS`. */
export const REST_CONTENT_CHARS = 200;

/** The platform's `terminate` value for a loop whose statement validated. */
export const TERMINATE_ANSWERED = "answered";

/** The platform's `terminate` value for a loop that tried its attempts and
 * validated no statement; `error` then carries the model's account of why. */
export const TERMINATE_ESCALATED = "escalated";

/** The row columns a hit is built from: the chunks table's path and line
 * range, its text, and the two descriptors search hits also carry. */
const COL_PATH = "path";
const COL_START_LINE = "start_line";
const COL_END_LINE = "end_line";
const COL_CONTENT = "content";
const COL_SYMBOL = "symbol";
const COL_LANG = "lang";
/** A fact the loop's `find` made: the matched line and its own number in the
 * file, in place of a chunk's content. */
const COL_LINE = "line";
const COL_FILE_LINE = "file_line";

/** The columns every fact is asked to carry beside its text and score: the
 * ones that place it in the code, so every fact can be cited, and the
 * definition the row holds, so a citation can be checked against it. */
export const FACT_PROJECTION: readonly string[] = [COL_PATH, COL_START_LINE, COL_END_LINE, COL_SYMBOL];

/** A statement the client can run again with `querySql` to read past the
 * first k: SQL. The loop's statement can also be its own `find(...)`, which
 * only the loop runs. */
const SQL_STATEMENT = /^\s*(select|with)\b/i;

/** Why a loop ended without facts, in the caller's terms: each maps a
 * platform `terminate` value to the reason. */
const NO_ANSWER_REASONS: Record<string, string> = {
  [TERMINATE_ESCALATED]: "the retrieval agent found no query that answers this",
  turn_cap: "the retrieval agent ran out of turns without an answer - the facts are what it read before stopping",
  wall_cap: "the retrieval agent ran out of time without an answer - the facts are what it read before stopping",
  error: "the retrieval agent's model endpoint failed",
};

/** What the caller is told when there are no facts. */
const NO_ANSWER_HINT = "ask again more narrowly, or use find or search";

export interface RetrievalAgentRequest {
  question: string;
  /** Repo-relative path prefix the question is about, read the way `find`
   * reads its own. Absent asks about the whole repository. It reaches the
   * loop as an instruction, not a filter (`scopeContext`). */
  under?: string;
  /** The hosted table the question is about, sent as the platform's `table`
   * so the loop is shown that table's card alone: a database can hold more
   * than one table, and the loop picks among the cards it is shown. */
  table?: string;
}

export interface RetrievalAgentBudget {
  /** Model turns the loop may take (the platform lowers a value above its
   * own cap); absent leaves the platform's budget in force. */
  maxTurns?: number;
  /** Wall clock for the loop, in seconds (likewise capped by the platform). */
  maxWallSecs: number;
  /** Facts asked for, and the most hits kept in the result; MAX_HITS when absent. */
  k?: number;
}

/** The platform's sub_agent route, as `runRetrievalAgent` calls it. */
export type SubAgentClient = Pick<HostedDb, "subAgent">;

/** The `context` field of a sub_agent request: the scope sentence when the
 * call names one, and no field otherwise. The sub_agent request has no path
 * field, so free text beside the question is the only way to carry a prefix:
 * the loop is asked to hold to it and nothing on the platform makes it. A
 * scoped result is therefore not a guarantee that every fact came from inside
 * the prefix, which is why the result echoes `under`. */
function scopeContext(under: string | undefined): { context: string } | Record<string, never> {
  if (under === undefined) return {};
  return { context: `Scope: answer only from files whose repo-relative path starts with \`${under}\` - ignore everything outside that prefix.` };
}

/** One row that names a place in the code: a search hit's shape, so the
 * caller cites it as path:line and answers from the content. */
export interface RetrievalAgentHit {
  /** The place written as a citation (`citeOf` in searcher.ts), first on the
   * hit as it is on a search hit. */
  cite: string;
  path: string;
  startLine: number;
  endLine: number;
  content: string;
  symbol?: string;
  lang?: string;
}

/** How much of the statement's result the platform returned: the facts are
 * its first k rows. */
export interface RetrievalAgentCoverage {
  rowsTotal: number;
  rowsReturned: number;
  truncated: boolean;
  /** True when the platform ranked the facts against the question before
   * returning the first k; absent when the statement's own order stands. */
  ranked?: boolean;
}

/** What the `ask` tool returns: the facts, never a summary. */
export interface RetrievalAgentResult {
  /** The statement whose rows are the facts, verbatim (SQL, or the loop's
   * own `find(...)`), when one validated. */
  sql?: string;
  /** How much of the statement's result the platform returned. */
  coverage?: RetrievalAgentCoverage;
  /** The facts that name a place in the code, one per path:start_line, the first MAX_HITS. */
  hits: RetrievalAgentHit[];
  /** The other facts - aggregates such as a count or a rank per path, or rows
   * without the place columns - with their scalar columns as returned; the
   * first MAX_ROWS. */
  rows: RowRecord[];
  /** Distinct hits and rows among the facts before the caps. */
  hitsTotal: number;
  rowsTotal: number;
  /** Present when the loop found no statement that answers: why, in the
   * platform's words (on `escalated`, the model's own account). */
  error?: string;
  /** Present when the platform accepted the statement but its audit could
   * not run: the platform's account of why. */
  unaudited?: string;
  /** Echoed when `under` scoped the question, so the facts are not read as
   * the whole repository's. */
  under?: string;
  /** Present when the client read the rows past the platform's first k with
   * the statement (`completeTruncated`): says so, and that those rows carry
   * a shorter content. */
  completed?: string;
  /** Present when the statement matched more rows than a result is completed
   * to, the rest could not be read, or the statement is not SQL: how many,
   * and what to do for the rest. */
  more?: string;
}

/** What the loop was billed for, for the usage ledger: never part of the
 * tool result. The platform reports one number, the prompt and completion
 * tokens of every model call the loop made together. */
export interface RetrievalAgentSpend {
  inferenceTokens: number;
}

/** One run: the tool result and, beside it, the spend. */
export interface RetrievalAgentRun {
  result: RetrievalAgentResult;
  spend: RetrievalAgentSpend;
}

/** The facts in a set of rows, split into hits and aggregate rows. */
export interface Facts {
  hits: RetrievalAgentHit[];
  rows: RowRecord[];
  hitsTotal: number;
  rowsTotal: number;
}

/** Hand the platform's retrieval loop one question and return its facts.
 * Retryable platform states are handled inside the client; a terminal
 * failure (no agent configured, a refused key) surfaces as its error. */
export async function runRetrievalAgent(
  hosted: SubAgentClient,
  request: RetrievalAgentRequest,
  budget: RetrievalAgentBudget,
): Promise<RetrievalAgentRun> {
  const k = budget.k ?? MAX_HITS;
  const under = normalizeUnder(request.under);
  const response = await hosted.subAgent({
    question: request.question,
    ...scopeContext(under),
    k,
    projection: [...FACT_PROJECTION],
    ...(budget.maxTurns !== undefined ? { max_turns: budget.maxTurns } : {}),
    max_wall_secs: budget.maxWallSecs,
    ...(request.table !== undefined ? { table: request.table } : {}),
  });
  const run = retrievalAgentRunFrom(response, k);
  return under === undefined ? run : { ...run, result: { ...run.result, under } };
}

/** The result with every row of its statement, when the platform returned
 * only the first k and the rest are few enough to read (`COMPLETE_ROWS_CAP`):
 * `read` runs the statement again as it stands, and the rows not already in
 * the result follow the platform's ranked first k, in the statement's order,
 * their content cut to `REST_CONTENT_CHARS`. The platform has no cursor to
 * page with, so running the validated statement again is the one way to read
 * past k. `read` is called at most once, and only here; a caller that meters
 * it knows from that call whether it ran. A statement that is not SQL, that
 * matched more than the cap, or that fails on the second run leaves the
 * result as it was, with `more` saying how to get the rest. A result that was
 * not cut, or carries no statement, is returned as it is. */
export async function completeTruncated(
  read: (statement: string) => Promise<RowRecord[]>,
  result: RetrievalAgentResult,
): Promise<RetrievalAgentResult> {
  const coverage = result.coverage;
  if (!coverage?.truncated || !result.sql) return result;
  const statement = result.sql;
  const counted = `${coverage.rowsTotal} rows matched and ${coverage.rowsReturned} are here`;
  if (!SQL_STATEMENT.test(statement)) {
    return { ...result, more: `${counted}; the statement is the retrieval agent's own find, not SQL, so ask again more narrowly or run find for every match: ${statement}` };
  }
  const rest = (why: string): RetrievalAgentResult => ({
    ...result,
    more: `${counted}${why}; every row is one sql call away - run the statement as it stands, or narrow it: ${statement}`,
  });
  if (coverage.rowsTotal > COMPLETE_ROWS_CAP) return rest(` (a result is completed to ${COMPLETE_ROWS_CAP} at most)`);
  let all: RowRecord[];
  try {
    all = await read(statement);
  } catch (err) {
    return rest(` (reading the rest failed: ${(err as Error).message})`);
  }
  const found = factsFrom(all, COMPLETE_ROWS_CAP, COMPLETE_ROWS_CAP);
  const seenHits = new Set(result.hits.map((h) => `${h.path}:${h.startLine}`));
  // jsonify: a platform row's 64-bit cells are bigints (`keepBigIntegers`).
  const seenRows = new Set(result.rows.map((r) => jsonify(r)));
  const hits = [...result.hits];
  for (const hit of found.hits) {
    const key = `${hit.path}:${hit.startLine}`;
    if (seenHits.has(key)) continue;
    seenHits.add(key);
    hits.push({ ...hit, content: hit.content.slice(0, REST_CONTENT_CHARS) });
  }
  const rows = [...result.rows];
  for (const row of found.rows) {
    const key = jsonify(row);
    if (seenRows.has(key)) continue;
    seenRows.add(key);
    rows.push(row);
  }
  const added = hits.length - result.hits.length + (rows.length - result.rows.length);
  if (added === 0) return rest(" (the second run returned no row that was not already here)");
  return {
    ...result,
    coverage: { ...coverage, rowsReturned: coverage.rowsReturned + added, truncated: false },
    hits,
    rows,
    hitsTotal: Math.max(result.hitsTotal, hits.length),
    rowsTotal: Math.max(result.rowsTotal, rows.length),
    completed:
      `the platform returned the first ${coverage.rowsReturned} of ${coverage.rowsTotal} rows the statement matched; ` +
      `the client ran the statement again and the other ${added} follow them, so every matching row is here ` +
      `(rows past the first ${coverage.rowsReturned} keep ${REST_CONTENT_CHARS} characters of content; read one whole with read or sql by its place)`,
  };
}

/** The fact rows of a response: each entry of `facts` carries its row as a
 * record. An entry of another shape contributes nothing. */
export function factRowsOf(response: unknown): RowRecord[] {
  const facts = asRecord(response).facts;
  if (!Array.isArray(facts)) return [];
  const rows: RowRecord[] = [];
  for (const raw of facts) {
    const row = asRecord(raw).row;
    if (typeof row === "object" && row !== null && !Array.isArray(row)) rows.push(row as RowRecord);
  }
  return rows;
}

/** The response's coverage of the statement's result, when it carries one. */
function coverageOf(response: unknown): RetrievalAgentCoverage | undefined {
  const c = asRecord(asRecord(response).coverage);
  if (!isFiniteNumber(c.rows_total) || !isFiniteNumber(c.rows_returned)) return undefined;
  const coverage: RetrievalAgentCoverage = { rowsTotal: c.rows_total, rowsReturned: c.rows_returned, truncated: c.truncated === true };
  // The platform names what ranked the facts when it did; the client keeps
  // only that it happened.
  if (typeof c.ranker === "string" && c.ranker.length > 0) coverage.ranked = true;
  return coverage;
}

/** The run for one platform response. A loop that found no statement is
 * still a result, not a tool error: `error` says why, and the caller decides
 * what to do next. A body that is not an agent response at all (no
 * `terminate`) is the one thing that throws. */
export function retrievalAgentRunFrom(response: unknown, maxHits: number = MAX_HITS): RetrievalAgentRun {
  const body = asRecord(response);
  if (typeof body.terminate !== "string") {
    throw new Error("ask: the platform's response is not an agent result (no `terminate` field)");
  }
  const terminate = body.terminate;
  const statement = typeof body.statement === "string" && body.statement.length > 0 ? body.statement : undefined;
  const coverage = coverageOf(body);
  const result: RetrievalAgentResult = {
    ...(statement ? { sql: statement } : {}),
    ...(coverage ? { coverage } : {}),
    ...factsFrom(factRowsOf(body), maxHits),
  };
  if (terminate !== TERMINATE_ANSWERED) result.error = `${noAnswerMessage(terminate, body.error)} - ${NO_ANSWER_HINT}`;
  const unaudited = unauditedOf(body);
  if (unaudited) result.unaudited = unaudited;
  // The billed count is `inference_tokens`; a platform from before that name
  // sends it as `model_tokens`.
  const spend: RetrievalAgentSpend = {
    inferenceTokens: numberField(body.inference_tokens !== undefined ? body.inference_tokens : body.model_tokens),
  };
  return { result, spend };
}

/** The platform's account of an audit that could not run: its `unaudited`
 * field as a reason, or a bare `true` when it gives none. Undefined means the
 * audit ran, or the response predates the field. */
function unauditedOf(body: Record<string, unknown>): string | undefined {
  const value = body.unaudited;
  if (typeof value === "string" && value.length > 0) return value;
  if (value === true) return "the platform did not say why";
  return undefined;
}

/** Why there are no facts: the platform's reason for the way the loop ended,
 * and its words when it has them. */
function noAnswerMessage(terminate: string, detail: unknown): string {
  const reason = NO_ANSWER_REASONS[terminate] ?? `the retrieval agent ended with "${terminate}"`;
  const words = typeof detail === "string" && detail.length > 0 ? `: ${detail}` : "";
  return `${reason}${words}`;
}

/** The fact rows split, in order: every row that names a place in the code
 * (path + start_line + end_line) becomes a hit with its content, one per
 * path:start_line; every other row with a scalar cell becomes an aggregate
 * row, one per distinct set of scalar cells. Hits are capped at `maxHits`,
 * rows at `maxRows`, and the totals count what was seen. */
export function factsFrom(rows: unknown[], maxHits: number = MAX_HITS, maxRows: number = MAX_ROWS): Facts {
  const hits: RetrievalAgentHit[] = [];
  const aggregates: RowRecord[] = [];
  const seenHits = new Set<string>();
  const seenRows = new Set<string>();
  for (const raw of rows) {
    const hit = hitFromRow(raw);
    if (hit) {
      const key = `${hit.path}:${hit.startLine}`;
      if (seenHits.has(key)) continue;
      seenHits.add(key);
      if (hits.length < maxHits) hits.push(hit);
      continue;
    }
    const row = scalarRow(raw);
    if (row === null) continue;
    // jsonify: a fact row's 64-bit cells are bigints (`keepBigIntegers`).
    const key = jsonify(row);
    if (seenRows.has(key)) continue;
    seenRows.add(key);
    if (aggregates.length < maxRows) aggregates.push(row);
  }
  return { hits, rows: aggregates, hitsTotal: seenHits.size, rowsTotal: seenRows.size };
}

/** A row as a hit, or null when it does not name a place in the code. The
 * content is cut at HIT_CONTENT_CHARS and numbered by line like a search
 * hit's, so a caller cites an ask hit and a search hit the same way. A fact
 * the loop's `find` made carries its matched line as `line`, with the line's
 * own number as `file_line`; that line, numbered where it sits, is the hit's
 * content. A row with the place columns and neither is a hit with empty
 * content: the citation is the fact. */
function hitFromRow(raw: unknown): RetrievalAgentHit | null {
  const row = asRecord(raw);
  const path = row[COL_PATH];
  const startLine = row[COL_START_LINE];
  const endLine = row[COL_END_LINE];
  if (typeof path !== "string" || !isFiniteNumber(startLine) || !isFiniteNumber(endLine)) return null;
  const fileLine = row[COL_FILE_LINE];
  const content =
    typeof row[COL_CONTENT] === "string"
      ? numberLines((row[COL_CONTENT] as string).slice(0, HIT_CONTENT_CHARS), startLine)
      : typeof row[COL_LINE] === "string"
        ? numberLines(row[COL_LINE] as string, isFiniteNumber(fileLine) ? fileLine : startLine)
        : "";
  const hit: RetrievalAgentHit = { cite: citeOf(path, startLine, endLine), path, startLine, endLine, content };
  if (typeof row[COL_SYMBOL] === "string" && row[COL_SYMBOL] !== "") hit.symbol = row[COL_SYMBOL] as string;
  if (typeof row[COL_LANG] === "string" && row[COL_LANG] !== "") hit.lang = row[COL_LANG] as string;
  return hit;
}

/** The scalar cells of a row (vectors and nested objects dropped), or null
 * when nothing scalar is left. */
function scalarRow(raw: unknown): RowRecord | null {
  const row = asRecord(raw);
  const out: RowRecord = {};
  let any = false;
  for (const [name, value] of Object.entries(row)) {
    if (isScalar(value) || value === null) {
      out[name] = value;
      any = true;
    }
  }
  return any ? out : null;
}

/** `value` as a record; anything else (null, an array, a scalar) is empty. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

const isFiniteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** A value that is a fact on its own: a string, number or boolean. */
const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/** A numeric field, 0 when absent or not a finite number. */
function numberField(value: unknown): number {
  return isFiniteNumber(value) ? value : 0;
}
