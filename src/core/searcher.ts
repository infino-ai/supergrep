// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The three retrieval doors, shared by the CLI and the MCP server:
//
//   find   - the grep door: every line containing an exact string, cited
//            path:line. Complete and unranked - "every place this appears"
//            is a different question from "the chunks most about it".
//   search - the finding door: one ranked pass fuses exact keyword matching
//            (BM25) with semantic similarity (vectors, RRF) once vectors are
//            ready; ranked keyword search until then. Hits carry chunk
//            content, so answers come straight from results.
//   sql    - the power door: read-only SQL over the index, built on the search
//            table functions (bm25_search / hybrid_search) composed with
//            GROUP BY, with {{name}} placeholders embedded server-side for the
//            vector functions.
//
// `find` runs against the LOCAL index (the in-process engine on the handle),
// and so do `search` and `sql` unless the MCP server is told otherwise. The
// platform table `search` reads is the same index in
// another place, and the doors reach for it in two cases: under
// CX_REMOTE_SEARCH the hosted table is the index, so `search` goes through
// `searchHosted` and every `sql` statement through `runSqlRows`; and a `sql`
// statement that embeds a query (`embedsAQuery`) goes through `runSqlRows`
// whenever a database is configured at all, because the platform embeds it
// with the table's own model and the local side is lexical. The row doors at
// the end of this file serve a hosted table of another shape. What a platform
// call cost goes to the usage ledger (hostedTelemetry), not into a result.

import { localDb, CONTENT_COLUMN, EMBEDDING_COLUMN, type IndexHandle } from "./context.js";
import { TABLE, DEFAULT_SEARCH_K, DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT } from "./config.js";
import type { Embedder } from "./embedder.js";
import type { Manifest } from "./manifest.js";
import type { CheckedRows, HostedCallInfo, HostedDb, ReadChecks, RowRecord } from "./hosted.js";
import { analyzerOf, analyzerTokens, hasIndexableToken, PLATFORM_DEFAULT_ANALYZER, type Analyzer } from "./analyzer.js";
import {
  ENGINE_ID_COLUMN,
  LOCAL_EMBEDDING_COLUMN,
  LOCAL_EMBEDDING_DIM,
  rowHit,
  sqlIdentifier,
  sqlLiteral,
  type TableDocument,
  type TableShape,
} from "./table-shape.js";
import { jsonify } from "./json.js";

// The analyzer mirror is re-exported from the door that uses it: `find`
// decides what the index can look up with `analyzerOf(handle.manifest)`, and
// the analyzer is always named - there is no default, because which one a
// table has depends on where the table lives (see analyzer.ts).
export { analyzerOf, analyzerTokens };

// The chunks table's text column lives with its vector column (context.ts);
// it is re-exported here because every door reaches for it as the searcher's.
export { CONTENT_COLUMN };

/** Refuse to embed a query with a model other than the one the index was
 * built with: a same-dimension swap would return silently wrong vector
 * results. Shared by every path that embeds a query (search, sql). Nothing to
 * check when the index recorded no model. */
function checkQueryEmbedder(manifest: Manifest, embedder: Embedder): void {
  const indexed = manifest.embedder;
  if (!indexed || indexed.model === embedder.model) return;
  throw new Error(
    `query embedder (${embedder.model}) does not match the index embedder (${indexed.model}) - ` +
      `set CX_EMBED_MODEL=${indexed.model} or re-run \`cx index\``,
  );
}

/** Set when the index omitted files over the cap - the index is incomplete, so
 * an absence in results is not proof of absence in the repo. */
export interface PartialIndex {
  filesSkipped: number;
  fileCap: number;
  note: string;
}

/** Build the partial-index marker from a manifest, or undefined when the whole
 * tree was indexed. Shared by search (below) and the SQL path (server-side),
 * so every query surfaces the same "results may be incomplete" signal. */
export function partialIndex(manifest: Manifest): PartialIndex | undefined {
  if (!manifest.truncatedFiles) return undefined;
  const cap = manifest.maxFiles ?? 0;
  return {
    filesSkipped: manifest.truncatedFiles,
    fileCap: cap,
    note:
      `${manifest.truncatedFiles} file(s) over the ${cap}-file cap were left out of the index, so ` +
      "results may be incomplete - a missing match is not proof it's absent. Raise CX_MAX_FILES " +
      "(CLI: --max-files) and re-index for full coverage.",
  };
}

// The bigint-safe JSON.stringify lives in json.ts so the hosted client can
// share it without importing this module (and the local engine with it); it
// is re-exported here for the callers that always found it on the searcher.
export { jsonify } from "./json.js";

/** The ledger's record of what a platform call behind a result
 * cost: the round trip of the answering request, the tokens the platform
 * metered and the bytes its egress meter recorded. Read right after the
 * call, while the client's last call is that one. Undefined when there is no
 * platform client, so callers spread it into the usage entry
 * unconditionally. Ledger-only: never part of a tool result. */
export function hostedTelemetry(handle: { hosted?: HostedDb }): CallTelemetry | undefined {
  return callTelemetry(handle.hosted?.lastCall());
}

/** What one platform call cost on the wire, as the ledger keeps it. */
export interface CallTelemetry {
  rttMs: number;
  readTokens?: number;
  writeTokens?: number;
  resultBytes?: number;
}

/** One platform call's telemetry (`HostedDb.lastCall`, read right after
 * the call), as the ledger keeps it; undefined without one. */
export function callTelemetry(info: HostedCallInfo | null | undefined): CallTelemetry | undefined {
  if (!info) return undefined;
  return {
    rttMs: info.rttMs,
    ...(info.readTokens !== undefined ? { readTokens: info.readTokens } : {}),
    ...(info.writeTokens !== undefined ? { writeTokens: info.writeTokens } : {}),
    // The bytes the platform's egress meter recorded for the response,
    // filed beside the tokens so a bill reads the metered figure.
    ...(info.resultBytes !== undefined ? { resultBytes: info.resultBytes } : {}),
  };
}

// --- search -----------------------------------------------------------------

export interface SearchHit {
  /** The hit's place written as a citation is written - `path:start-end`,
   * `citeOf` - so the form is on the hit itself and a caller copies the
   * path from it rather than composing one. See `citeOf` for the measured
   * need. First in the object, so it is the first thing read. */
  cite: string;
  path: string;
  startLine: number;
  endLine: number;
  lang: string;
  score: number;
  content: string;
  /** Definition name(s) in this chunk (e.g. "parseConfig"), when known. */
  symbol?: string;
  /** Set when content was capped - Read path:startLine-endLine for the rest. */
  truncated?: boolean;
  /** With `lines`: how many lines of the chunk carry a term of the query.
   * Zero means the chunk ranked on meaning alone and came back whole. Absent
   * on a whole-chunk hit. */
  matchedLines?: number;
}

/** What a search takes beyond its query and k. */
export interface SearchOptions {
  /** Return each hit as the lines of its chunk that carry a term of the
   * query, with LINE_CONTEXT lines either side, in place of the whole chunk.
   * See `focusLines` for why and for what a chunk with no such line does. */
  lines?: boolean;
}

/** Per-hit content cap: enough to answer "how does X work" from the hit
 * itself (a whole ~60-line chunk fits; only pathological chunks truncate). */
const HIT_CONTENT_CAP = 4000;

/** Lines kept either side of a term-bearing line when a hit is cut to its
 * matching lines: enough to show what the line sits in - the message above a
 * stack frame, the assertion below a test name - without bringing back the
 * chunk. Two is what the measurement below used; it was not swept. */
const LINE_CONTEXT = 2;

export interface SearchResult {
  query: string;
  /** "hybrid" once vectors are ready; "keyword" while they backfill. */
  ranking: "hybrid" | "keyword";
  hits: SearchHit[];
  note?: string;
  /** Present when the index omitted files over the cap - results may be incomplete. */
  partial?: PartialIndex;
}

const PROJECTION = ["path", "start_line", "end_line", "lang", "symbol", "content", "score"];

// A `search` and a `find` used to be rendered as the statement that produced
// them, so the platform's retrieval contract could judge their rows the way
// it judges the answering loop's. Measured 2026-09-11 and removed: the
// verdict on a ranked search cost quality (see VALIDATION_NOTE in the MCP
// server). `sql` sends the statement the caller actually wrote, so nothing
// renders one here any more.

/** The query's terms and the analyzer that made them, for a search that
 * returns its hits as matching lines (`SearchOptions.lines`). */
interface LineFocus {
  terms: readonly string[];
  analyzer: Analyzer;
}

/** A chunk cut to the lines that carry a term of the query, each with
 * LINE_CONTEXT lines either side, numbered with their own line in the file.
 *
 * A hit is a whole chunk, sixty lines or so, and the line that answers is
 * often one of them: the FAIL line of a test run, the frame of a trace, the
 * assignment a search for a name was after. Handing back the chunk spends the
 * caller's context on the other fifty-nine, and a caller with a budget - a
 * model reading a log, above all - gets fewer of the lines that matter for it.
 * Measured on LogDx-CI, thirty-five CI failure logs with the evidence lines
 * marked by hand, each log's chunks ranked against one fixed query, at a
 * fixed budget of lines returned per log: at 200 lines whole chunks
 * preserved 0.797 of the critical signals and these lines 0.853; at 300
 * lines 0.889. The best published method scores 0.823 at two and a half
 * times the context, and a grep over the whole log 0.841 at fourteen times.
 * `find` returns a matched line rather than its chunk for the same reason;
 * this is that idea inside a ranked result.
 *
 * Which lines match is decided by the index's own analyzer: a line carries a
 * term when the analyzer's tokens of the line include one of the analyzer's
 * tokens of the query, so `parse_config(` matches a query naming `config`
 * under `ascii_lower` and does not under `standard`, exactly as the keyword
 * half of the search itself would have matched it. No stopword list: the
 * terms are the caller's, and a term on every line selects every line.
 *
 * A chunk none of whose lines carries a term ranked on meaning alone. It comes
 * back whole, with `matchedLines` 0, because dropping it would hide the one
 * hit the vector half found, and cutting it to nothing would return a
 * citation with no text. The cap applies to the kept lines as it does to a
 * chunk, by whole lines, so a line is never cut in half. */
export function focusLines(
  content: string,
  startLine: number,
  focus: LineFocus,
): { content: string; matchedLines: number; truncated: boolean } {
  // Empty stays empty, as numberLines keeps it: a hit with a place and no
  // text has no line to number, and "1: " would invent one.
  if (content === "") return { content: "", matchedLines: 0, truncated: false };
  const lines = content.split("\n");
  const wanted = new Set(focus.terms);
  const keep = new Set<number>();
  let matchedLines = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!analyzerTokens(lines[i], focus.analyzer).some((t) => wanted.has(t))) continue;
    matchedLines += 1;
    for (let j = Math.max(0, i - LINE_CONTEXT); j <= Math.min(lines.length - 1, i + LINE_CONTEXT); j++) keep.add(j);
  }
  const chosen = matchedLines === 0 ? lines.map((_, i) => i) : [...keep].sort((a, b) => a - b);
  // Cut first, then number, as a whole chunk is: the cap is on the code, so
  // the prefixes never eat into how many lines a hit carries. By whole lines
  // here, since the kept lines need not be consecutive and a half line has
  // no number.
  const out: string[] = [];
  let chars = 0;
  let truncated = false;
  for (const i of chosen) {
    const next = chars + lines[i].length + (out.length > 0 ? 1 : 0);
    if (next > HIT_CONTENT_CAP && out.length > 0) {
      truncated = true;
      break;
    }
    out.push(`${startLine + i}${LINE_NUMBER_SEPARATOR}${lines[i]}`);
    chars = next;
  }
  return { content: out.join("\n"), matchedLines, truncated };
}

/** One engine row as a hit. Shared by the local and the hosted search so the
 * two cannot drift: a caller must not be able to tell from the shape of a hit
 * which index answered, or a run comparing them would be comparing the
 * mapping as well as the index. With `focus`, the hit is the chunk's matching
 * lines (focusLines) rather than the chunk. */
function toHit(r: Record<string, unknown>, focus?: LineFocus): SearchHit {
  const full = String(r.content);
  const path = String(r.path);
  const startLine = Number(r.start_line);
  const endLine = Number(r.end_line);
  const place = {
    cite: citeOf(path, startLine, endLine),
    path,
    startLine,
    endLine,
    lang: String(r.lang ?? ""),
    score: Number(r.score),
    ...(r.symbol ? { symbol: String(r.symbol) } : {}),
  };
  if (focus) {
    const focused = focusLines(full, startLine, focus);
    return {
      ...place,
      content: focused.content,
      matchedLines: focused.matchedLines,
      ...(focused.truncated ? { truncated: true } : {}),
    };
  }
  return {
    ...place,
    // Cut first, then number: the cap is on the code, so the prefixes never
    // eat into how much of the chunk a hit carries, and a prefix can never
    // be cut in half. The kept text is a prefix of the chunk either way, so
    // its lines still run consecutively from the chunk's first line.
    content: numberLines(full.slice(0, HIT_CONTENT_CAP), startLine),
    ...(full.length > HIT_CONTENT_CAP ? { truncated: true } : {}),
  };
}

