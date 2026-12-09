// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Usage accounting: the per-call receipt and the on-disk ledger behind
// `cx usage`. Both are built from the same structured entry so the whole-file
// stat runs once. Everything is local and factual - tokens are a `~` chars/4
// estimate (we can't run the agent's tokenizer), and nothing leaves the
// machine: the ledger is a plain JSONL file inside the repo's index dir.

import { appendFileSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { jsonify, hostedTelemetry, type CallTelemetry, type FindResult, type RowFindResult, type RowHit, type RowSearchResult, type SearchResult } from "./searcher.js";
import type { HostedDb } from "./hosted.js";

/** Rough tokens-per-char - the standard heuristic for English + code. Kept
 * deliberately simple: usage reports `~` figures, not a billed count. */
const CHARS_PER_TOKEN = 4;

export const estTokens = (s: string): number => Math.ceil(s.length / CHARS_PER_TOKEN);

/** Running totals for one server session (the long-lived `cx mcp` process). */
export interface SessionUsage {
  queries: number;
  returnedTokens: number;
}

export const newSession = (): SessionUsage => ({ queries: 0, returnedTokens: 0 });

/** Whether usage accounting is on. Default on - off only when CX_NO_RECEIPT is
 * set. One switch governs both the inline receipt and the ledger, shared by the
 * MCP server and the CLI. */
export const receiptEnabled = (): boolean =>
  !["1", "true", "yes"].includes((process.env.CX_NO_RECEIPT ?? "").toLowerCase());

// --- the structured entry ---------------------------------------------------

/** One recorded query: what was asked and a compact summary of what came back.
 * Deliberately does not store chunk content - the ledger points at path:line,
 * it doesn't duplicate the repo. */
export interface UsageEntry {
  ts: string;
  /** The tool as the model saw it. */
  tool: "find" | "search" | "sql" | "read" | "card" | "ask";
  query: string;
  returnedTokens: number;
  /** search only: whole-file size of the distinct files the hits came from. */
  wholeFileTokens?: number | null;
  ranking?: "hybrid" | "keyword";
  /** search and find: the response, as the regions you'd jump to (a find
   * match is a single line, so its start and end are the same). */
  hits?: Array<{ path: string; startLine: number; endLine: number }>;
  /** find only: matching lines across the repo, before the limit. */
  matches?: number;
  /** search and find over the rows of a hosted table of another shape (the
   * MCP server's CX_REMOTE_SEARCH against a table that is not the chunks
   * table): the table, so a reader of the ledger knows `hits` are its rows -
   * each row's key where a chunk's path goes, and no line span - and not
   * places in a repository. */
  table?: string;
  /** sql only. */
  rows?: number;
  /** sql only: a truncated preview of the returned rows (the answer itself). */
  rowsPreview?: string;
  /** What the platform call behind this entry cost on
   * the wire - the round trip of the answering request, the read/write
   * tokens the platform metered and the bytes its egress meter recorded
   * (from its response headers, when present). Lives in the ledger, never
   * in the tool result. */
  platform?: { rttMs: number; readTokens?: number; writeTokens?: number; resultBytes?: number };
  /** ask only: the inference tokens the platform billed for the model calls
   * of its retrieval loop (the response's `inference_tokens`), beside the
   * read tokens of the searches it ran. */
  inferenceTokens?: number;
}

/** Best-effort sum of the on-disk size (as tokens) of the distinct files the
 * hits came from - the "what reading them whole would cost" counterfactual.
 * Conservative: a file we can't stat is skipped, never guessed, so the figure
 * only ever understates the whole-file cost. null when nothing was stattable. */
function wholeFileTokens(paths: string[], root: string): number | null {
  let total = 0;
  let counted = 0;
  for (const p of paths) {
    try {
      total += Math.ceil(statSync(resolve(root, p)).size / CHARS_PER_TOKEN);
      counted++;
    } catch {
      // unreadable/moved since indexing - drop it rather than mislead
    }
  }
  return counted > 0 ? total : null;
}

export function searchEntry(result: SearchResult, root: string): UsageEntry {
  const hits = result.hits.map((h) => ({ path: h.path, startLine: h.startLine, endLine: h.endLine }));
  const files = [...new Set(hits.map((h) => h.path))];
  return {
    ts: new Date().toISOString(),
    tool: "search",
    query: result.query,
    returnedTokens: result.hits.reduce((n, h) => n + estTokens(h.content), 0),
    wholeFileTokens: wholeFileTokens(files, root),
    ranking: result.ranking,
    hits,
  };
}

/** A find returns one line per match, so what it cost is the matches as
 * they were written; the whole-file counterfactual is search's and does not
 * apply - grep never read the files whole either.
 *
 * `counted` is the `-c` / count mode, where the caller gets the per-file
 * counts and NOT the match list. Pricing the list there overstated the cost by
 * the whole payload that was never printed - measured at "~21.4k tokens" for
 * 49 lines of counts - and a receipt is only worth having if it is the thing
 * that was returned. The mode has to be passed in because the result carries
 * both shapes and cannot know which the caller rendered. `rendered` is the
 * text the caller actually wrote out when it is not the JSON (the MCP tool
 * writes grep's shape); the receipt prices that. */
export function findEntry(result: FindResult, counted = false, rendered?: string): UsageEntry {
  const returned = rendered ?? (counted ? jsonify(result.byFile) : jsonify(result.matches));
  return {
    ts: new Date().toISOString(),
    tool: "find",
    query: result.query,
    returnedTokens: estTokens(returned),
    // The places a caller would jump to. In count mode there are none: a
    // per-file count is not a location, and claiming one line per file would
    // put a line number on the receipt that the caller never saw.
    ...(counted ? {} : { hits: result.matches.map((m) => ({ path: m.path, startLine: m.line, endLine: m.line })) }),
    matches: result.total,
  };
}

/** The line span recorded for a row: a row has no lines, and 0 is never a
 * line number, so it reads as "none" rather than as line zero. */
const NO_LINE = 0;

/** A row hit as the ledger records a place: its key stands where a chunk's
 * path does, since it is what a reader would look the row up by. */
const rowPlace = (hit: RowHit, key: string) => ({ path: String(hit[key] ?? ""), startLine: NO_LINE, endLine: NO_LINE });

/** A search over a hosted table's rows: what it cost is the hits serialized,
 * since a row hit has no single content cell, and what it points at is each
 * row's key. No whole-file counterfactual - the rows came from no file. The
 * platform's metered tokens ride on the entry through `withPlatform`, as
 * they do for a hosted chunks search. */
export function rowSearchEntry(result: RowSearchResult): UsageEntry {
  return {
    ts: new Date().toISOString(),
    tool: "search",
    query: result.query,
    returnedTokens: estTokens(jsonify(result.hits)),
    ranking: result.ranking,
    hits: result.hits.map((h) => rowPlace(h, result.key)),
    table: result.table,
  };
}

/** A find over a hosted table's rows: the matches serialized, each row's key
 * as its place, and the table-wide total as `matches` - the count is what
 * was counted, as it is for lines. */
export function rowFindEntry(result: RowFindResult): UsageEntry {
  return {
    ts: new Date().toISOString(),
    tool: "find",
    query: result.query,
    returnedTokens: estTokens(jsonify(result.matches)),
    hits: result.matches.map((h) => rowPlace(h, result.key)),
    matches: result.total,
    table: result.table,
  };
}

/** A read returns the numbered lines of the files named, so what it cost is
 * those lines, and what it points at is each file's span. The files are the
 * query, since a read has no other. `table` is set for the documents of a
 * hosted table of rows, as it is for a search or find over one. */
export function readEntry(files: ReadonlyArray<{ path: string; from: number; to: number; lines: string }>, table?: string): UsageEntry {
  return {
    ts: new Date().toISOString(),
    tool: "read",
    query: files.map((f) => f.path).join(", "),
    returnedTokens: files.reduce((n, f) => n + estTokens(f.lines), 0),
    hits: files.map((f) => ({ path: f.path, startLine: f.from, endLine: f.to })),
    ...(table !== undefined ? { table } : {}),
  };
}

const ROWS_PREVIEW_CAP = 2000;

export function sqlEntry(query: string, rows: Array<Record<string, unknown>>): UsageEntry {
  const serialized = jsonify(rows);
  return {
    ts: new Date().toISOString(),
    tool: "sql",
    query,
    returnedTokens: estTokens(serialized),
    rows: rows.length,
    rowsPreview: serialized.length > ROWS_PREVIEW_CAP ? serialized.slice(0, ROWS_PREVIEW_CAP) + "..." : serialized,
  };
}

/** An ask returns the rows the platform's retrieval loop found; it is billed
 * for the reads of that call (and of the read that completed a cut result,
 * when there was one) and for the loop's own model calls. */
export function askEntry(question: string, result: unknown, inferenceTokens: number): UsageEntry {
  return {
    ts: new Date().toISOString(),
    tool: "ask",
    query: question,
    returnedTokens: estTokens(jsonify(result)),
    inferenceTokens,
  };
}

/** A card call returns the table's description, so what it cost the caller
 * is that serialized. It retrieves no code, so it records no places and no
 * rows: a card is not a hit, and counting it as one would put a saving on
 * the receipt that no file backs. */
export function cardEntry(card: Record<string, unknown>): UsageEntry {
  return {
    ts: new Date().toISOString(),
    tool: "card",
    query: String(card.table ?? ""),
    returnedTokens: estTokens(jsonify(card)),
  };
}

/** Attach the platform telemetry of the call that answered this entry's
 * question (its round trip and the tokens the platform metered) - read right
 * after the call, while the client's last call is that one. A no-op without a
 * platform client. Ledger-only: neither the receipt nor the tool result the
 * model sees carries it. */
export function withPlatform(entry: UsageEntry, source: { hosted?: HostedDb }): UsageEntry {
  const platform = hostedTelemetry(source);
  if (platform) entry.platform = platform;
  return entry;
}

/** `entry` with the telemetry of each platform call behind it added to its
 * platform figures: the call that answered (captured with `callTelemetry`
 * the moment it resolved, before any other await, so a concurrent tool call
 * cannot have replaced the client's last call) and any made beside it
 * through a client of its own - the `sql` verdict, a memory recall. Several
 * platform reads, one ledger line, so the charge shows them all. Undefined
 * calls are skipped. */
export function withCalls(entry: UsageEntry, ...calls: Array<CallTelemetry | undefined>): UsageEntry {
  const sum = (a: number | undefined, b: number | undefined) => (a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0));
  for (const call of calls) {
    if (!call) continue;
    const own = entry.platform;
    const readTokens = sum(own?.readTokens, call.readTokens);
    const writeTokens = sum(own?.writeTokens, call.writeTokens);
    const resultBytes = sum(own?.resultBytes, call.resultBytes);
    entry.platform = {
      rttMs: (own?.rttMs ?? 0) + call.rttMs,
      ...(readTokens !== undefined ? { readTokens } : {}),
      ...(writeTokens !== undefined ? { writeTokens } : {}),
      ...(resultBytes !== undefined ? { resultBytes } : {}),
    };
  }
  return entry;
}

