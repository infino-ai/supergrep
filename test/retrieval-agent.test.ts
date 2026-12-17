// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The ask tool's logic, without an MCP transport: how a sub_agent
// response - the facts, the statement, the coverage - becomes the tool
// result (hits and aggregate rows; never anything a model wrote), the
// no-facts reporting, what runRetrievalAgent sends, and how a cut result is
// completed. No network.

import { describe, expect, it } from "vitest";
import {
  runRetrievalAgent,
  retrievalAgentRunFrom,
  completeTruncated,
  factRowsOf,
  factsFrom,
  COMPLETE_ROWS_CAP,
  FACT_PROJECTION,
  MAX_HITS,
  MAX_ROWS,
  HIT_CONTENT_CHARS,
  REST_CONTENT_CHARS,
  TERMINATE_ANSWERED,
  TERMINATE_ESCALATED,
  type RetrievalAgentResult,
} from "../src/core/retrieval-agent.js";

// --- fixtures: the platform's response shape ---------------------------------------------

/** A chunks-table row as a record, the shape the facts carry. */
const chunkRow = (i: number, content = `fn f${i}() {\n  body\n}`) => ({
  path: `src/f${i}.ts`,
  start_line: 10 * i + 1,
  end_line: 10 * i + 9,
  content,
});

/** The statement the loop validated, and its first rows as the platform
 * returns them: one fact per row, the row a record. */
const STATEMENT = "SELECT path, COUNT(*) AS n FROM token_match('chunks','content','compaction') GROUP BY path ORDER BY n DESC";
const FACTS = [{ table: "chunks", row: { path: "src/f1.ts", n: 7 } }, { table: "chunks", row: { path: "src/f0.ts", n: 2 } }];
const COVERAGE = { rows_total: 2, rows_returned: 2, truncated: false };

/** The loop's billed inference in the fixtures. */
const INFERENCE_TOKENS = 1280;

/** A complete `answered` response, as the platform returns it. */
function answered(overrides: Record<string, unknown> = {}) {
  return {
    facts: FACTS,
    statement: STATEMENT,
    coverage: COVERAGE,
    terminate: "answered",
    turns: 1,
    retries: 0,
    inference_tokens: INFERENCE_TOKENS,
    ...overrides,
  };
}

/** The same response with the loop finding no statement. */
const unanswered = (terminate: string, extra: Record<string, unknown> = {}) =>
  answered({ facts: [], statement: null, coverage: { rows_total: 0, rows_returned: 0, truncated: false }, terminate, ...extra });

/** Facts that name places, with content - what a search-shaped statement returns. */
const PLACE_FACTS = [
  { table: "chunks", row: chunkRow(0) },
  { table: "chunks", row: chunkRow(1) },
];

/** A platform client that records every sub_agent request it is handed. */
const recorder = (response: Record<string, unknown> = answered()) => {
  const sent: Array<Record<string, unknown>> = [];
  return {
    sent,
    subAgent: async (req: unknown) => {
      sent.push(req as Record<string, unknown>);
      return response;
    },
  };
};

// --- retrievalAgentRunFrom ------------------------------------------------------------