/** The line focus for a query against a table of the given analyzer, or
 * undefined when the search returns whole chunks. */
function lineFocus(opts: SearchOptions, query: string, analyzer: Analyzer): LineFocus | undefined {
  return opts.lines ? { terms: analyzerTokens(query, analyzer), analyzer } : undefined;
}

/** `search` against the HOSTED index: the platform fuses both legs and embeds
 * the query with the column's own model, so this needs no local index, no
 * embedder and no vectors.
 *
 * Always "hybrid": the hosted table's embedding column is filled by the
 * platform at ingest, so the vector leg is there by construction - there is no
 * backfill window to warn about the way the local path has.
 *
 * No `partial` either. That marker means the LOCAL index skipped files over
 * its size cap; what the hosted table holds was decided when it was loaded,
 * and this caller has no way to know it. Reporting the local index's
 * completeness beside hosted hits would be a claim about the wrong index.
 *
 * `analyzer` is the hosted table's, for cutting hits to their matching lines
 * (`lines`): this side has no manifest of that table in hand, so the caller
 * names it, and a caller that cannot gets the platform's default for a bare
 * column. */
export async function searchHosted(
  hosted: Pick<HostedDb, "hybridSearch">,
  query: string,
  k = DEFAULT_SEARCH_K,
  opts: SearchOptions & { analyzer?: Analyzer; question?: string } = {},
): Promise<SearchResult> {
  // With the question, the platform's grader orders a wider pool and the
  // top k come back (ReadChecks), as for a search over a table's rows.
  const question = opts.question?.trim();
  const asked = question ? ([{ question, k }] as const) : ([] as const);
  const rows = await hosted.hybridSearch(TABLE, CONTENT_COLUMN, EMBEDDING_COLUMN, query, k, PROJECTION, ...asked);
  const focus = lineFocus(opts, query, opts.analyzer ?? PLATFORM_DEFAULT_ANALYZER);
  return { query, ranking: "hybrid", hits: onePerChunk(rows).map((r) => toHit(r, focus)) };
}

/** The rows of a search with one row per chunk: a build's load may cut a long
 * chunk into passages, each a row of its own with the chunk's path and lines,
 * and a search can return several of them. The first (best-ranked) stands
 * for the chunk. */