/** `entry` with what a result's recalled memory (core/memory.ts) adds to
 * the tokens the caller reads: the receipt, the session total and `cx usage`
 * then count everything the model received. A no-op without memory. */
export function withMemoryTokens(entry: UsageEntry, memory: unknown): UsageEntry {
  if (memory) entry.returnedTokens += estTokens(jsonify(memory));
  return entry;
}

// --- the one-line receipt ----------------------------------------------------

/** 1203 -> "1.2k", 300 -> "300". */
export function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** The terse receipt line for an entry, ASCII-only so it can't mojibake.
 * Mutates and appends the running total when a session is supplied. */
export function formatReceipt(entry: UsageEntry, session?: SessionUsage): string {
  const parts: string[] = [];
  if (entry.table !== undefined && (entry.tool === "search" || entry.tool === "find")) {
    // Rows of a hosted table: there are no files to count, and a find's
    // count is the table-wide total, as it is the repo-wide one for lines.
    parts.push(`returned ~${fmtTokens(entry.returnedTokens)} tokens | ${plural(entry.matches ?? entry.hits?.length ?? 0, "row", "rows")}`);
  } else if (entry.tool === "search") {
    const hits = entry.hits ?? [];
    const files = new Set(hits.map((h) => h.path)).size;
    // Just what was returned - no "vs whole file" counterfactual here: it's an
    // estimate of a road not taken, not a measured saving, so we don't assert
    // it after every response. The raw wholeFileTokens still lives in the entry
    // for anyone who wants to reason about it from the ledger.
    parts.push(`returned ~${fmtTokens(entry.returnedTokens)} tokens | ${plural(hits.length, "chunk", "chunks")} / ${plural(files, "file", "files")}`);
  } else if (entry.tool === "find") {
    const hits = entry.hits ?? [];
    const files = new Set(hits.map((h) => h.path)).size;
    // The repo-wide count, not just the lines returned: a cut result still
    // tells the reader how many matches exist.
    parts.push(`returned ~${fmtTokens(entry.returnedTokens)} tokens | ${plural(entry.matches ?? hits.length, "match", "matches")} / ${plural(files, "file", "files")}`);
  } else if (entry.tool === "read") {
    const files = new Set((entry.hits ?? []).map((h) => h.path)).size;
    const counted = entry.table !== undefined ? plural(files, "document", "documents") : plural(files, "file", "files");
    parts.push(`returned ~${fmtTokens(entry.returnedTokens)} tokens | ${counted}`);
  } else if (entry.tool === "ask") {
    // An ask is billed for its retrieval loop's model calls as well as its
    // reads, so the receipt names that figure beside what came back.
    parts.push(`returned ~${fmtTokens(entry.returnedTokens)} tokens | ~${fmtTokens(entry.inferenceTokens ?? 0)} inference tokens`);
  } else {
    parts.push(`returned ~${fmtTokens(entry.returnedTokens)} tokens | ${plural(entry.rows ?? 0, "row", "rows")}`);
  }
  if (session) {
    session.queries++;
    session.returnedTokens += entry.returnedTokens;
    parts.push(`invoked ${session.queries}x this session (~${fmtTokens(session.returnedTokens)} tokens total)`);
  }
  return parts.join(" | ");
}