describe("retrievalAgentRunFrom", () => {
  it("returns the statement, its coverage, and the facts as aggregate rows - and nothing else", () => {
    const { result } = retrievalAgentRunFrom(answered());
    expect(result).toEqual({
      sql: STATEMENT,
      coverage: { rowsTotal: 2, rowsReturned: 2, truncated: false },
      hits: [],
      rows: [
        { path: "src/f1.ts", n: 7 },
        { path: "src/f0.ts", n: 2 },
      ],
      hitsTotal: 0,
      rowsTotal: 2,
    });
  });

  it("turns facts that name places into hits with their content, numbered by line", () => {
    const { result } = retrievalAgentRunFrom(answered({ facts: PLACE_FACTS, statement: "find('chunks', 'content', 'f0')" }));
    expect(result.sql).toBe("find('chunks', 'content', 'f0')");
    expect(result.hits).toEqual([
      { cite: "src/f0.ts:1-9", path: "src/f0.ts", startLine: 1, endLine: 9, content: "1: fn f0() {\n2:   body\n3: }" },
      { cite: "src/f1.ts:11-19", path: "src/f1.ts", startLine: 11, endLine: 19, content: "11: fn f1() {\n12:   body\n13: }" },
    ]);
    // The citation is the first thing on a hit, so it is the first thing read.
    expect(Object.keys(result.hits[0])[0]).toBe("cite");
    expect(result.rows).toEqual([]);
    expect(result.hitsTotal).toBe(2);
  });

  it("keeps the billed inference beside the result, not in it, and drops every other response field", () => {
    const { result, spend } = retrievalAgentRunFrom(
      answered({
        answer: "a written answer",
        timing: { model_ms: 1, retrieval_ms: 2 },
        transcript: [{ role: "system", content: "the whole system prompt" }],
        chain: ["x"],
      }),
    );
    expect(spend).toEqual({ inferenceTokens: INFERENCE_TOKENS });
    const asRecord = result as RetrievalAgentResult & Record<string, unknown>;
    for (const dropped of ["facts", "statement", "inference_tokens", "terminate", "transcript", "retries", "turns", "answer", "timing", "chain", "question"]) {
      expect(asRecord[dropped], dropped).toBeUndefined();
    }
    expect(JSON.stringify(result)).not.toContain("the whole system prompt");
    expect(JSON.stringify(result)).not.toContain("a written answer");
  });

  it("reads the billed count as inference_tokens, and as model_tokens from a platform that predates the name", () => {
    const { inference_tokens: _current, ...older } = answered();
    expect(retrievalAgentRunFrom({ ...older, model_tokens: 900 }).spend).toEqual({ inferenceTokens: 900 });
    expect(retrievalAgentRunFrom({ ...older, inference_tokens: 900, model_tokens: 1 }).spend).toEqual({ inferenceTokens: 900 });
    expect(retrievalAgentRunFrom(older).spend).toEqual({ inferenceTokens: 0 });
  });

  it("reports the platform's coverage when the statement's result was cut", () => {
    const { result } = retrievalAgentRunFrom(answered({ coverage: { rows_total: 100, rows_returned: 10, truncated: true } }));
    expect(result.coverage).toEqual({ rowsTotal: 100, rowsReturned: 10, truncated: true });
  });

  it("marks the coverage ranked when the platform says what ranked the facts, and only then, without naming the ranker", () => {
    const ranked = retrievalAgentRunFrom(answered({ coverage: { ...COVERAGE, ranker: "some-ranker" } })).result;
    expect(ranked.coverage).toEqual({ rowsTotal: 2, rowsReturned: 2, truncated: false, ranked: true });
    expect(retrievalAgentRunFrom(answered()).result.coverage).toEqual({ rowsTotal: 2, rowsReturned: 2, truncated: false });
    expect(JSON.stringify(ranked)).not.toContain("some-ranker");
  });

  it("drops anything else the coverage carries", () => {
    const { result } = retrievalAgentRunFrom(answered({ coverage: { ...COVERAGE, answer: { model: "m", ms: 1 } } }));
    expect(result.coverage).toEqual({ rowsTotal: 2, rowsReturned: 2, truncated: false });
  });

  it("is ok (not an error) with no facts and the model's own account when the loop escalated", () => {
    const { result } = retrievalAgentRunFrom(
      unanswered(TERMINATE_ESCALATED, { error: "the table has no column naming a WAL; the question may be about another repository" }),
    );
    expect(result.sql).toBeUndefined();
    expect(result.hits).toEqual([]);
    expect(result.rows).toEqual([]);
    expect(result.error).toBe(
      "the retrieval agent found no query that answers this: the table has no column naming a WAL; the question may be about another repository - ask again more narrowly, or use find or search",
    );
  });

  it("names the turn and wall caps, and carries the endpoint's words on an error termination", () => {
    expect(retrievalAgentRunFrom(unanswered("turn_cap")).result.error).toMatch(/ran out of turns without an answer/);
    expect(retrievalAgentRunFrom(unanswered("wall_cap")).result.error).toMatch(/ran out of time without an answer/);
    const failed = retrievalAgentRunFrom(unanswered("error", { error: "401 from the model host" })).result;
    expect(failed.error).toBe("the retrieval agent's model endpoint failed: 401 from the model host - ask again more narrowly, or use find or search");
  });

  it("describes an unknown terminate value verbatim", () => {
    expect(retrievalAgentRunFrom(unanswered("budget_exceeded")).result.error).toMatch(/"budget_exceeded"/);
  });

  it("carries the platform's reason as `unaudited` when the audit could not run, and nothing when it ran", () => {
    expect(retrievalAgentRunFrom(answered({ unaudited: "the audit provider refused the call" })).result.unaudited).toBe(
      "the audit provider refused the call",
    );
    expect(retrievalAgentRunFrom(answered({ unaudited: true })).result.unaudited).toBe("the platform did not say why");
    for (const ran of [undefined, false, ""]) {
      expect(retrievalAgentRunFrom(answered({ unaudited: ran })).result).not.toHaveProperty("unaudited");
    }
  });

  it("throws on a body that is not an agent response", () => {
    expect(() => retrievalAgentRunFrom({ rows: [] })).toThrow(/not an agent result/);
    expect(() => retrievalAgentRunFrom(null)).toThrow(/not an agent result/);
    expect(() => retrievalAgentRunFrom("plain text")).toThrow(/not an agent result/);
  });

  it("bills 0 for a missing or malformed count instead of NaN", () => {
    expect(retrievalAgentRunFrom(answered({ inference_tokens: Number.NaN })).spend.inferenceTokens).toBe(0);
    expect(retrievalAgentRunFrom(answered({ inference_tokens: "3" })).spend.inferenceTokens).toBe(0);
  });

  it("uses the terminate constants the platform serializes", () => {
    expect(TERMINATE_ANSWERED).toBe("answered");
    expect(TERMINATE_ESCALATED).toBe("escalated");
  });
});