function onePerChunk(rows: RowRecord[]): RowRecord[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = `${String(r.path)}\n${String(r.start_line)}\n${String(r.end_line)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The vector leg of a search, or null for a keyword-only pass: the locally
 * embedded query when the index has vectors and an embedder is at hand;
 * nothing otherwise (no vector to fuse means the search stays
 * keyword-ranked). */
async function vectorLeg(manifest: Manifest, embedder: Embedder | null, query: string): Promise<number[] | null> {
  if (manifest.vectors !== "ready" || !embedder) return null;
  checkQueryEmbedder(manifest, embedder);
  const [vector] = await embedder.embed([query]);
  return vector;
}

export async function search(
  handle: IndexHandle,
  embedder: Embedder | null,
  query: string,
  k = DEFAULT_SEARCH_K,
  opts: SearchOptions = {},
): Promise<SearchResult> {
  const leg = await vectorLeg(handle.manifest, embedder, query);
  const ranking: "hybrid" | "keyword" = leg ? "hybrid" : "keyword";
  const table = localDb(handle).openTable(TABLE);
  const rows: Array<Record<string, unknown>> = leg
    ? table.hybridSearch(CONTENT_COLUMN, query, EMBEDDING_COLUMN, leg, k, { projection: PROJECTION })
    : table.bm25Search(CONTENT_COLUMN, query, k, { projection: PROJECTION });
  const focus = lineFocus(opts, query, analyzerOf(handle.manifest));
  return {
    query,
    ranking,
    hits: rows.map((r) => toHit(r, focus)),
    // The local table never gains vectors, so "none" is final rather than
    // pending: re-running `cx index` would not change it.
    ...(ranking === "keyword" && handle.manifest.vectors === "building"
      ? { note: "vectors not ready yet - keyword-ranked only (wait for the vector stage to finish)" }
      : ranking === "keyword" && handle.manifest.vectors === "none"
        ? { note: "keyword-ranked: the local index is keyword-only" }
        : {}),
    ...(() => {
      const partial = partialIndex(handle.manifest);
      return partial ? { partial } : {};
    })(),
  };
}

// --- find -------------------------------------------------------------------
//
// Two steps. The local index narrows to the chunks that hold every token of
// the query as a case-insensitive substring - `content ILIKE '%token%'` per
// token, ANDed, no scoring, no top-k - then the literal is verified line by
// line inside those chunks. A substring, not a token match: `standard` keeps
// `self.reconcile_tombstone_seqs` as one token, and a find for
// `reconcile_tombstone_seqs` must still reach it. The second step makes every
// hit a real occurrence of the exact text, and grep's line-based,
// case-sensitive semantics fall out of it.
//
// A hosted table of rows (findRows) still takes the platform's token match:
// a row is one long text with no line to verify, so the index's answer is the
// answer there.

export interface FindMatch {
  path: string;
  /** 1-based line number of the matching line. */
  line: number;
  /** The matching line; a line longer than FIND_LINE_CAP is cut to a window
   * around the match, with `...` marking each cut end. */
  text: string;
  /** Definition name(s) of the enclosing chunk (e.g. "parseConfig"), when known. */
  symbol?: string;
  /** The lines before and after the match from its own window, when the
   * caller asked for `context`: what grep -B/-A shows, without opening the
   * file. Each cut to FIND_LINE_CAP like the match itself. */
  before?: string[];
  after?: string[];
}

/** One line a block carries: its number in the file and its text, cut to
 * FIND_LINE_CAP. */
export interface FindBlockLine {
  line: number;
  text: string;
}

/** One block of code a chunks-mode find carries: the lines of the chunk that
 * holds its matches, numbered - all of them, or with `context` the ones near
 * a match. Overlapping windows are carried once: a line an earlier block in
 * the same file wrote is not written again. */
export interface FindBlock {
  path: string;
  /** First and last line carried, 1-based and inclusive. */
  start: number;
  end: number;
  /** Definition name(s) of the chunk, when known. */
  symbol?: string;
  /** The lines carried, in order; a gap in the numbers is lines left out. */
  lines: FindBlockLine[];
  /** The matching lines the block holds, in order. */
  hits: number[];
}

/** Matching lines in one file - the `grep -c` view. */
export interface FindFileCount {
  path: string;
  count: number;
}

export interface FindResult {
  query: string;
  ignoreCase: boolean;
  /** Matching lines in path then line order, cut at the limit, with their
   * text while the character budget lasts. In chunks mode, the matches whose
   * block is carried. */
  matches: FindMatch[];
  /** Chunks mode only: the blocks of code the carried matches sit in, each
   * once, in path then line order. */
  blocks?: FindBlock[];
  /** The matching lines within the limit that the text budget did not
   * reach: every one of them, as path and line numbers by file, no excerpt. */
  more?: FindLocations[];
  /** Matching lines across the repo before the limit was applied. */
  total: number;
  /** Distinct files with at least one match, before the limit. */
  files: number;
  /** Matching lines per file, before the limit, most matches first. Always
   * complete even when `matches` is cut, so "how many and where" never needs a
   * second call. */
  byFile: FindFileCount[];
  /** Set when `total` exceeded the limit and `matches` was cut. */
  truncated?: boolean;
  /** Present when the index omitted files over the cap - results may be incomplete. */
  partial?: PartialIndex;
  /** Set when `defines` narrowed the result: how many matching lines there
   * were before the filter, so the caller can see what it skipped rather than
   * mistake a narrow answer for a rare name. Named as the platform route's
   * `defined_from`, which reports the same thing. */
  definedFrom?: number;
  /** Echoed when `under` scoped the result, so a caller reading the answer
   * knows the counts describe a subtree and not the repository. */
  under?: string;
  /** Echoed when `skip` passed over matching lines: where this page starts. */
  skip?: number;
  /** When matches remain after this page: the `skip` each following page
   * starts at, computed with the budget a call of its own gets (not a
   * batch's share of it), so every page is one call and they can all be
   * asked for at once. At most MAX_FIND_PAGES. */
  pages?: number[];
  /** Set when a chunks find given no context trimmed its blocks to this many
   * lines around each match, because whole blocks would have taken more
   * pages (see AUTO_CHUNK_CONTEXT). */
  trimmedTo?: number;
}

/** Following pages a find result names at most; a result wider than this
 * says so, and the last page names the next. Sixteen rather than eight: at
 * eight, a find over a few hundred sites took a third reply for the pages
 * the eighth named. */
export const MAX_FIND_PAGES = 16;

/** Lines kept around each match when a chunks find was given no context and
 * its whole blocks would need more than one further page: wide enough to
 * hold the comment above a match, narrow enough that a page carries about
 * four times the sites whole blocks do. */
export const AUTO_CHUNK_CONTEXT = 4;
/** Further pages whole blocks may take before a chunks find with no context
 * trims them to AUTO_CHUNK_CONTEXT: one, so a find that fits in two pages
 * keeps its whole blocks. */
const WHOLE_BLOCK_MAX_PAGES = 1;

export interface FindOptions {
  /** Match regardless of letter case. Default false: case-sensitive, like grep. */
  ignoreCase?: boolean;
  /** Matching lines one result carries at most - a page - from `skip`: a
   * positive integer, clamped to MAX_FIND_LIMIT. Lines past it are not a
   * cap on the find: the result names the pages that carry them. */
  limit?: number;
  /** Keep only matches inside a chunk that *defines* the query - the handful
   * of places a name is declared, rather than every place it appears. See
   * `definesName` for exactly what that means and what it cannot see.
   *
   * Named as the platform route's `defines`, which answers the same question
   * over the same column. A boolean here and a column name there: this side
   * writes the index and knows the column, while the platform's find is
   * generic over any table and has to be told. */
  defines?: boolean;
  /** Keep only matches whose path starts with this prefix - one repository of
   * a workspace, one subtree of a monorepo, one branch's worktree.
   *
   * Exact, unlike the same idea on a ranked search: `find` retrieves every
   * candidate and cuts to the limit afterwards, so narrowing the candidates
   * loses nothing and `total`, `files` and `byFile` all describe the scoped
   * answer. A prefix filter over a top-k ranked search would instead drop hits
   * that ranked below the cutoff and report the remainder as the whole answer,
   * which is why `search` has no such option: a scoped RANKED search is `sql`
   * over a search relation, where the filter composes in the same pass. */
  under?: string;
  /** Lines before and after each match to carry, from the match's own
   * window: what grep -B/-A shows. On the demo's CI-logs corpus
   * (2026-09-24) the model followed a find with `rg -n -B 12` over the
   * files for exactly this, the lines that lead into each error; with the
   * context on the match it has no reason to. Clamped to MAX_FIND_CONTEXT;
   * a window is about sixty lines, so context past its edge is cut there. */
  context?: number;
  /** Carry each match with the whole chunk it sits in, once, instead of the
   * matching line alone. For a question about what each match does or
   * relies on, whose answer is often in the comment above the line rather
   * than on it, so the matching lines alone send the caller to read a window
   * per match. Overlapping windows are carried once (see `findBlocks`); the text budget
   * is the same, and blocks past it keep their matches' places. With
   * `context` set too, each block keeps only that many lines around its
   * matches, merged where they meet: the form for a question over many
   * sites. */
  chunks?: boolean;
  /** Matching lines to pass over before this result starts, in the result's
   * own order (path, then line): the next page of a find its budget cut. A
   * result names where each following page starts (`pages`), so the rest
   * of a wide find is one reply of calls rather than one scoped find per
   * file. */
  skip?: number;
  /** Characters of match text this call may carry, when the caller has less
   * than the whole budget to give it: a batch of finds shares one budget
   * (FIND_RESULT_CHAR_BUDGET) between its queries, so four queries at once
   * cannot write four budgets' worth (measured 2026-09-27: 99,000
   * characters from one batch, over the tool-result cap). Clamped to the
   * budget; unset is the whole budget. */
  budget?: number;
  /** How many queries this call's batch carries: this page gets `budget`
   * divided by it, while the following pages it names are worked out with
   * `budget` whole, since each is asked for as a call of its own and gets
   * the whole budget. Worked out with the shared budget, those calls each
   * carried past the next page's start and the pages repeated matches. */
  share?: number;
}

/** Most context lines a find carries on each side of a match. */
export const MAX_FIND_CONTEXT = 20;

/** Does this chunk's `symbol` column declare `name`?
 *
 * The column holds the definition names that START inside the chunk's span,
 * comma-joined by the chunker, so a match here means the chunk defines the
 * name rather than merely mentioning it. That is the distinction the `find`
 * text search cannot draw on its own: a use site, a doc comment and a
 * declaration are all just lines containing the word.
 *
 * Two things it deliberately does not do. It compares whole names, so `select`
 * does not match a chunk declaring `selection`. And it says the *chunk*
 * declares the name, not that the *matching line* is the declaration - the
 * line could be a recursive call inside the body it defines. Narrowing to the
 * declaring chunk is the useful part; pinning the statement would need the
 * per-line definition rows, which the index does not carry. */
export function definesName(symbolColumn: string | undefined, name: string, ignoreCase = false): boolean {
  if (!symbolColumn) return false;
  const fold = (s: string) => (ignoreCase ? s.toLowerCase() : s);
  const wanted = fold(name.trim());
  if (wanted === "") return false;
  return symbolColumn
    .split(",")
    .map((s) => fold(s.trim()))
    .includes(wanted);
}

/** Per-line cap so one minified or generated line cannot flood the result. */
const FIND_LINE_CAP = 240;

/** Characters of match TEXT one `find` result carries at most, whatever the
 * line limit says. The limit counts lines and was sized for code, at about
 * fifty tokens a line; log lines are the cap's 240 characters of timestamps
 * and colour codes, which tokenize densely. Measured 2026-09-24 on the
 * demo's CI-logs index: `find "##[error]"` returned 500 lines, 58,058
 * characters, over Claude Code's tool-result cap, so the result went to a
 * file and the model read it with the shell for the rest of the run. Past
 * the budget a match keeps its place and loses its excerpt (`more`), so no
 * match within the line limit is dropped (the owner: "i hope you are not
 * just capping rows and dropping them that would suck"). */
export const FIND_RESULT_CHAR_BUDGET = 24_000;

/** Characters a match costs beyond its path and text: the line number, the
 * separators and the bracketed definition, as the result is written. */
const FIND_MATCH_OVERHEAD = 40;
/** Characters a context line costs beyond its text and its path, which grep's
 * shape writes on every line: the line number and the two separators. */
const FIND_CONTEXT_LINE_OVERHEAD = 8;

/** The matches past the text budget, by file: every place, no excerpt. A
 * line's text is one sql statement away (SELECT start_line, content FROM
 * the table WHERE path = ... AND start_line <= line AND end_line >= line). */
export interface FindLocations {
  path: string;
  lines: number[];
}

/** The matches a result carries: the first `limit` of `rows`, with their
 * text until the character budget is spent, and the rest of the `limit` as
 * path and line numbers only. The first match always carries its text, so a
 * single long line still comes back. */
export function cutFindMatches(
  rows: readonly FindMatch[],
  limit: number,
  budget = FIND_RESULT_CHAR_BUDGET,
): { matches: FindMatch[]; more: FindLocations[] } {
  const matches: FindMatch[] = [];
  const more: FindLocations[] = [];
  let chars = 0;
  // Once one match does not fit, none after it is carried either: what a
  // result carries is always the first run of its matches, so `skip` can
  // pick up exactly where it stopped.
  let full = false;
  for (const m of rows.slice(0, limit)) {
    // A context line is written as `path-line-text`, so it costs its path
    // too: counting its text alone lets a context find over long paths come
    // back well over the budget.
    const around = [...(m.before ?? []), ...(m.after ?? [])].reduce(
      (n, l) => n + l.length + m.path.length + FIND_CONTEXT_LINE_OVERHEAD,
      0,
    );
    const size = m.path.length + m.text.length + (m.symbol?.length ?? 0) + around + FIND_MATCH_OVERHEAD;
    if (!full && (matches.length === 0 || chars + size <= budget)) {
      matches.push(m);
      chars += size;
      continue;
    }
    full = true;
    const last = more.at(-1);
    if (last && last.path === m.path) last.lines.push(m.line);
    else more.push({ path: m.path, lines: [m.line] });
  }
  return { matches, more };
}

/** A chunk a find read its matches from: where it starts and what it holds. */
export interface FindChunk {
  path: string;
  start: number;
  content: string;
  symbol?: string;
}

/** Characters a block costs beyond its lines and its matching lines: the
 * heading's marker, its citation's line numbers and the words around them. */
const FIND_BLOCK_OVERHEAD = 60;
/** Characters a carried line costs beyond its text: its number and `: `. */
const FIND_BLOCK_LINE_OVERHEAD = 8;
/** Characters each matching line costs in a block's heading, beyond its
 * digits: the `, ` that joins it to the next. */
const FIND_BLOCK_HIT_OVERHEAD = 2;

/** A chunk split into its lines, once per find rather than once per page:
 * the pages of one find are all worked out from the same chunks. */
export interface PreparedChunk {
  path: string;
  start: number;
  end: number;
  lines: string[];
  symbol?: string;
}

/** `chunks` in the order `findBlocks` assigns matches to them - path, then
 * start line - each split into its lines. */
export function prepareChunks(chunks: readonly FindChunk[]): PreparedChunk[] {
  return [...chunks]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.start - b.start))
    .map((chunk) => {
      const lines = chunk.content.split("\n").map((l) => l.replace(/\r$/, ""));
      if (lines.at(-1) === "") lines.pop();
      return {
        path: chunk.path,
        start: chunk.start,
        end: chunk.start + lines.length - 1,
        lines,
        ...(chunk.symbol ? { symbol: chunk.symbol } : {}),
      };
    });
}

/** The blocks a chunks-mode find carries for `rows` (the matches within the
 * limit): each match goes to the first chunk, by path then start line, that
 * holds it; a chunk with no match of its own is not carried; and a line an
 * earlier carried block in the same file wrote is not written again, so
 * fixed windows that overlap are written once. With `around`, a block keeps
 * only the lines within that many of one of its matches - the comment above
 * each and the lines below, merged where they meet - rather than the whole
 * window: the shape a question over many sites needs, since a whole window
 * is about 2,500 characters and the budget holds about nine.
 * Blocks are carried while `budget` lasts - the
 * first always, so one long block still comes back - and the matches of the
 * rest keep their places in `more`, as a line-mode find's do. `chunks` may
 * come already prepared (`prepareChunks`), as a find computing several
 * pages passes them. */
export function findBlocks(
  chunks: readonly FindChunk[] | readonly PreparedChunk[],
  rows: readonly FindMatch[],
  budget = FIND_RESULT_CHAR_BUDGET,
  around?: number,
): { blocks: FindBlock[]; matches: FindMatch[]; more: FindLocations[] } {
  const prepared = chunks.length > 0 && "lines" in chunks[0] ? (chunks as readonly PreparedChunk[]) : prepareChunks(chunks as readonly FindChunk[]);
  const wanted = new Set(rows.map((m) => `${m.path} ${m.line}`));
  const paths = new Set(rows.map((m) => m.path));
  const assigned = new Set<string>();
  const blocks: FindBlock[] = [];
  const carried = new Set<string>();
  const written = new Set<string>();
  let chars = 0;
  // As in `cutFindMatches`: after the first block that does not fit, no
  // later one is carried, so the carried matches are always the first run
  // of `rows` and a `skip` resumes exactly after them. (Chunks are in path
  // then line order, as `rows` are, so blocks are carried in row order.)
  for (const chunk of prepared) {
    if (!paths.has(chunk.path)) continue;
    const hits: number[] = [];
    for (let line = chunk.start; line <= chunk.end; line++) {
      const key = `${chunk.path} ${line}`;
      if (wanted.has(key) && !assigned.has(key)) {
        assigned.add(key);
        hits.push(line);
      }
    }
    if (hits.length === 0) continue;
    const near = (line: number) => around === undefined || hits.some((h) => Math.abs(h - line) <= around);
    const kept: FindBlockLine[] = [];
    for (let line = chunk.start; line <= chunk.end; line++) {
      if (written.has(`${chunk.path} ${line}`) || !near(line)) continue;
      kept.push({ line, text: chunk.lines[line - chunk.start].slice(0, FIND_LINE_CAP) });
    }
    // The heading lists every matching line the block holds, so a block of
    // many matches costs them too.
    const size =
      chunk.path.length +
      (chunk.symbol?.length ?? 0) +
      FIND_BLOCK_OVERHEAD +
      hits.reduce((n, h) => n + String(h).length + FIND_BLOCK_HIT_OVERHEAD, 0) +
      kept.reduce((n, l) => n + l.text.length + FIND_BLOCK_LINE_OVERHEAD, 0);
    if (blocks.length > 0 && chars + size > budget) break;
    chars += size;
    for (const l of kept) written.add(`${chunk.path} ${l.line}`);
    for (const line of hits) carried.add(`${chunk.path} ${line}`);
    blocks.push({
      path: chunk.path,
      start: kept[0]?.line ?? hits[0],
      end: kept.at(-1)?.line ?? hits.at(-1)!,
      ...(chunk.symbol ? { symbol: chunk.symbol } : {}),
      lines: kept,
      hits,
    });
  }
  const matches: FindMatch[] = [];
  const more: FindLocations[] = [];
  for (const m of rows) {
    if (carried.has(`${m.path} ${m.line}`)) {
      matches.push({ path: m.path, line: m.line, text: m.text, ...(m.symbol ? { symbol: m.symbol } : {}) });
      continue;
    }
    const last = more.at(-1);
    if (last && last.path === m.path) last.lines.push(m.line);
    else more.push({ path: m.path, lines: [m.line] });
  }
  return { blocks, matches, more };
}

/** Characters kept ahead of the match when a long line is cut to a window, so
 * the excerpt shows what leads into the match rather than starting on it. */
const FIND_EXCERPT_LEAD = 60;

/** Columns a find reads from its candidate chunks: no `end_line` (each match
 * cites its own line) and no `score` (there is none - matches are unranked). */
const FIND_PROJECTION = ["path", "start_line", "symbol", "content"];

/** The characters the engine's FTS query parser reads as grammar rather than
 * text: a `+` or `-` leading a whitespace-delimited run marks a must / must-not
 * clause (`-C` would *exclude* chunks containing `c`; `--max-files` parses as
 * negation-only and errors), and `"` opens a phrase (whose adjacency check
 * fails across a token the analyzer drops). A find query is a literal, never
 * a boolean expression, so every one of them becomes a space before the
 * engine sees the query. All three are separators under both analyzers
 * (hyphen splits words in UAX #29 too), so the tokens are unchanged. */
const QUERY_GRAMMAR_CHARS = /["+-]/g;

/** `query` with the engine's query-grammar characters blanked, so the engine
 * tokenizes it as bare terms with the index's analyzer and every term is a
 * required token (under `mode: "and"`). */
export function plainTerms(query: string): string {
  return query.replace(QUERY_GRAMMAR_CHARS, " ");
}

/** The lines of `content` (whose first line is 1-based `startLine`) that
 * contain `query` literally, each with its repo line number and the 0-based
 * column of the first occurrence. */
export function matchLines(
  content: string,
  startLine: number,
  query: string,
  ignoreCase: boolean,
  context = 0,
): Array<{ line: number; text: string; at: number; before?: string[]; after?: string[] }> {
  const needle = ignoreCase ? query.toLowerCase() : query;
  const out: Array<{ line: number; text: string; at: number; before?: string[]; after?: string[] }> = [];
  const lines = content.split("\n").map((l) => l.replace(/\r$/, ""));
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const at = (ignoreCase ? text.toLowerCase() : text).indexOf(needle);
    if (at < 0) continue;
    if (context > 0) {
      // The lines around the match from its own window, cut like the match:
      // what grep -B/-A shows, without opening the file.
      const before = lines.slice(Math.max(0, i - context), i).map((l) => l.slice(0, FIND_LINE_CAP));
      const after = lines.slice(i + 1, i + 1 + context).map((l) => l.slice(0, FIND_LINE_CAP));
      out.push({ line: startLine + i, text, at, before, after });
    } else {
      out.push({ line: startLine + i, text, at });
    }
  }
  return out;
}

/** What separates a line's number from the line, matching the platform's
 * renderer so a model reading rows from either side sees one format. */
const LINE_NUMBER_SEPARATOR = ": ";

/** `text` with each line prefixed by its own number in the file, counting
 * from 1-based `startLine` — `418: pub fn commit(` — the way a file reader
 * shows a file.
 *
 * A chunk's line range is wider than anything inside it, so a model handed
 * only the range has to count lines to cite one thing in it. The platform's
 * renderer numbers its rows for exactly this reason, and records what
 * happened when it did not: the residual after its range check was citations
 * that "overshoot or start in the wrong function", because a model cannot
 * count lines inside a block of text. Numbering costs a few characters a
 * line and no extra call — the rows are already in hand.
 *
 * Empty text stays empty: a row that carries a place and no text is a fact
 * whose citation is the whole of it, and numbering it would invent a line of
 * content that does not exist. */
export function numberLines(text: string, startLine: number): string {
  if (text === "") return "";
  return text
    .split("\n")
    .map((line, i) => `${startLine + i}${LINE_NUMBER_SEPARATOR}${line}`)
    .join("\n");
}

/** A place written as a citation is written: `path:start-end`, or
 * `path:line` for a single line - the shape the citation check and the
 * page's links read.
 *
 * Every hit carries this beside its `path`, `startLine` and `endLine`. The
 * instructions say to copy a place exactly as a tool result gave it, but
 * nothing in a hit was written as a citation: a caller composed one from
 * the three fields, and each model composed its own. Opus wrote the full
 * path; Haiku wrote the class name with the line - `SearchTransportAction:339`
 * - which no check and no page reads as a citation, so its answers over the
 * index showed no citations at all (the demo, 2026-09-26 and 27: zero
 * linked citations on seven of its runs). With the citation written on the
 * hit, "copy it as given" has something to copy. The numbers are the hit's
 * whole range; the caller narrows them to the lines the content numbers,
 * as the instructions say. About twenty tokens a hit. */
export function citeOf(path: string, startLine: number, endLine: number): string {
  return endLine > startLine ? `${path}:${startLine}-${endLine}` : `${path}:${startLine}`;
}

/** A column name that carries a row's first line, by the same rule the
 * platform's renderer uses: the name contains "start". */
const SPAN_START_MARK = "start";

/** `row` with every multi-line text cell numbered from the row's own line
 * span, when the row carries one. A row with no start-line column comes back
 * untouched: nothing places its text, so any number would be invented. Used
 * for arbitrary SQL rows, where the projection is the caller's choice — a
 * `SELECT path, content` cannot be numbered and must not be. */
export function numberRowLines(row: Record<string, unknown>): Record<string, unknown> {
  const starts = Object.entries(row)
    .filter(([name]) => name.toLowerCase().includes(SPAN_START_MARK))
    .map(([, cell]) => Number(cell))
    .filter((n) => Number.isInteger(n) && n >= 1);
  if (starts.length === 0) return row;
  const start = Math.min(...starts);
  const out: Record<string, unknown> = {};
  for (const [name, cell] of Object.entries(row)) {
    out[name] = typeof cell === "string" && cell.includes("\n") ? numberLines(cell, start) : cell;
  }
  return out;
}

/** `text` cut to at most FIND_LINE_CAP characters around the match at `at`
 * (of `needleLength` characters), with `...` on each end that was cut. A short
 * line comes back whole. The match always survives the cut: a hit whose text
 * did not contain the query would read as the tool being wrong. */
export function excerpt(text: string, at: number, needleLength: number): string {
  if (text.length <= FIND_LINE_CAP) return text;
  const lead = Math.min(FIND_EXCERPT_LEAD, Math.max(0, FIND_LINE_CAP - needleLength));
  const start = Math.max(0, Math.min(at - lead, text.length - FIND_LINE_CAP));
  const end = Math.min(text.length, start + FIND_LINE_CAP);
  return `${start > 0 ? "..." : ""}${text.slice(start, end)}${end < text.length ? "..." : ""}`;
}

/** An `under` prefix as the scope it names, or undefined when it names none.
 *
 * A prefix with no trailing slash still means "this directory", so `src` and
 * `src/` both scope to the subtree rather than also matching `src-gen/`. A
 * prefix naming a single file is left as given, and one that is empty once the
 * slashes come off scopes nothing at all.
 *
 * Exported because the platform tools take the same prefix and have to read it
 * the same way: `under` is one concept, and a second spelling of it there would
 * drift from this one the first time either side changed. */
export function normalizeUnder(under: string | undefined): string | undefined {
  const trimmed = under?.replace(/\/+$/, "");
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
}

/** What every find - over chunks or over rows - refuses before it asks the
 * index: an empty query, a query spanning lines, one the index's analyzer
 * keeps no token from (it would match nothing and read as "no occurrences"
 * rather than "cannot look this up"), and a malformed limit (rejected rather
 * than clamped: NaN would slice to nothing and report nothing, which reads as
 * "no matches"). Returns the limit to apply. `column` names the searched
 * column in the message's sql suggestion. */
function checkFindQuery(query: string, analyzer: Analyzer, column: string, limit: number | undefined): number {
  if (query.length === 0) throw new Error("find needs a non-empty string to look for");
  if (/[\r\n]/.test(query)) {
    throw new Error("find matches within a single line - the query must not contain a newline");
  }
  if (!hasIndexableToken(query, analyzer)) {
    throw new Error(
      `find needs at least one word or number the index can look up, and its ${analyzer} analyzer keeps ` +
        "none from this query (only punctuation, or text it does not index) - try search, or sql with " +
        `regexp_like(${column}, ...)`,
    );
  }
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`limit must be a positive integer, got ${limit}`);
  }
  return Math.min(limit ?? DEFAULT_FIND_LIMIT, MAX_FIND_LIMIT);
}