// --- the on-disk ledger ------------------------------------------------------

/** The usage log lives beside the manifest in the index dir; the engine ignores
 * foreign files in its catalog root, and `.infino/` is already gitignored. */
export const USAGE_LOG = "usage.jsonl";
export const usageLogPath = (indexDir: string): string => join(indexDir, USAGE_LOG);

/** Append one entry. Best-effort: accounting must never break a query, so a
 * write failure (read-only dir, race) is swallowed. */
export function recordUsage(indexDir: string, entry: UsageEntry): void {
  try {
    appendFileSync(usageLogPath(indexDir), jsonify(entry) + "\n");
  } catch {
    // logging is a convenience, not a guarantee
  }
}

/** Read the ledger back, oldest first. Tolerant of a partially-written last
 * line and of hand-edits - unparseable lines are skipped. */
export function readUsage(indexDir: string): UsageEntry[] {
  let raw: string;
  try {
    raw = readFileSync(usageLogPath(indexDir), "utf8");
  } catch {
    return [];
  }
  const out: UsageEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as UsageEntry);
    } catch {
      // skip a torn or edited line
    }
  }
  return out;
}

export function clearUsage(indexDir: string): void {
  rmSync(usageLogPath(indexDir), { force: true });
}

// --- prompt telemetry (local, via Claude Code hooks) ------------------------
//
// The receipt is server-side and can only count its own invocations - it can't
// see how many prompts you ran or turns where it wasn't called. That "used in
// K of N prompts" ratio lives in the client, so we collect it from Claude Code
// hooks: UserPromptSubmit ticks the prompt count, PostToolUse on a code-context
// tool ticks the invocation count (and marks the prompt as one that used it).
// Everything stays in a local file; nothing is sent anywhere.