// --- factRowsOf --------------------------------------------------------------------------------

describe("factRowsOf", () => {
  it("reads each fact's row and skips entries of another shape", () => {
    expect(factRowsOf(answered())).toEqual([
      { path: "src/f1.ts", n: 7 },
      { path: "src/f0.ts", n: 2 },
    ]);
    expect(factRowsOf({ facts: [{ row: { a: 1 } }, { row: [1, 2] }, "garbage", null, { table: "t" }] })).toEqual([{ a: 1 }]);
    expect(factRowsOf({ facts: null })).toEqual([]);
    expect(factRowsOf(null)).toEqual([]);
  });
});

// --- factsFrom --------------------------------------------------------------------------------

describe("factsFrom", () => {
  it("makes one hit per row carrying path, start_line and end_line, with the whole content and the descriptors", () => {
    const { hits } = factsFrom([{ ...chunkRow(4, "first line\nsecond line"), symbol: "f4", lang: "ts" }]);
    expect(hits).toEqual([
      { cite: "src/f4.ts:41-49", path: "src/f4.ts", startLine: 41, endLine: 49, content: "41: first line\n42: second line", symbol: "f4", lang: "ts" },
    ]);
  });

  it("cuts a hit's content at HIT_CONTENT_CHARS, the same cap a search hit has, before numbering it", () => {
    const { hits } = factsFrom([chunkRow(0, "x".repeat(HIT_CONTENT_CHARS * 2))]);
    expect(HIT_CONTENT_CHARS).toBe(4000);
    const code = hits[0].content
      .split("\n")
      .map((line) => line.replace(/^\d+: /, ""))
      .join("\n");
    expect(code).toHaveLength(HIT_CONTENT_CHARS);
  });

  it("gives empty content to a row with only the place columns - the citation is the fact", () => {
    const { hits } = factsFrom([{ path: "a.ts", start_line: 1, end_line: 2 }]);
    expect(hits).toEqual([{ cite: "a.ts:1-2", path: "a.ts", startLine: 1, endLine: 2, content: "" }]);
  });

  it("makes a find fact's matched line the hit's content, numbered where it sits in the file", () => {
    const { hits } = factsFrom([
      { path: "src/a.rs", start_line: 40, end_line: 60, symbol: "wide", file_line: 47, line_index: 7, line: "    narrow();" },
      { path: "src/b.rs", start_line: 1, end_line: 3, line: "fn narrow() {}" },
    ]);
    expect(hits).toEqual([
      { cite: "src/a.rs:40-60", path: "src/a.rs", startLine: 40, endLine: 60, content: "47:     narrow();", symbol: "wide" },
      { cite: "src/b.rs:1-3", path: "src/b.rs", startLine: 1, endLine: 3, content: "1: fn narrow() {}" },
    ]);
  });

  it("keeps rows that name no place as aggregate rows, scalar cells only", () => {
    const facts = factsFrom([
      { path: "src/a.rs", n: 3, embedding: [0.1, 0.2], meta: { k: 1 } },
      { path: "src/b.rs", start_line: "7", end_line: 9 },
      { "COUNT(*)": 5527 },
    ]);
    expect(facts.hits).toEqual([]);
    expect(facts.rows).toEqual([{ path: "src/a.rs", n: 3 }, { path: "src/b.rs", start_line: "7", end_line: 9 }, { "COUNT(*)": 5527 }]);
    expect(facts.rowsTotal).toBe(3);
  });

  it("ignores rows with nothing scalar", () => {
    const facts = factsFrom([{ embedding: [1, 2] }, null, "garbage", { _id: "12", text: "fn merge()", score: 1.5 }]);
    expect(facts.hits).toEqual([]);
    expect(facts.rows).toEqual([{ _id: "12", text: "fn merge()", score: 1.5 }]);
  });

  it("dedupes hits by path and start_line, keeping the first appearance", () => {
    const facts = factsFrom([chunkRow(1, "first"), chunkRow(2), chunkRow(1, "second"), { ...chunkRow(1), start_line: 99, content: "another chunk of f1" }]);
    expect(facts.hits.map((h) => `${h.path}:${h.startLine} ${h.content}`)).toEqual([
      "src/f1.ts:11 11: first",
      "src/f2.ts:21 21: fn f2() {\n22:   body\n23: }",
      "src/f1.ts:99 99: another chunk of f1",
    ]);
    expect(facts.hitsTotal).toBe(3);
  });

  it("dedupes identical aggregate rows", () => {
    const facts = factsFrom([{ path: "a", n: 1 }, { path: "a", n: 1 }, { path: "a", n: 2 }]);
    expect(facts.rows).toEqual([{ path: "a", n: 1 }, { path: "a", n: 2 }]);
    expect(facts.rowsTotal).toBe(2);
  });

  it("caps hits at MAX_HITS and rows at MAX_ROWS while counting everything seen", () => {
    const manyHits = Array.from({ length: MAX_HITS + 5 }, (_, i) => chunkRow(i));
    const manyRows = Array.from({ length: MAX_ROWS + 3 }, (_, i) => ({ path: `p${i}`, n: i }));
    const facts = factsFrom([...manyHits, ...manyRows]);
    expect(MAX_HITS).toBe(10); // search's default k
    expect(MAX_ROWS).toBe(50);
    expect(facts.hits).toHaveLength(MAX_HITS);
    expect(facts.hitsTotal).toBe(MAX_HITS + 5);
    expect(facts.rows).toHaveLength(MAX_ROWS);
    expect(facts.rowsTotal).toBe(MAX_ROWS + 3);
  });
});