/** The chunks holding every token of `query` as a case-insensitive
 * substring. Each needle is one whole token of the index's analyzer with its
 * LIKE wildcards escaped. */
export function findCandidatesSql(query: string, analyzer: Analyzer): string {
  const needles = analyzerTokens(query, analyzer).map(
    (token) => `${sqlIdentifier(CONTENT_COLUMN)} ILIKE ${sqlLiteral(`%${token.replace(/[\\%_]/g, "\\$&")}%`)}`,
  );
  return `SELECT ${FIND_PROJECTION.map(sqlIdentifier).join(", ")} FROM ${sqlIdentifier(TABLE)} WHERE ${needles.join(" AND ")}`;
}

/** Async so a rejected validation surfaces as a rejection like every other
 * door's; the engine call underneath is synchronous. */
export async function find(handle: IndexHandle, query: string, opts: FindOptions = {}): Promise<FindResult> {
  const analyzer = analyzerOf(handle.manifest);
  const limit = checkFindQuery(query, analyzer, CONTENT_COLUMN, opts.limit);
  const ignoreCase = opts.ignoreCase ?? false;
  const chunksMode = opts.chunks === true;
  const asked = opts.context === undefined ? undefined : Math.min(Math.max(0, Math.trunc(opts.context)), MAX_FIND_CONTEXT);
  // In chunks mode the context trims the block rather than being cut out
  // around each match a second time.
  const context = chunksMode ? 0 : (asked ?? 0);
  const partial = partialIndex(handle.manifest);
  const held: FindChunk[] = [];

  const candidates = localDb(handle).querySql(findCandidatesSql(query, analyzer)) as Array<Record<string, unknown>>;

  // Fixed-window chunks overlap, so one line can arrive in two chunks; key by path:line.
  const seen = new Set<string>();
  const all: FindMatch[] = [];
  // A line in a chunk that declares the query is kept even when the same line
  // arrives again from an overlapping chunk that does not, so the declaring
  // chunk always wins the dedupe rather than whichever chunk came first.
  const declaring = new Set<string>();
  const under = normalizeUnder(opts.under);
  for (const row of candidates) {
    const path = String(row.path);
    if (under !== undefined && path !== under && !path.startsWith(`${under}/`)) continue;
    const symbol = row.symbol ? String(row.symbol) : undefined;
    const declares = definesName(symbol, query, ignoreCase);
    const found = matchLines(String(row.content), Number(row.start_line), query, ignoreCase, context);
    if (chunksMode && found.length > 0) {
      held.push({ path, start: Number(row.start_line), content: String(row.content), ...(symbol ? { symbol } : {}) });
    }
    for (const m of found) {
      const key = `${path} ${m.line}`;
      if (declares) declaring.add(key);
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({
        path,
        line: m.line,
        text: excerpt(m.text, m.at, query.length),
        ...(symbol ? { symbol } : {}),
        ...(m.before ? { before: m.before, after: m.after } : {}),
      });
    }
  }
  all.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));

  const matched = all.length;
  const rows = opts.defines ? all.filter((m) => declaring.has(`${m.path} ${m.line}`)) : all;

  // Per-file counts over every match, not the cut list: `grep -c` in one call.
  // Counted after the defines filter so the counts describe what was returned.
  const counts = new Map<string, number>();
  for (const m of rows) counts.set(m.path, (counts.get(m.path) ?? 0) + 1);
  const byFile: FindFileCount[] = [...counts]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // What a call of its own gets, and what this one gets: a batch of `share`
  // queries divides the budget for this page only (see `share`).
  const whole =
    opts.budget !== undefined && Number.isFinite(opts.budget) && opts.budget > 0
      ? Math.min(Math.floor(opts.budget), FIND_RESULT_CHAR_BUDGET)
      : FIND_RESULT_CHAR_BUDGET;
  const share = opts.share !== undefined && Number.isFinite(opts.share) && opts.share > 1 ? Math.floor(opts.share) : 1;
  const budget = Math.max(1, Math.floor(whole / share));
  if (opts.skip !== undefined && (!Number.isInteger(opts.skip) || opts.skip < 0)) {
    throw new Error(`skip must be a non-negative integer, got ${opts.skip}`);
  }
  const skip = opts.skip ?? 0;
  const prepared = chunksMode ? prepareChunks(held) : [];
  // One page: the `limit` matching lines from `start`, carried while `room`
  // lasts. Every page carries a first run of its lines (see
  // `cutFindMatches`), so the next page starts right after them.
  const pageAt = (start: number, around: number | undefined, room: number) =>
    chunksMode
      ? findBlocks(prepared, rows.slice(start, start + limit), room, around)
      : cutFindMatches(rows.slice(start), limit, room);
  // Where each page after `start` begins, cut as the call that asks for it
  // will cut it - a call of its own, with the whole budget - so the caller
  // can ask for all of them in one reply and they meet without overlap.
  const pagesAfter = (start: number, first: number, around: number | undefined, cap: number): number[] => {
    const out: number[] = [];
    for (let next = start + first; next < rows.length && out.length < cap; ) {
      out.push(next);
      next += Math.max(1, pageAt(next, around, whole).matches.length);
    }
    return out;
  };
  // A chunks find given no context keeps whole blocks while they fit in two
  // pages; past that it trims them, since a wide find of whole windows runs
  // to several times the pages trimmed ones do.
  // The page computed from `skip` 0 with the whole budget decides, so every
  // page of one find trims alike, batched or not.
  let around = asked;
  if (
    chunksMode &&
    asked === undefined &&
    pagesAfter(0, pageAt(0, undefined, whole).matches.length, undefined, WHOLE_BLOCK_MAX_PAGES + 1).length > WHOLE_BLOCK_MAX_PAGES
  ) {
    around = AUTO_CHUNK_CONTEXT;
  }
  const cut: { matches: FindMatch[]; more: FindLocations[]; blocks?: FindBlock[] } = pageAt(skip, around, budget);
  const { matches, more, blocks } = cut;
  const pages = pagesAfter(skip, matches.length, around, MAX_FIND_PAGES);
  return {
    query,
    ignoreCase,
    matches,
    ...(blocks ? { blocks } : {}),
    ...(more.length ? { more } : {}),
    total: rows.length,
    files: byFile.length,
    byFile,
    ...(rows.length - skip > limit ? { truncated: true } : {}),
    ...(partial ? { partial } : {}),
    ...(opts.defines ? { definedFrom: matched } : {}),
    ...(under !== undefined ? { under } : {}),
    ...(skip > 0 ? { skip } : {}),
    ...(pages.length ? { pages } : {}),
    ...(around !== asked ? { trimmedTo: around } : {}),
  };
}

// --- sql --------------------------------------------------------------------

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
/** A placeholder written as a whole string literal, `'{{q}}'`: the same
 * vector as the bare one. A model wrote it so on a demo, and the vector's own
 * quotes inside it made `''0.03,...''`, an empty string and a bare number the
 * parser refused. Both paths replace the literal as one. */
const QUOTED_PLACEHOLDER = /'\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}'/g;

/** The platform's own placeholder - `{{q:"text"}}`, the text embedded with
 * the table's model before the statement runs - is the only name it reads;
 * a `{{name}}` from the embed map is folded into it by text alone. */
const HOSTED_PLACEHOLDER_OPEN = '{{q:"';
const HOSTED_PLACEHOLDER_CLOSE = '"}}';

/** The distinct `{{name}}` placeholders a statement references, in order. */
function placeholderNames(sql: string): string[] {
  const referenced = new Set<string>();
  for (const m of sql.matchAll(PLACEHOLDER)) referenced.add(m[1]);
  return [...referenced];
}

/** A query placeholder written close to the platform's `{{q:"text"}}`: one
 * brace or two on either side, the key `q` bare or in either quote, spaces
 * around the colon, and the text a string in single quotes (SQL's, with a
 * quote inside doubled) or in double quotes. Sticky, because it is tried at
 * one brace at a time (see vectorArguments). */