export const PROMPT_STATS = "prompt-stats.json";
export const promptStatsPath = (indexDir: string): string => join(indexDir, PROMPT_STATS);

/** Per-session prompt/invocation counters, keyed by Claude Code session id. */
export interface PromptStats {
  sessionId: string;
  startedAt: string;
  lastAt: string;
  /** UserPromptSubmit events - how many prompts the user ran. */
  prompts: number;
  /** code-context tool invocations across the session. */
  cxCalls: number;
  /** prompts in which code-context was used at least once. */
  promptsWithCx: number;
  /** transient: has the current prompt already used code-context. */
  curPromptUsedCx: boolean;
  /** code-context invocations by tool (`find`, `search`, `sql`): which door
   * the agent actually walks through. Absent on stats files written before
   * it was recorded. */
  cxCallsByTool?: Record<string, number>;
  /** The first tool the agent called in each prompt, counted by name - a
   * code-context tool by its short name, anything else (Grep, Read, Bash)
   * by the name the hook delivered. This is the selection signal: whether a
   * grep-shaped prompt opens with `find` or with Grep. Only the tools the
   * PostToolUse hook is configured to forward are visible, so with the
   * default `mcp__code-context.*` matcher it records code-context tools
   * only; widen the matcher to see the rest. Absent on older stats files. */
  firstToolByPrompt?: Record<string, number>;
  /** transient: has the current prompt's first tool call been recorded. */
  curPromptFirstToolSeen?: boolean;
}