// --- runRetrievalAgent ----------------------------------------------------------------------

describe("runRetrievalAgent", () => {
  it("asks sub_agent for MAX_HITS facts carrying the placing columns, with the budget, and returns them", async () => {
    const hosted = recorder();
    const { result, spend } = await runRetrievalAgent(hosted, { question: "which files?" }, { maxTurns: 4, maxWallSecs: 90 });
    expect(hosted.sent).toEqual([{ question: "which files?", k: MAX_HITS, projection: [...FACT_PROJECTION], max_turns: 4, max_wall_secs: 90 }]);
    expect(FACT_PROJECTION).toEqual(["path", "start_line", "end_line", "symbol"]);
    expect(result.sql).toBe(STATEMENT);
    expect(spend).toEqual({ inferenceTokens: INFERENCE_TOKENS });
  });

  it("asks for the budget's k when one is given and keeps that many hits", async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ table: "chunks", row: chunkRow(i) }));
    const hosted = recorder(answered({ facts: many, statement: "SELECT ...", coverage: { rows_total: 30, rows_returned: 30, truncated: false } }));
    const { result } = await runRetrievalAgent(hosted, { question: "q" }, { maxWallSecs: 90, k: 25 });
    expect(hosted.sent[0].k).toBe(25);
    expect(result.hits).toHaveLength(25);
    expect(result.hitsTotal).toBe(30);
  });

  it("sends no max_turns when the budget leaves it to the platform", async () => {
    const hosted = recorder();
    await runRetrievalAgent(hosted, { question: "q" }, { maxWallSecs: 90 });
    expect(hosted.sent[0]).not.toHaveProperty("max_turns");
  });

  it("names the table the question is about as the platform's `table` field, and sends none when the request names none", async () => {
    const hosted = recorder();
    await runRetrievalAgent(hosted, { question: "q", table: "chunks_opensearch" }, { maxWallSecs: 90 });
    await runRetrievalAgent(hosted, { question: "q" }, { maxWallSecs: 90 });
    expect(hosted.sent[0]).toMatchObject({ table: "chunks_opensearch" });
    expect(hosted.sent[1]).not.toHaveProperty("table");
  });

  it("propagates the client's error for a terminal platform failure", async () => {
    const hosted = {
      subAgent: async () => {
        throw new Error("sub_agent: server returned 501: the sub-agent is not configured on this deployment");
      },
    };
    await expect(runRetrievalAgent(hosted, { question: "q" }, { maxWallSecs: 120 })).rejects.toThrow(/501/);
  });
});