const NEAR_PLACEHOLDER = /\{\{?\s*(["']?)q\1\s*:\s*(?:'((?:[^']|'')*)'|"([^"]*)")\s*\}\}?/y;

/** The functions a query placeholder is an argument of. */
const VECTOR_SEARCH_FUNCTIONS = new Set(["vector_search", "hybrid_search"]);

/** What starts a word of SQL - a keyword, a name - and what continues one;
 * a `$` inside a name is part of it, as the engine's parser reads names. */
const WORD_START = /[A-Za-z_]/;
const WORD_CHAR = /[A-Za-z0-9_$]/;

/** The tag that opens a dollar-quoted string, `$$` or `$tag$`: the engine's
 * parser reads `$$it's$$` as a string, so the `'` inside it opens nothing.
 * Sticky, tried where a `$` stands outside a word. */
const DOLLAR_QUOTE_TAG = /\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/y;

/** The prefix of an escape string, E'...', in which a backslash escapes the
 * character after it: the engine's parser (sqlparser's generic dialect)
 * reads them, so a `\'` inside one does not end it. */
const ESCAPE_STRING_PREFIX = new Set(["E", "e"]);

/** The index of the quote closing the quoted run that opens at `at` - a
 * string, a "quoted" or `backticked` identifier - reading a doubled quote
 * inside as the quote itself and, with `backslashes`, a backslash as
 * escaping the character after it; the statement's last index when the run
 * never closes. */
function quotedEnd(sql: string, at: number, backslashes: boolean): number {
  const quote = sql[at];
  for (let i = at + 1; i < sql.length; i++) {
    if (backslashes && sql[i] === "\\") {
      i += 1;
      continue;
    }
    if (sql[i] !== quote) continue;
    if (sql[i + 1] !== quote) return i;
    i += 1;
  }
  return sql.length - 1;
}

/** The index where the comment opening at `at` ends - a line comment's
 * newline (or the statement's last index, which ends one too), a block
 * comment's closing slash, block comments nested as the engine's parser
 * reads them; the statement's length, one past its end, when a block comment
 * never closes, which the engine refuses; -1 when no comment opens there. */
function commentEnd(sql: string, at: number): number {
  if (sql.startsWith("--", at)) {
    const end = sql.indexOf("\n", at);
    return end < 0 ? sql.length - 1 : end;
  }
  if (!sql.startsWith("/*", at)) return -1;
  let depth = 0;
  for (let i = at; i < sql.length - 1; i++) {
    if (sql.startsWith("/*", i)) {
      depth += 1;
      i += 1;
    } else if (sql.startsWith("*/", i)) {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
    }
  }
  return sql.length;
}

/** A query placeholder spelled close to the platform's, where it stands:
 * the offset of its first brace, its length as written, and its text. */
interface NearSpelling {
  at: number;
  length: number;
  text: string;
}

/** What one reading of a statement finds: everything a check on its text
 * needs, so that every check reads the statement alike. */
interface StatementReading {
  /** The near spellings (NEAR_PLACEHOLDER) standing as a direct argument of
   * vector_search or hybrid_search, outside any struct. */
  nearSpellings: NearSpelling[];
  /** How many of the platform's own `{{q:"..."}}` stand as such an argument. */
  placeholders: number;
  /** Each `{{q:"..."}}` standing as such an argument, bare or as a whole
   * string literal: where it is written, its text, and the string argument
   * of its call just before it - the vector column it searches. */
  queryVectors: QueryVector[];
  /** The comments, each as the offsets of its first and last character; a
   * block comment that never closes is not among them. */
  comments: Array<[number, number]>;
  /** Whether a block comment opens and never closes - the rest of the
   * statement is inside it, and the engine refuses the statement. */
  unclosed: boolean;
  /** The statement's first word, lowercased, read past any opening
   * parentheses; empty when anything else - a string, a number, nothing at
   * all - comes first. */
  firstWord: string;
  /** Whether code follows a semicolon - a second statement. More
   * semicolons with nothing between them are not one: the engine's parser
   * skips the empty statements between them. */
  more: boolean;
}

/** One query placeholder of a vector search call (StatementReading). */
interface QueryVector {
  at: number;
  length: number;
  text: string;
  column: string | undefined;
}

/** `sql` read in one pass outside strings (escape and dollar-quoted ones
 * included), quoted identifiers and comments: where its query placeholders
 * stand as direct arguments of vector_search and hybrid_search calls, where
 * its comments are, its first word, and whether a second statement follows
 * the first. A call is a vector search function's name followed by its
 * parenthesis, with only whitespace or comments between. The platform's own
 * placeholder is read as the platform reads it, its text running to the
 * first `"}}`, and a near spelling is read whole, so neither leaves a brace
 * counted as a struct's, and a `;` or a `--` in either is text. */
function readStatement(sql: string): StatementReading {
  const nearSpellings: NearSpelling[] = [];
  const comments: Array<[number, number]> = [];
  let unclosed = false;
  let placeholders = 0;
  // The parenthesis depth of the arguments of each vector search call still
  // open, and how deep inside struct braces the pass is.
  const calls: number[] = [];
  // Each open call's string arguments so far, its last the column a query
  // placeholder after it searches.
  const callStrings: string[][] = [];
  const queryVectors: QueryVector[] = [];
  let depth = 0;
  let structs = 0;
  // The last word read, kept across whitespace and comments: the function a
  // parenthesis after it calls.
  let word = "";
  // The first word, and whether nothing but opening parentheses has been
  // read yet.
  let firstWord = "";
  let leading = true;
  // Whether any code has been read, whether a semicolon has ended the
  // statement, and whether code came after one.
  let started = false;
  let ended = false;
  let more = false;
  const code = () => {
    started = true;
    if (ended) more = true;
  };
  for (let i = 0; i < sql.length; i++) {
    const comment = commentEnd(sql, i);
    if (comment === sql.length) {
      unclosed = true;
      break;
    }
    if (comment >= 0) {
      comments.push([i, comment]);
      i = comment;
      continue;
    }
    const c = sql[i];
    if (/\s/.test(c)) continue;
    if (WORD_START.test(c)) {
      let wordEnd = i + 1;
      while (wordEnd < sql.length && WORD_CHAR.test(sql[wordEnd])) wordEnd += 1;
      word = sql.slice(i, wordEnd);
      if (sql[wordEnd] === "'" && ESCAPE_STRING_PREFIX.has(word)) {
        i = quotedEnd(sql, wordEnd, true);
        word = "";
      } else {
        if (leading) firstWord = word.toLowerCase();
        i = wordEnd - 1;
      }
      leading = false;
      code();
      continue;
    }
    // A semicolon before any code ends an empty statement, which the
    // engine's parser skips, as it does the ones between semicolons.
    if (c === ";") {
      if (started) {
        ended = true;
        leading = false;
      }
      word = "";
      continue;
    }
    if (c !== "(") leading = false;
    const inArgument = calls.at(-1) === depth && structs === 0;
    if (sql.startsWith(HOSTED_PLACEHOLDER_OPEN, i)) {
      const close = sql.indexOf(HOSTED_PLACEHOLDER_CLOSE, i + HOSTED_PLACEHOLDER_OPEN.length);
      if (inArgument) {
        placeholders += 1;
        if (close >= 0) {
          const length = close + HOSTED_PLACEHOLDER_CLOSE.length - i;
          queryVectors.push({ at: i, length, text: sql.slice(i + HOSTED_PLACEHOLDER_OPEN.length, close), column: callStrings.at(-1)?.at(-1) });
        }
      }
      i = close < 0 ? sql.length - 1 : close + HOSTED_PLACEHOLDER_CLOSE.length - 1;
    } else if (c === "'" || c === '"' || c === "`") {
      const end = quotedEnd(sql, i, false);
      if (c === "'" && inArgument && end > i && sql[end] === "'") {
        // A string argument of a vector search call: a column's name, or the
        // platform's placeholder written as a whole literal.
        const literal = sql.slice(i + 1, end).replace(/''/g, "'");
        if (literal.startsWith(HOSTED_PLACEHOLDER_OPEN) && literal.endsWith(HOSTED_PLACEHOLDER_CLOSE)) {
          const text = literal.slice(HOSTED_PLACEHOLDER_OPEN.length, -HOSTED_PLACEHOLDER_CLOSE.length);
          queryVectors.push({ at: i, length: end + 1 - i, text, column: callStrings.at(-1)?.at(-1) });
        } else {
          callStrings.at(-1)?.push(literal);
        }
      }
      i = end;
    } else if (c === "$") {
      DOLLAR_QUOTE_TAG.lastIndex = i;
      const tag = DOLLAR_QUOTE_TAG.exec(sql)?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        i = close < 0 ? sql.length - 1 : close + tag.length - 1;
      }
    } else if (c === "(") {
      depth += 1;
      if (VECTOR_SEARCH_FUNCTIONS.has(word.toLowerCase())) {
        calls.push(depth);
        callStrings.push([]);
      }
    } else if (c === ")") {
      if (calls.at(-1) === depth) {
        calls.pop();
        callStrings.pop();
      }
      depth -= 1;
    } else if (c === "{") {
      NEAR_PLACEHOLDER.lastIndex = i;
      const near = inArgument ? NEAR_PLACEHOLDER.exec(sql) : null;
      if (near) {
        const [written, , single, double] = near;
        nearSpellings.push({ at: i, length: written.length, text: single !== undefined ? single.replace(/''/g, "'") : (double ?? "") });
        i += written.length - 1;
      } else {
        structs += 1;
      }
    } else if (c === "}") {
      structs = Math.max(0, structs - 1);
    }
    code();
    word = "";
  }
  return { nearSpellings, placeholders, queryVectors, comments, unclosed, firstWord, more };
}

/** `sql` with each of its comments read out, as readStatement reads them,
 * for the checks that read a statement's text - the join gate, the top-k
 * check, whether the rows are ordered: a table, a search call or an ORDER
 * BY named in a comment would read to them as if the statement wrote it.
 * Each comment leaves its newlines (a space where it has none), so the text
 * keeps its lines; a `--` or a `/*` inside a string, a quoted name or the
 * platform's placeholder is text and stays, and so does a block comment
 * that never closes - the engine refuses that statement, and nothing here
 * should read it as shorter than it is. The statement itself runs as
 * written, comments and all: the engine reads its own comments, and a
 * statement this reader read wrong can then only be checked wrong, never
 * run as something else. */
export function withoutComments(sql: string): string {
  let out = "";
  let copied = 0;
  for (const [first, last] of readStatement(sql).comments) {
    const lines = sql.slice(first, last + 1).replace(/[^\n]/g, "");
    out += sql.slice(copied, first) + (lines || " ");
    copied = last + 1;
  }
  return out + sql.slice(copied);
}

/** Whether a statement embeds a query - carries a `{{name}}` placeholder, or
 * the platform's own `{{q:"..."}}` as a vector search's argument; only the
 * vector functions (vector_search, hybrid_search) take either. The MCP
 * server reads this to send such a statement to the platform when a
 * database is configured: the query is embedded there with the table's own
 * model, and the local side stays lexical. */
export const embedsAQuery = (sql: string): boolean =>
  placeholderNames(sql).length > 0 || readStatement(sql).placeholders > 0;

/** `sql` with each query placeholder written close to the platform's own
 * (NEAR_PLACEHOLDER) rewritten to `{{q:"text"}}` where it stands as a direct
 * argument of vector_search or hybrid_search, and every other character as
 * written. The platform's own form is read as the platform reads it and kept
 * byte for byte, and a struct literal anywhere else is SQL and is left
 * alone. A near spelling whose text holds a double quote is left as written
 * too: the platform's form has no way to carry one - its text runs to the
 * first `"}}` - and the statement's other readers, the top-k check and the
 * join gate, would read its quotes out of step.
 *
 * The documented form is `{{q:"..."}}`, and a model copying it can read the
 * doubled brace as an escaped one. Measured on the demo, 2026-10-01: Sonnet
 * wrote `{q: "..."}`, `{{"q": "..."}}` and `{q: '...'}` in all three of its
 * hybrid_search calls over the Wikipedia table, and each failed on the
 * platform - DataFusion read the first as a struct whose field names a
 * column, the second as a syntax error, the third as a struct where the
 * query vector belongs. In that place none of them can mean anything else. */
export function normalizeQueryPlaceholders(sql: string): string {
  let out = "";
  let copied = 0;
  for (const { at, length, text } of readStatement(sql).nearSpellings) {
    if (text.includes('"')) continue;
    out += `${sql.slice(copied, at)}${HOSTED_PLACEHOLDER_OPEN}${text}${HOSTED_PLACEHOLDER_CLOSE}`;
    copied = at + length;
  }
  return out + sql.slice(copied);
}

/** The embed text for one placeholder; a referenced placeholder with no
 * supplied text is a hard error. */
function embedTextFor(name: string, embeds: Record<string, string>): string {
  const text = embeds[name];
  if (typeof text !== "string" || text.length === 0) {
    throw new Error(`no 'embed' text supplied for placeholder {{${name}}}`);
  }
  return text;
}

const noEmbedMap = (names: string[]): Error =>
  new Error(`query has placeholder(s) {{${names.join("}}, {{")}}} but no 'embed' map was provided`);

/** Substitute `{{name}}` placeholders with embedded query vectors, inlined as
 * comma-separated float literals - this is what lets the vector_search /
 * hybrid_search table functions run from SQL (the engine itself never
 * embeds). The injected values are model floats, so there is no injection
 * surface; a referenced placeholder with no supplied text is a hard error. */
export async function applyEmbeds(
  sql: string,
  embeds: Record<string, string> | undefined,
  embedder: Embedder | null,
): Promise<string> {
  const referenced = placeholderNames(sql);
  if (referenced.length === 0) return sql;
  if (!embeds) throw noEmbedMap(referenced);
  if (!embedder) {
    throw new Error(`query has placeholder(s) {{${referenced.join("}}, {{")}}} but no embedder is configured (CX_NO_EMBED)`);
  }
  const literals = new Map<string, string>();
  for (const name of referenced) {
    const [vec] = await embedder.embed([embedTextFor(name, embeds)]);
    literals.set(name, `'${vec.join(",")}'`);
  }
  return sql
    .replace(QUOTED_PLACEHOLDER, (full, name) => literals.get(name) ?? full)
    .replace(PLACEHOLDER, (full, name) => literals.get(name) ?? full);
}

/** Read-only guard: one statement, and its first word SELECT or WITH. The
 * index is a derived artifact - mutating it through SQL is never useful;
 * re-index instead. The statement is read as every other check here reads
 * it (readStatement): a comment, a string or a quoted name is not code, so a
 * statement may open with a comment, a semicolon or a keyword inside any of
 * them counts for nothing, and a closing semicolon with only whitespace or
 * comments after it still ends the one statement. A block comment that
 * never closes is refused here in words the model can act on: the rest of
 * the statement is inside it, and the engine would refuse it too. Returns
 * the statement as written but trimmed and with a closing semicolon off its
 * end - comments and all, which the engine reads itself (the platform runs
 * a leading, trailing or nested comment, measured 2026-10-01) - so the
 * reading here decides only whether the statement runs, never what runs.
 *
 * Until 2026-10-01 this tested the raw text's first word and refused every
 * semicolon, so a statement opening with a `-- what this counts` line was
 * refused as not read-only: 13 of the 1,002 sql calls the demo's Infino arm
 * made from 2026-09-30, each one costing the model a turn, and on the
 * Wikipedia news-outlets question it turned one UNION ALL into four
 * statements. */
export function guardSql(sql: string): string {
  const { firstWord, more, unclosed } = readStatement(sql);
  if (unclosed) {
    throw new Error(
      "a /* comment in the statement never closes, so the rest of it would be read as the comment: close it with */ " +
        "(a /* inside a comment - a path like src/* - opens another that needs its own */), or write the note as a -- line",
    );
  }
  if (more) throw new Error("only a single statement is allowed");
  if (firstWord !== "select" && firstWord !== "with") {
    throw new Error("only read-only SELECT / WITH queries are allowed (the index is rebuilt by `cx index`, not mutated through SQL)");
  }
  return sql.trim().replace(/;\s*$/, "");
}

export async function runSql(
  handle: IndexHandle,
  embedder: Embedder | null,
  sql: string,
  embeds?: Record<string, string>,
): Promise<Array<Record<string, unknown>>> {
  // Guard before substituting: the embed text is never part of the statement
  // the guard reads, and floats carry nothing the guard cares about.
  const guarded = guardSql(sql);
  // The mismatch guard applies to every path that embeds a query, not just
  // `search` - a same-dimension model swap would otherwise return silently
  // wrong vector_search/hybrid_search results through SQL.
  if (embedder && placeholderNames(guarded).length > 0) checkQueryEmbedder(handle.manifest, embedder);
  const statement = await applyEmbeds(guarded, embeds, embedder);
  return localDb(handle).querySql(statement) as Array<Record<string, unknown>>;
}

// --- read: whole files and documents ------------------------------------------
//
// The numbered lines of the files the index named, several in one call: what
// a caller does after find, search or sql have named the files it wants,
// in place of one Read per file - and, over a hosted table of documents held
// as passages, in place of paging each document through `sql`. Both kinds of
// index come down to one map of line number to text per file, which one
// pager cuts to the ranges asked for, the line cap and the result's budget.

/** The most lines one file returns in one read; past it the result says
 * where the next page starts. Four hundred is a whole source file most of
 * the time and a bounded page of a long one. */
export const READ_LINES_CAP = 400;

/** The most files or documents one read names. */
export const READ_PATHS_MAX = 16;

/** Stands between two ranges of one file in a read of several: grep's group
 * separator, as a trimmed find block writes it, so the numbers on either
 * side say what was left out. */
const READ_RANGE_GAP = "--";

/** What a file past the result's budget says in place of its lines; its
 * `more` says where to start, as a page cut short does. */
const READ_PAST_BUDGET = "past the result budget - read it again from the line more names";

/** One line range of a read, 1-based and inclusive. */
export interface ReadRange {
  from: number;
  to: number;
}

/** Where the next page of a read starts: the line after the last one
 * returned, or - for a read of several ranges - the ranges still to come,
 * the first cut to start after that line, in the same paired form they were
 * asked for. */
export type ReadMore = { from: number; to?: number } | { from: number[]; to: number[] };

export interface ReadFileResult {
  path: string;
  /** The first and last line returned. */
  from: number;
  to: number;
  /** The lines, each numbered with its line in the file; in a read of
   * several ranges, READ_RANGE_GAP between two that do not meet. Empty past
   * the result budget, with `note` saying so. */
  lines: string;
  /** The file's last line as the index holds it. */
  total: number;
  /** Set when the ranges asked for go past the page: where to read next. */
  more?: ReadMore;
  note?: string;
}

export interface ReadFileMiss {
  path: string;
  error: string;
}

/** The files of a read that came back, without the misses. */
export function readHits(files: ReadonlyArray<ReadFileResult | ReadFileMiss>): ReadFileResult[] {
  return files.filter((f): f is ReadFileResult => !("error" in f));
}

/** One read call's arguments: the paths and where to start them. */
export interface ReadCall {
  paths: string[];
  from: number | number[];
  to?: number | number[];
}

/** The read calls that fetch the rest of every file a read cut short - by
 * the line cap or by the result's budget - one call per distinct `more`, so
 * files that resume at the same line share a call. Empty when every file
 * came back whole. Said on the result because `from` applies to every path
 * of a call: a caller handed several cut documents would otherwise have to
 * work out the calls itself, and one holding a cut document tends to go back
 * to paging it through sql. */
export function readNextCalls(files: ReadonlyArray<ReadFileResult | ReadFileMiss>): ReadCall[] {
  const calls = new Map<string, ReadCall>();
  for (const file of readHits(files)) {
    if (!file.more) continue;
    const key = JSON.stringify(file.more);
    const call = calls.get(key);
    if (call) call.paths.push(file.path);
    else calls.set(key, { paths: [file.path], ...file.more });
  }
  return [...calls.values()];
}

/** The ranges a read's `from` and `to` name. Plain numbers are one range
 * (either end left open); lists pair up in order, one range per pair -
 * `from [559, 1938], to [610, 1975]` is lines 559-610 and 1938-1975 - so the
 * windows around several places in a file come back in one call - what a
 * caller writes after a find has named several sites in one file. Undefined
 * when neither end is given: the whole file. */
export function readRanges(from: number | number[] | undefined, to: number | number[] | undefined): ReadRange[] | undefined {
  if (from === undefined && to === undefined) return undefined;
  if (!Array.isArray(from) && !Array.isArray(to)) {
    return [{ from: Math.max(1, from ?? 1), to: to ?? Number.MAX_SAFE_INTEGER }];
  }
  if (!Array.isArray(from) || !Array.isArray(to) || from.length !== to.length) {
    throw new Error(
      "several ranges are lists of the same length in from and to, paired in order: from [10, 200], to [40, 230] " +
        "reads lines 10-40 and 200-230",
    );
  }
  return from.map((f, i) => ({ from: Math.max(1, f), to: to[i] }));
}

/** Where a read cut at `last` resumes: the next line, with the same end, for
 * one range - an end the caller named is kept, so following `more` stops
 * where the caller asked; for several, every range not yet finished, the
 * first starting after `last`. */
function moreAfter(ranges: readonly ReadRange[], last: number): ReadMore {
  if (ranges.length === 1) {
    const { to } = ranges[0];
    return to === Number.MAX_SAFE_INTEGER ? { from: last + 1 } : { from: last + 1, to };
  }
  const rest = [...ranges]
    .sort((a, b) => a.from - b.from)
    .filter((r) => r.to > last)
    .map((r) => ({ from: Math.max(r.from, last + 1), to: r.to }));
  return { from: rest.map((r) => r.from), to: rest.map((r) => r.to) };
}

/** What every read takes: the ranges to cut each file to (the whole file
 * when absent) and the bytes the numbered lines of the whole result may take
 * as the result is sent - JSON-escaped and UTF-8 encoded (`serializedBytes`)
 * - which the caller, knowing the cap on one tool result, sets. */
export interface ReadOptions {
  ranges?: ReadRange[];
  budget: number;
}

/** The bytes `text` takes inside a JSON string, UTF-8 encoded: what a line
 * costs the result it is sent in. Escaping inflates text past its length - a
 * quote or a backslash doubles, a control character becomes six, a line
 * break two - and a character past ASCII is two to four bytes, so a page of
 * 60,000 characters can go out as 64 KB. */
function serializedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text)) - JSON_QUOTES_BYTES;
}