/** The shape Claude Code delivers to a hook command on stdin (subset we use). */
export interface HookPayload {
  hook_event_name?: string;
  session_id?: string;
  tool_name?: string;
  cwd?: string;
}

/** A tool name is code-context's when it's one of our MCP tools - matches the
 * default server and any renamed variant (e.g. code-context-local). */
const isCodeContextTool = (name?: string): boolean => !!name && /^mcp__code[-_]?context/i.test(name);

/** The short tool name inside a code-context MCP tool id:
 * `mcp__code-context__find` -> `find`, `mcp__code-context-dev__sql` -> `sql`.
 * The server segment may carry a suffix, so the split is on the last `__`. */
export function codeContextToolName(name: string): string {
  const at = name.lastIndexOf("__");
  return at >= 0 ? name.slice(at + 2) : name;
}

/** Add one to `counts[key]`, creating the map or the key as needed. */
function bump(counts: Record<string, number> | undefined, key: string): Record<string, number> {
  const out = counts ?? {};
  out[key] = (out[key] ?? 0) + 1;
  return out;
}

const MAX_SESSIONS = 25;

function loadPromptStats(indexDir: string): Record<string, PromptStats> {
  try {
    return JSON.parse(readFileSync(promptStatsPath(indexDir), "utf8")) as Record<string, PromptStats>;
  } catch {
    return {};
  }
}

function savePromptStats(indexDir: string, all: Record<string, PromptStats>): void {
  // Keep the file bounded: newest MAX_SESSIONS sessions by last activity.
  const kept = Object.values(all)
    .sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))
    .slice(0, MAX_SESSIONS);
  const pruned: Record<string, PromptStats> = {};
  for (const s of kept) pruned[s.sessionId] = s;
  try {
    writeFileSync(promptStatsPath(indexDir), JSON.stringify(pruned, null, 2));
  } catch {
    // telemetry is a convenience, never fail the hook
  }
}

/** Fold one Claude Code hook event into the local counters. Best-effort.
 * Every PostToolUse event counts toward the first-tool-per-prompt tally
 * (whatever tools the hook matcher forwards); only code-context's own tools
 * count as invocations. */
export function recordHookEvent(indexDir: string, payload: HookPayload): void {
  const event = payload.hook_event_name ?? "";
  const isCx = event === "PostToolUse" && isCodeContextTool(payload.tool_name);
  const tracked = event === "UserPromptSubmit" || (event === "PostToolUse" && !!payload.tool_name);
  if (!tracked) return;

  const sid = payload.session_id ?? "unknown";
  const now = new Date().toISOString();
  const all = loadPromptStats(indexDir);
  const s: PromptStats =
    all[sid] ?? { sessionId: sid, startedAt: now, lastAt: now, prompts: 0, cxCalls: 0, promptsWithCx: 0, curPromptUsedCx: false };

  if (event === "UserPromptSubmit") {
    s.prompts++;
    s.curPromptUsedCx = false;
    s.curPromptFirstToolSeen = false;
  } else {
    const rawName = payload.tool_name ?? "";
    const label = isCx ? codeContextToolName(rawName) : rawName;
    // The first tool of a prompt is the selection signal; a call that lands
    // before any prompt was seen has no prompt to belong to and is not counted.
    if (!s.curPromptFirstToolSeen && s.prompts > 0) {
      s.firstToolByPrompt = bump(s.firstToolByPrompt, label);
      s.curPromptFirstToolSeen = true;
    }
    if (isCx) {
      s.cxCalls++;
      s.cxCallsByTool = bump(s.cxCallsByTool, label);
      if (!s.curPromptUsedCx && s.prompts > 0) {
        s.promptsWithCx++;
        s.curPromptUsedCx = true;
      }
    }
  }
  s.lastAt = now;
  all[sid] = s;
  savePromptStats(indexDir, all);
}

/** The most recently active session's counters, or null if none recorded. */
export function currentSessionStats(indexDir: string): PromptStats | null {
  const all = Object.values(loadPromptStats(indexDir));
  if (all.length === 0) return null;
  return all.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1))[0];
}