// --- `under`: one question, one subtree -------------------------------------------------------

describe("a question scoped to a subtree", () => {
  /** The scope as the loop is told it. The sub_agent request has no path
   * field, so this sentence IS the scope - an instruction the loop is asked to
   * hold to, never a filter the platform applies. */
  const SCOPE =
    "Scope: answer only from files whose repo-relative path starts with `src/superfile` - ignore everything outside that prefix.";

  it("travels to the platform as the request's context, and changes nothing else in it", async () => {
    const hosted = recorder();
    await runRetrievalAgent(hosted, { question: "how are superfiles built?", under: "src/superfile" }, { maxWallSecs: 90 });
    expect(hosted.sent).toEqual([
      { question: "how are superfiles built?", context: SCOPE, k: MAX_HITS, projection: [...FACT_PROJECTION], max_wall_secs: 90 },
    ]);
  });

  it("sends no context at all when the call names no scope", async () => {
    const hosted = recorder();
    const { result } = await runRetrievalAgent(hosted, { question: "q" }, { maxWallSecs: 90 });
    expect(hosted.sent[0]).not.toHaveProperty("context");
    expect(result).not.toHaveProperty("under");
  });

  it("echoes the scope on the result and filters nothing: the facts are whatever the platform returned", async () => {
    const { result } = await runRetrievalAgent(recorder(), { question: "q", under: "src/superfile" }, { maxWallSecs: 90 });
    expect(result.under).toBe("src/superfile");
    expect(result.rows).toEqual([
      { path: "src/f1.ts", n: 7 },
      { path: "src/f0.ts", n: 2 },
    ]);
  });

  it("reads a prefix the way find reads its own: a trailing slash is the same scope", async () => {
    const hosted = recorder();
    const { result } = await runRetrievalAgent(hosted, { question: "q", under: "src/superfile/" }, { maxWallSecs: 90 });
    expect(hosted.sent[0]).toMatchObject({ context: SCOPE });
    expect(result.under).toBe("src/superfile");
  });

  it("passes a prefix find would take verbatim, since find validates none", async () => {
    const hosted = recorder();
    const { result } = await runRetrievalAgent(hosted, { question: "q", under: "/abs/../x" }, { maxWallSecs: 90 });
    expect(hosted.sent[0]).toMatchObject({ context: expect.stringContaining("`/abs/../x`") });
    expect(result.under).toBe("/abs/../x");
  });

  it("scopes nothing when the prefix names no subtree, rather than sending an empty constraint", async () => {
    for (const nothing of ["", "/", "///"]) {
      const hosted = recorder();
      const { result } = await runRetrievalAgent(hosted, { question: "q", under: nothing }, { maxWallSecs: 90 });
      expect(hosted.sent[0]).not.toHaveProperty("context");
      expect(result).not.toHaveProperty("under");
    }
  });
});

// --- completeTruncated ------------------------------------------------------------------------
// The platform returns the first k of a statement's rows; a result written
// from a sample is not an answer, so a few more rows are read and many more
// are handed over as the statement.