/** The two quotes JSON.stringify puts around a string, which a line inside
 * the page's one string does not bring with it. */
const JSON_QUOTES_BYTES = 2;

/** A line break between two lines of a page, as the result sends it: `\n`. */
const SERIALIZED_LINE_BREAK_BYTES = serializedBytes("\n");

/** The gap marker between two ranges, with the line break before it. */
const SERIALIZED_GAP_BYTES = serializedBytes(READ_RANGE_GAP) + SERIALIZED_LINE_BREAK_BYTES;

/** Each file's lines, by number, read into pages: the ranges asked for,
 * merged where they meet, at most READ_LINES_CAP lines a page, and the
 * budget shared across the files in order - a page ends where its lines
 * would pass what is left of it, the first file to carry lines carrying at
 * least one, and a file none of whose lines fit keeps its count and a note. A
 * page cut short - or not started - names where the next starts (`more`).
 * `files` holds a null for a path the index does not hold, which comes back
 * as a miss beside the others, never a failure of the call; a file's `note`,
 * when it has one, rides on its result. */
function readPages(
  files: ReadonlyArray<{ path: string; byLine: Map<number, string> | null; note?: string }>,
  opts: ReadOptions,
  missing: string,
): Array<ReadFileResult | ReadFileMiss> {
  const ranges = opts.ranges ?? [{ from: 1, to: Number.MAX_SAFE_INTEGER }];
  for (const r of ranges) {
    if (r.to < r.from) throw new Error(`to (${r.to}) is before from (${r.from})`);
  }
  const several = ranges.length > 1;
  const first = Math.min(...ranges.map((r) => r.from));
  let used = 0;
  // Whether a file has carried lines yet: the first to do so takes its first
  // line whatever its length, so a read never comes back with nothing.
  let carried = false;
  return files.map(({ path, byLine, note }): ReadFileResult | ReadFileMiss => {
    if (!byLine || byLine.size === 0) return { path, error: missing };
    const numbers = [...byLine.keys()].sort((a, b) => a - b);
    const total = numbers[numbers.length - 1];
    const wanted = numbers.filter((n) => ranges.some((r) => n >= r.from && n <= r.to));
    const room = opts.budget - used;
    const numbered: string[] = [];
    let bytes = 0;
    let taken = 0;
    for (const n of wanted) {
      if (taken === READ_LINES_CAP) break;
      const line = `${n}${LINE_NUMBER_SEPARATOR}${byLine.get(n)}`;
      const gap = several && taken > 0 && n !== wanted[taken - 1] + 1;
      // What the line adds to the page as the result sends it: itself, the
      // line break before it, and the gap marker's line where a range is
      // skipped - all as JSON-escaped UTF-8 bytes.
      const cost = serializedBytes(line) + (taken > 0 ? SERIALIZED_LINE_BREAK_BYTES : 0) + (gap ? SERIALIZED_GAP_BYTES : 0);
      if ((taken > 0 || carried) && bytes + cost > room) break;
      if (gap) numbered.push(READ_RANGE_GAP);
      numbered.push(line);
      bytes += cost;
      taken++;
    }
    if (taken === 0 && wanted.length > 0) {
      const notes = [READ_PAST_BUDGET, ...(note ? [note] : [])].join("; ");
      return { path, from: wanted[0], to: wanted[0], lines: "", total, more: moreAfter(ranges, wanted[0] - 1), note: notes };
    }
    used += bytes;
    if (taken > 0) carried = true;
    const last = wanted[taken - 1] ?? first;
    return {
      path,
      from: wanted[0] ?? first,
      to: last,
      lines: numbered.join("\n"),
      total,
      ...(wanted.length > taken ? { more: moreAfter(ranges, last) } : {}),
      ...(note ? { note } : {}),
    };
  });
}

/** The lines of the files named, from the local index rather than the disk -
 * the same numbered lines a search hit carries, for whole files at once.
 * Chunks are stitched by line number, so a line in two overlapping windows
 * appears once. Paged and budgeted by `readPages`. */
export async function readFiles(handle: IndexHandle, paths: string[], opts: ReadOptions): Promise<Array<ReadFileResult | ReadFileMiss>> {
  const db = localDb(handle);
  const files = paths.map((path) => {
    const rows = db.querySql(
      `SELECT start_line, ${CONTENT_COLUMN} FROM ${TABLE} WHERE path = ${sqlLiteral(path)} ORDER BY start_line`,
    ) as Array<Record<string, unknown>>;
    if (rows.length === 0) return { path, byLine: null };
    const byLine = new Map<number, string>();
    for (const row of rows) {
      const start = Number(row.start_line);
      String(row[CONTENT_COLUMN] ?? "")
        .split("\n")
        .forEach((text, i) => {
          if (!byLine.has(start + i)) byLine.set(start + i, text);
        });
    }
    return { path, byLine };
  });
  return readPages(files, opts, "not in the index");
}

// --- rows: the doors over a hosted table of another shape --------------------
//
// With CX_REMOTE_SEARCH the hosted table is the index, and it need not be the
// chunks table this client builds: CX_TABLE can name a table hydrated from a
// data set - job postings, tickets - whose columns the doors' constants do not
// describe. These are the same three doors over such a table, driven by its
// TableShape (table-shape.ts): `search` fuses the table's own text and
// embedding columns on the platform, `find` is the token intersection over
// its text column through the engine's `token_match` relation, and `sql` runs
// on the platform, where the `{{q:"..."}}` placeholder is embedded with the
// table's own model. Hits are rows, not chunks: a score, the key, the scalar
// columns, and the text columns as snippets. Nothing here touches the local
// engine or the local index, which is the point - a local build would drop
// and recreate the platform table it was pointed at.

/** One row as a hit: `score`, the key, the scalars, the text as snippets
 * (see `rowHit`). */
export type RowHit = RowRecord;

export interface RowSearchResult {
  query: string;
  /** "hybrid" when the table has an embedding column; "keyword" when the
   * platform ranked by BM25 alone because there is none to fuse. */
  ranking: "hybrid" | "keyword";
  table: string;
  /** The column that names a row in `hits`. */
  key: string;
  hits: RowHit[];
}

/** `search` over the rows of a hosted table: the platform fuses BM25 over
 * the table's text column with the vector leg over its embedding column,
 * embedding the query with the column's own model, or ranks by BM25 alone
 * when the table has no embedding column. The projection is the table's
 * (every column but the vectors), so a hit carries the row. */
export async function searchRows(
  hosted: Pick<HostedDb, "hybridSearch" | "bm25Search">,
  shape: TableShape,
  query: string,
  k = DEFAULT_SEARCH_K,
  question?: string,
  embedder?: () => Embedder | null,
): Promise<RowSearchResult> {
  if (shape.primaryText === "") throw new Error(`${shape.table} has no text column to search`);
  // With the question, the platform's grader orders a wider pool and the
  // top k come back (ReadChecks).
  const rerank = question?.trim() ? { question: question.trim(), k } : undefined;
  const asked = rerank ? ([rerank] as const) : ([] as const);
  // A column a writer filled with its own model is searched with the query
  // embedded here (`embedder`, that model); without one that loads, the
  // search is keyword alone rather than refused.
  let vectorColumn = shape.vectorColumn;
  let vector: number[] | undefined;
  if (vectorColumn && shape.vectorEmbeddedHere) {
    vector = await queryVectorHere(query, `${shape.table}.${vectorColumn}`, embedder);
    if (!vector) vectorColumn = null;
  }
  const rows = !vectorColumn
    ? await hosted.bm25Search(shape.table, shape.primaryText, query, k, shape.projection, ...asked)
    : vector
      ? await hosted.hybridSearch(shape.table, shape.primaryText, vectorColumn, query, k, shape.projection, rerank, vector)
      : await hosted.hybridSearch(shape.table, shape.primaryText, vectorColumn, query, k, shape.projection, ...asked);
  return {
    query,
    ranking: vectorColumn ? "hybrid" : "keyword",
    table: shape.table,
    key: shape.keyColumn,
    hits: rows.map((row) => rowHit(row, shape)),
  };
}

export interface RowFindResult {
  query: string;
  table: string;
  /** The text column every token of the query was matched in. */
  column: string;
  /** The column that names a row in `matches`. */
  key: string;
  /** Rows holding every token, as hits, cut at the limit. */
  matches: RowHit[];
  /** Rows holding every token across the table, before the limit. */
  total: number;
  /** Set when `total` exceeded the limit and `matches` was cut. */
  truncated?: boolean;
  /** Set when the platform's rerank cut matches at its pool (`overPoolNote`). */
  over_pool?: string;
}

/** How many rows a reranked read found past the platform's rerank pool,
 * which were neither graded nor returned: its coverage's `over_pool`, absent
 * when there were none; 0 for a read not reranked. */