describe("completeTruncated", () => {
  /** A statement read that answers `rows` and records what it was asked. */
  const reader = (rows: Record<string, unknown>[] | Error) => {
    const asked: string[] = [];
    const read = async (sql: string) => {
      asked.push(sql);
      if (rows instanceof Error) throw rows;
      return rows;
    };
    return { asked, read };
  };
  const CUT_STATEMENT = "SELECT path, start_line, end_line, content FROM bm25_search('chunks','content','slow', 1000)";
  /** A result of the first `k` of `total` rows, as the platform returns it. */
  const cutResult = (k: number, total: number, statement = CUT_STATEMENT): RetrievalAgentResult =>
    retrievalAgentRunFrom(
      answered({
        facts: Array.from({ length: k }, (_, i) => ({ table: "chunks", row: chunkRow(i) })),
        statement,
        coverage: { rows_total: total, rows_returned: k, truncated: true },
      }),
      k,
    ).result;

  it("caps a completed result small enough for several asks in one reply", () => {
    expect(COMPLETE_ROWS_CAP).toBe(50);
    expect(REST_CONTENT_CHARS).toBe(200);
  });

  it("runs the statement again and appends the rows the platform cut, the platform's first k in front", async () => {
    const all = Array.from({ length: 27 }, (_, i) => chunkRow(26 - i, `fn f${26 - i}() {\n  ${"x".repeat(600)}\n}`));
    const { asked, read } = reader(all);
    const result = await completeTruncated(read, cutResult(10, 27));
    expect(asked).toEqual([CUT_STATEMENT]);
    expect(result.hits).toHaveLength(27);
    // The platform's ranked ten stay first and whole; the rest follow in the
    // statement's order, their content cut short.
    expect(result.hits.slice(0, 10).map((h) => h.path)).toEqual(Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`));
    expect(result.hits[10].path).toBe("src/f26.ts");
    expect(result.hits[10].content.length).toBeLessThanOrEqual(REST_CONTENT_CHARS);
    expect(result.hitsTotal).toBe(27);
    expect(result.coverage).toMatchObject({ rowsTotal: 27, rowsReturned: 27, truncated: false });
    expect(result.completed).toContain("the platform returned the first 10 of 27 rows");
    expect(result).not.toHaveProperty("more");
  });

  it("leaves a result that was not cut, or has no statement, as it is and reads nothing", async () => {
    const { asked, read } = reader([]);
    const whole = retrievalAgentRunFrom(answered()).result;
    expect(await completeTruncated(read, whole)).toBe(whole);
    const cut = { ...cutResult(10, 27), sql: undefined };
    expect(await completeTruncated(read, cut)).toBe(cut);
    expect(asked).toEqual([]);
  });

  it("reads the rest when the statement matched exactly COMPLETE_ROWS_CAP rows", async () => {
    const all = Array.from({ length: COMPLETE_ROWS_CAP }, (_, i) => chunkRow(i));
    const { asked, read } = reader(all);
    const result = await completeTruncated(read, cutResult(10, COMPLETE_ROWS_CAP));
    expect(asked).toEqual([CUT_STATEMENT]);
    expect(result.hits).toHaveLength(COMPLETE_ROWS_CAP);
    expect(result.hits[10].path).toBe("src/f10.ts");
    expect(result.hits[10].content.length).toBeLessThanOrEqual(REST_CONTENT_CHARS);
    expect(result.coverage).toMatchObject({ rowsTotal: COMPLETE_ROWS_CAP, rowsReturned: COMPLETE_ROWS_CAP, truncated: false });
    expect(result.completed).toContain(`the platform returned the first 10 of ${COMPLETE_ROWS_CAP} rows`);
    expect(result).not.toHaveProperty("more");
  });

  it("hands over the statement instead, reading nothing, when the rows are more than a result is completed to", async () => {
    const { asked, read } = reader([]);
    const result = await completeTruncated(read, cutResult(10, COMPLETE_ROWS_CAP + 1));
    expect(asked).toEqual([]);
    expect(result.hits).toHaveLength(10);
    expect(result.coverage?.truncated).toBe(true);
    expect(result.more).toContain(`${COMPLETE_ROWS_CAP + 1} rows matched and 10 are here`);
    expect(result.more).toContain(CUT_STATEMENT);
    expect(result).not.toHaveProperty("completed");
  });

  it("reads nothing for the loop's own find, and says to narrow the ask or run find instead", async () => {
    const { asked, read } = reader([]);
    const statement = "find('chunks', 'content', 'slow')";
    const result = await completeTruncated(read, cutResult(10, 27, statement));
    expect(asked).toEqual([]);
    expect(result.coverage?.truncated).toBe(true);
    expect(result.more).toContain("not SQL");
    expect(result.more).toContain(statement);
  });

  it("keeps the first k and says why when the second run fails", async () => {
    const { read } = reader(new Error("the worker is restarting"));
    const result = await completeTruncated(read, cutResult(10, 27));
    expect(result.hits).toHaveLength(10);
    expect(result.coverage?.truncated).toBe(true);
    expect(result.more).toContain("reading the rest failed: the worker is restarting");
  });

  it("completes aggregate rows the same way, keyed by the whole row", async () => {
    const first = { path: "src/a.ts", n: 9 };
    const { read } = reader([first, { path: "src/b.ts", n: 4 }, { path: "src/c.ts", n: 1 }]);
    const { result: cut } = retrievalAgentRunFrom(
      answered({ facts: [{ table: "chunks", row: first }], coverage: { rows_total: 3, rows_returned: 1, truncated: true } }),
    );
    const result = await completeTruncated(read, cut);
    expect(result.rows.map((r) => r.path)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(result.coverage).toMatchObject({ rowsReturned: 3, truncated: false });
  });
});