export function overPool(rerank: RowRecord | undefined): number {
  const n = Number(rerank?.over_pool);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** What a result says of the rows a rerank's pool cut, so the reader knows
 * rows were left out rather than that there were no more. */
export function overPoolNote(n: number): string {
  return `${n} more row${n === 1 ? " was" : "s were"} found past the platform's rerank pool and left out: neither graded nor returned`;
}

/** The alias the table-wide count travels under beside each row: a name no
 * schema carries, so stripping it from a match can never take a column of
 * the table's own with it (a table may well have a `total`). */
const FIND_TOTAL_COLUMN = "__cx_total";

/** Rows a reranked find fetches for the platform's grader to order: the
 * platform's default rerank pool, the most one read's rows are graded from.
 * A search names its `k` and the platform widens it to the pool itself; a
 * statement names its own LIMIT, so a find widens it here. */
export const RERANK_POOL_ROWS = 1_000;

/** The statement a row find runs: every column of the row (the shape's
 * rowColumns) for the rows whose text column holds every token of `terms`
 * (`token_match` in `and` mode - the engine's inverted-list intersection,
 * unranked and complete), cut at `limit`, with the count of all such rows
 * beside each one. `COUNT(*) OVER ()` runs over the whole relation before
 * the cut, so the total and the rows come from one snapshot and cost one
 * metered call rather than a second statement. No search `score`: a token
 * match has no rank. `terms` travels as a SQL string literal, quotes
 * doubled. */
export function findRowsSql(shape: TableShape, terms: string, limit: number): string {
  const projection = shape.rowColumns.map(sqlIdentifier).join(", ");
  return (
    `SELECT COUNT(*) OVER () AS ${FIND_TOTAL_COLUMN}, ${projection} ` +
    `FROM token_match(${sqlLiteral(shape.table)}, ${sqlLiteral(shape.primaryText)}, ${sqlLiteral(terms)}, 'and') ` +
    `LIMIT ${limit}`
  );
}

/** `find` over the rows of a hosted table: the rows whose text column holds
 * every token of `query`, matched by the index's own analyzer. Token
 * semantics, not grep's: a code chunk can be checked line by line for the
 * literal afterwards, but a row is one long text with no line to cite, so
 * the index's answer is the answer. The analyzer named in a refusal is the
 * platform's default for a bare column; both analyzers agree on whether a
 * query holds a token at all. */
export async function findRows(
  hosted: Pick<HostedDb, "querySqlChecked"> & Partial<Pick<HostedDb, "reranksOnRead">>,
  shape: TableShape,
  query: string,
  opts: { limit?: number; question?: string } = {},
): Promise<RowFindResult> {
  if (shape.primaryText === "") throw new Error(`${shape.table} has no text column to match in`);
  const limit = checkFindQuery(query, PLATFORM_DEFAULT_ANALYZER, shape.primaryText, opts.limit);
  // With the question, the statement fetches the rerank pool and the
  // platform's grader returns the `limit` it puts first (ReadChecks). The
  // matches arrive in index order, so a statement cut at `limit` would have
  // the grader order only the first matches of the index, not the best.
  // A platform that has already said it runs no grader gets the plain
  // statement: a pool fetched for nobody to grade is cut here unread.
  const question = hosted.reranksOnRead === false ? undefined : opts.question?.trim();
  const checks = question ? { rerank: { question, k: limit } } : {};
  const fetched = question ? Math.max(limit, RERANK_POOL_ROWS) : limit;
  const { rows, rerank } = await hosted.querySqlChecked(findRowsSql(shape, plainTerms(query), fetched), checks);
  const total = rows.length > 0 ? Number(rows[0][FIND_TOTAL_COLUMN]) : 0;
  // A platform that did not rerank (one without the grader) returns the
  // whole pool: the caller still gets `limit`.
  const matches = rows.slice(0, limit).map(({ [FIND_TOTAL_COLUMN]: _total, ...row }) => rowHit(row, shape));
  const cut = overPool(rerank);
  return {
    query,
    table: shape.table,
    column: shape.primaryText,
    key: shape.keyColumn,
    matches,
    total,
    ...(total > matches.length ? { truncated: true } : {}),
    ...(cut > 0 ? { over_pool: overPoolNote(cut) } : {}),
  };
}

// A document of a table loaded as passages is NOT the rows sharing its path.
// The load copies a record's columns onto each of its passages except the
// ones it keeps on the first passage alone - by default every nested column
// and every long text column not embedded with the passage - and on a table
// of documents that can be `path` itself: NULL on every passage but
// `chunk = 0`. A read by `WHERE path IN (...)` then gets one passage a
// document. Which columns stay on the first passage is not in the load's
// record, so no column can be trusted to name every passage. What does: the
// load appends a record's passages together, so passage k sits at the engine
// id of its first passage plus k - except where a commit boundary fell inside
// a record, whose rest begins the next commit's block of ids.

/** The engine id as a read selects it: as text, since it is 32 digits and a
 * number would round it. */
const READ_ID_ALIAS = "__cx_id";
/** The ids one round of the walk reads past each document's last passage: a
 * typical document runs to a few dozen passages, so most are read in one
 * round. */
const READ_WALK_WINDOW = 256n;
/** The rounds of the walk at most, past which a document is returned as far
 * as it got, with a note: READ_WALK_WINDOW passages a round. */
const READ_WALK_ROUNDS_MAX = 64;

/** The cells a read selects of a passage beside its id and text. */
function readCells(shape: TableShape, document: TableDocument): string[] {
  return [document.textColumn, ...shape.rowColumns.filter((c) => c !== ENGINE_ID_COLUMN && c !== document.textColumn)];
}

/** The statement that finds each named document's first row: the row whose
 * path column is the path - and, for a table of passages, whose number is 0,
 * the one row a load keeps a first-passage-only path on - with every cell,
 * which the walk matches a passage across a commit boundary against. Paths
 * travel as SQL string literals, quotes doubled. */
export function readHeadsSql(shape: TableShape, document: TableDocument, paths: readonly string[]): string {
  const cells = readCells(shape, document).map(sqlIdentifier).join(", ");
  return (
    `SELECT CAST(${ENGINE_ID_COLUMN} AS VARCHAR) AS ${sqlIdentifier(READ_ID_ALIAS)}, ${cells} FROM ${shape.table} ` +
    `WHERE ${sqlIdentifier(document.pathColumn)} IN (${paths.map(sqlLiteral).join(", ")})` +
    (document.orderColumn ? ` AND ${sqlIdentifier(document.orderColumn)} = 0` : "")
  );
}

/** The statement one round of the walk runs: the id, number and text of the
 * rows in each id range, every document's in one statement. */
export function readWindowSql(shape: TableShape, document: TableDocument, windows: ReadonlyArray<readonly [bigint, bigint]>): string {
  const ranges = windows.map(([low, high]) => `(${ENGINE_ID_COLUMN} BETWEEN '${low}' AND '${high}')`).join(" OR ");
  return (
    `SELECT CAST(${ENGINE_ID_COLUMN} AS VARCHAR) AS ${sqlIdentifier(READ_ID_ALIAS)}, ` +
    `${sqlIdentifier(document.orderColumn!)}, ${sqlIdentifier(document.textColumn)} FROM ${shape.table} WHERE ${ranges}`
  );
}

/** The statement that finds where a document goes on past a commit
 * boundary: the rows numbered one of `numbers` that begin a block of ids -
 * no row holds the id before theirs - with every cell, for the walk to match
 * against the document's first row. Only the candidates' predecessors are
 * looked up - the rows whose id is one less than a candidate's - so the
 * statement reads the rows numbered as asked and those ids, never the
 * table joined against itself. */
export function readContinuationSql(shape: TableShape, document: TableDocument, numbers: readonly number[]): string {
  const cells = readCells(shape, document).map((c) => `a.${sqlIdentifier(c)}`).join(", ");
  const numbered = `${sqlIdentifier(document.orderColumn!)} IN (${[...new Set(numbers)].join(", ")})`;
  const id = ENGINE_ID_COLUMN;
  return (
    `SELECT CAST(a.${id} AS VARCHAR) AS ${sqlIdentifier(READ_ID_ALIAS)}, ${cells} FROM ${shape.table} a ` +
    `WHERE a.${numbered} AND a.${id} NOT IN (` +
    `SELECT ${id} + 1 FROM ${shape.table} WHERE ${id} IN (SELECT ${id} - 1 FROM ${shape.table} WHERE ${numbered}))`
  );
}

/** Whether `row` is a passage of the document `head` begins: every cell the
 * passage carries - its id, number and text aside - is a copy of the
 * head's, since a load leaves a first-passage-only column empty on the rest
 * and copies every other. At least one cell must be compared, or nothing
 * ties the row to the head. */
function passageOf(row: RowRecord, head: RowRecord, document: TableDocument): boolean {
  let compared = 0;
  for (const [name, value] of Object.entries(row)) {
    if (name === READ_ID_ALIAS || name === document.orderColumn || name === document.textColumn) continue;
    if (value === null || value === undefined) continue;
    if (jsonify(value) !== jsonify(head[name])) return false;
    compared++;
  }
  return compared > 0;
}

/** A row's text cell, or "" when it has none. */
function passageText(row: RowRecord, document: TableDocument): string {
  // A document of records whose text sits in several columns (a session of
  // a conversations table: a message's `content`, a tool's `tool_result`)
  // reads each row as the text of those it holds, so a tool row is not an
  // empty line.
  if (document.textColumns && document.textColumns.length > 0) {
    return document.textColumns
      .map((column) => row[column])
      .filter((cell): cell is string => typeof cell === "string" && cell !== "")
      .join(" ");
  }
  const cell = row[document.textColumn];
  return typeof cell === "string" ? cell : "";
}

/** One document's walk: its first row, the passages read so far, the id of
 * the last, the number the next must carry, and why it stopped. */
interface Walk {
  head: RowRecord;
  texts: string[];
  last: bigint;
  next: number;
  done: boolean;
  note?: string;
}

/** Every passage of each document `heads` begin, in order: the rows at the
 * ids after the first passage's, numbered 1, 2, ... without a break, read a
 * window a round for every open document in one statement; where a block of
 * ids ends under a document (a commit boundary), the one row that begins a
 * block, carries the next number and copies the head's cells (`passageOf`)
 * - found for every such document in one statement - and the walk goes on
 * from it. A document ends at a row of another number (the next record's
 * first passage), or at a block's end that nothing continues. More than one
 * row that could continue it is not guessed between: the document ends
 * there, with a note. */
async function walkPassages(
  hosted: Pick<HostedDb, "querySql">,
  shape: TableShape,
  document: TableDocument,
  heads: readonly RowRecord[],
): Promise<Walk[]> {
  const walks: Walk[] = heads.map((head) => ({
    head,
    texts: [passageText(head, document)],
    last: BigInt(String(head[READ_ID_ALIAS])),
    next: 1,
    done: false,
  }));
  const order = document.orderColumn!;
  for (let round = 0; round < READ_WALK_ROUNDS_MAX; round++) {
    const open = walks.filter((w) => !w.done);
    if (open.length === 0) return walks;
    const windows = open.map((w) => [w.last + 1n, w.last + READ_WALK_WINDOW] as const);
    const byId = new Map<bigint, RowRecord>();
    for (const row of await hosted.querySql(readWindowSql(shape, document, windows))) byId.set(BigInt(String(row[READ_ID_ALIAS])), row);
    const boundaries: Walk[] = [];
    open.forEach((walk, i) => {
      const end = windows[i][1];
      while (walk.last < end) {
        const row = byId.get(walk.last + 1n);
        if (!row) {
          // No row holds the next id: a block of ids ends here.
          boundaries.push(walk);
          return;
        }
        if (Number(row[order]) !== walk.next) {
          walk.done = true;
          return;
        }
        walk.texts.push(passageText(row, document));
        walk.last += 1n;
        walk.next += 1;
      }
    });
    if (boundaries.length === 0) continue;
    const candidates = await hosted.querySql(readContinuationSql(shape, document, boundaries.map((w) => w.next)));
    for (const walk of boundaries) {
      const found = candidates.filter((row) => Number(row[order]) === walk.next && passageOf(row, walk.head, document));
      if (found.length !== 1) {
        walk.done = true;
        if (found.length > 1) {
          walk.note = `its passages from ${order} ${walk.next} on could not be told from another document's, so it ends there`;
        }
        continue;
      }
      walk.texts.push(passageText(found[0], document));
      walk.last = BigInt(String(found[0][READ_ID_ALIAS]));
      walk.next += 1;
    }
  }
  for (const walk of walks.filter((w) => !w.done)) {
    walk.note = `read to ${order} ${walk.next - 1}, past which this read does not follow a document`;
  }
  return walks;
}

/** `read` over a hosted table of documents (`TableShape.document`): each
 * named document's first row by the table's own path column, then - for a
 * table of passages - every passage after it (`walkPassages`), joined in
 * order, a passage to a line break, into the document's text, numbered by
 * line from 1 and paged as a file of the local index is (`readPages`). Each
 * statement serves every document named. The document is read whole and cut
 * to its page here, since where a line falls among the passages is known
 * only once they are joined. */
export async function readRows(
  hosted: Pick<HostedDb, "querySql">,
  shape: TableShape,
  paths: string[],
  opts: ReadOptions,
): Promise<Array<ReadFileResult | ReadFileMiss>> {
  const document = shape.document;
  if (!document) throw new Error(`${shape.table} has no path column naming a document: read its rows with sql by ${shape.keyColumn}`);
  const heads = (await hosted.querySql(readHeadsSql(shape, document, paths))).sort((a, b) =>
    BigInt(String(a[READ_ID_ALIAS])) < BigInt(String(b[READ_ID_ALIAS])) ? -1 : 1,
  );
  // A table of records: a document is its row (or rows), in the order of
  // their ids. A table of passages: each first passage's walk.
  const pieces = document.orderColumn
    ? (await walkPassages(hosted, shape, document, heads)).map((walk) => ({ row: walk.head, text: walk.texts.join("\n"), note: walk.note }))
    : heads.map((row) => ({ row, text: passageText(row, document), note: undefined }));
  const files = paths.map((path) => {
    const mine = pieces.filter((piece) => String(piece.row[document.pathColumn] ?? "") === path);
    if (mine.length === 0) return { path, byLine: null };
    const text = mine.map((piece) => piece.text).join("\n");
    const notes = mine.map((piece) => piece.note).filter((n): n is string => n !== undefined);
    return {
      path,
      byLine: new Map(text.split("\n").map((line, i) => [i + 1, line] as const)),
      ...(notes.length > 0 ? { note: notes.join("; ") } : {}),
    };
  });
  return readPages(files, opts, `not in ${shape.table}`);
}

/** `sql` with every `{{name}}` placeholder the caller supplied embed text
 * for rewritten to the platform's inline `{{q:"text"}}`, which the platform
 * embeds server-side - there is no local embedder in this path, and none is
 * wanted: the table's column was embedded by the platform's model, and a
 * query vector from any other would rank against a space it does not belong
 * to. A placeholder already in the inline form has no `{{name}}` to match
 * and passes through untouched; a `{{name}}` with no text is the same error
 * as locally. The platform reads the text up to the first `"}}`, so a text
 * containing that sequence cannot be sent. */
export function foldEmbeds(sql: string, embeds: Record<string, string> | undefined): string {
  const referenced = placeholderNames(sql);
  if (referenced.length === 0) return sql;
  if (!embeds) throw noEmbedMap(referenced);
  const fold = (full: string, name: string): string => {
    const text = embedTextFor(name, embeds);
    if (text.includes(HOSTED_PLACEHOLDER_CLOSE)) {
      throw new Error(`the embed text for {{${name}}} contains ${HOSTED_PLACEHOLDER_CLOSE}, which ends the platform's placeholder`);
    }
    return `${HOSTED_PLACEHOLDER_OPEN}${text}${HOSTED_PLACEHOLDER_CLOSE}`;
  };
  // A quoted placeholder loses its quotes: the platform's vector carries its
  // own, and a platform that predates reading `'{{q:"..."}}'` as one would
  // double them.
  return sql.replace(QUOTED_PLACEHOLDER, fold).replace(PLACEHOLDER, fold);
}

/** `query` embedded with `embedder` (the model a LOCAL_EMBEDDING_COLUMN is
 * filled with), or undefined - said on stderr - when there is none, it
 * cannot load, or it gives another width than such a column holds: a vector
 * of another width ranks nothing, and the platform refuses it. */
async function queryVectorHere(
  query: string,
  column: string,
  embedder: (() => Embedder | null) | undefined,
): Promise<number[] | undefined> {
  try {
    const model = embedder?.() ?? null;
    if (!model) {
      console.error(`${column} is filled on its writer's machine and no query embedder is configured here: searched by keyword`);
      return undefined;
    }
    const [vector] = await model.embed([query]);
    if (vector?.length === LOCAL_EMBEDDING_DIM) return vector;
    console.error(`${model.model} gives ${vector?.length ?? 0} values where ${column} holds ${LOCAL_EMBEDDING_DIM}: searched by keyword`);
  } catch (err) {
    console.error(`the query embedder for ${column} could not run (${(err as Error).message}): searched by keyword`);
  }
  return undefined;
}

/** `sql` with each `{{q:"text"}}` - bare, or a whole string literal - that
 * stands as the query vector of a vector_search or hybrid_search call over
 * LOCAL_EMBEDDING_COLUMN replaced with the text embedded here, as the
 * quoted CSV literal the platform substitutes for its own placeholders: the
 * platform has no model for that column and refuses to embed a query for
 * it. The column a placeholder searches is the string argument just before
 * it - vector_search(table, column, vector, k), hybrid_search(table, text
 * column, text, column, vector, k). Every other placeholder is left for the
 * platform. Raises when the embedder cannot run or gives another width. */
export async function embedLocalQueries(sql: string, embedder: () => Embedder | null): Promise<string> {
  if (!sql.includes(LOCAL_EMBEDDING_COLUMN)) return sql;
  const here = readStatement(sql).queryVectors.filter((q) => q.column === LOCAL_EMBEDDING_COLUMN);
  if (here.length === 0) return sql;
  const model = embedder();
  if (!model) throw new Error(`the statement searches ${LOCAL_EMBEDDING_COLUMN}, which is embedded on its writer's machine, and no query embedder is configured here`);
  const vectors = await model.embed(here.map((q) => q.text));
  let out = "";
  let copied = 0;
  here.forEach((q, n) => {
    if (vectors[n]?.length !== LOCAL_EMBEDDING_DIM) {
      throw new Error(`${model.model} gives ${vectors[n]?.length ?? 0} values where ${LOCAL_EMBEDDING_COLUMN} holds ${LOCAL_EMBEDDING_DIM}`);
    }
    out += `${sql.slice(copied, q.at)}'${vectors[n].join(",")}'`;
    copied = q.at + q.length;
  });
  return out + sql.slice(copied);
}

/** `sql` over the rows of a hosted table: the same read-only guard, then the
 * statement runs on the platform with its placeholders folded into the form
 * the platform embeds - those over a column filled on its writer's machine
 * embedded here first, with `embedder` (embedLocalQueries). */
export async function runSqlRows(
  hosted: Pick<HostedDb, "querySqlChecked">,
  sql: string,
  embeds?: Record<string, string>,
  checks: ReadChecks = {},
  embedder?: () => Embedder | null,
): Promise<CheckedRows> {
  const folded = foldEmbeds(guardSql(sql), embeds);
  return hosted.querySqlChecked(embedder ? await embedLocalQueries(folded, embedder) : folded, checks);
}
