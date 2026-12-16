// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The chunks table under CX_REMOTE_SEARCH, end to end through the MCP server
// on an in-memory transport against a scripted platform: the path the live
// demo runs. The default table is never probed for its shape - it is the
// table this client builds, so its mode is chunks without asking - and
// startup lists the database's tables once and reads the one card the sql
// description folds in, with no cold-start retries, so the MCP handshake is never held behind a platform
// that is cold or answering 503 at spawn (the third server below). After
// that find and plain sql are local tools that make NO platform request -
// not before their answer, not for it - while search reads the hosted index
// through the readiness memo by hybrid_search with the chunks table's own
// columns, and a sql statement that embeds a query goes to query_sql with
// its placeholder folded into the platform's own, its rows numbered as the
// local path numbers chunks - switch or no switch (the fourth server). Since
// 2026-09-12 - before that such a statement ran on the local index, which on
// a corpus whose local index was built keyword-only failed every
// hybrid_search the model wrote (OpenSearch, the side-by-side demo). The
// tool text is the chunks text. Auto-index is off here so a local door with
// no index answers "no index yet" rather than building one against the
// scripted platform; the point is where each door goes, not what it finds.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NO_GRAPH, call, scriptPlatform, start, stop, type Started } from "./mcp-harness.js";

// The environment the server reads at module load (TABLE is a constant of
// config.ts) and at startup, set before either module is imported - which is
// why every import of the client's own code below is dynamic.
delete process.env.CX_TABLE; // the default: the chunks table this client builds
process.env.CX_REMOTE_SEARCH = "1";
process.env.CX_NO_EMBED = "1";
process.env.CX_AUTO_INDEX = "0";
delete process.env.CX_NO_RECEIPT;
delete process.env.CX_INDEX_DIR;

const { SQL_DESCRIPTION, FIND_BY_BARE_NAME, PREFER_SEVERAL_ASKS, indexFirst, findHint, isLogIndex, logIndexInstructions } = await import("../src/mcp/server.js");
const { readUsage } = await import("../src/core/usage.js");
const { API_KEY_ENV, MANIFEST_NAME, TABLE, DEFAULT_TABLE, configureHosted, hostedSettingsFromFlags } = await import("../src/core/config.js");

/** One chunk as the hosted search returns it. */
const CHUNK = { path: "src/a.ts", start_line: 1, end_line: 3, lang: "ts", symbol: "f", content: "fn f() {\n  body\n}", score: 0.5 };

/** The platform's own placeholder form, which `sql` folds a `{{q}}` and its
 * embed text into: the platform embeds the text with the table's model. */
const HOSTED_PLACEHOLDER = '{{q:"body"}}';

/** The longest a startup may take before it has plainly waited on the
 * platform: under the client's shortest retry wait (five seconds, when the
 * platform sends no Retry-After) and far under its cold-start budget (two
 * minutes), so a startup that took even one retry could not finish in it. */
const STARTUP_MS_MAX = 4_000;

/** The read tokens the platform meters on an ask's response, in its header. */
const ASK_READ_TOKENS = "2.500";

/** The platform up, the chunks table there, no card computed for it yet, and
 * the hosted search and sql answering. No `schema` route: the default table
 * is not probed, and a probe would be the one unscripted request. The sql
 * route answers a ranking statement with a chunk (start_line beside content,
 * which the chunks path numbers) and anything else with a count. */
const up = () =>
  scriptPlatform({
    list_tables: () => [200, [TABLE]],
    table_card: () => [404, { error: `no lean card for table ${TABLE}` }],
    hybrid_search: () => [200, [CHUNK]],
    query_sql: (body) => (String(body?.query).includes("hybrid_search") ? [200, [{ ...CHUNK }]] : [200, [{ n: 7 }]]),
    validate: () => [200, { valid: true, check: "unchecked" }],
    graph_expand: () => NO_GRAPH,
    // ask: the platform's retrieval loop, answering with the chunk as its one fact.
    sub_agent: () => [
      200,
      {
        facts: [{ table: TABLE, row: { path: CHUNK.path, start_line: CHUNK.start_line, end_line: CHUNK.end_line, content: CHUNK.content } }],
        statement: "SELECT path, start_line, end_line, content FROM chunks WHERE symbol = 'f'",
        coverage: { rows_total: 1, rows_returned: 1, truncated: false },
        terminate: "answered",
        turns: 1,
        retries: 0,
        inference_tokens: 100,
      },
      ASK_READ_TOKENS,
    ],
  });

/** The platform cold, or its worker dying, at the moment the server spawns:
 * every route answers 503 with no Retry-After - the answer the client would
 * otherwise retry for its whole cold-start budget. */
const cold = () => {
  const starting = (): [number, unknown] => [503, { error: "the database is starting" }];
  return scriptPlatform({ list_tables: starting, schema: starting, table_card: starting, hybrid_search: starting });
};

/** The chunks tool text, word for word: what every server here registers. */
async function expectChunksText(s: Started): Promise<void> {
  const { tools } = await s.client.listTools();
  const byName = new Map(tools.map((t) => [t.name, t.description ?? ""]));
  expect(byName.get("sql")?.startsWith(SQL_DESCRIPTION)).toBe(true);
  expect(byName.get("sql")).toContain("'validation'");
  expect(byName.get("search")).toContain("Ranked code search fusing exact keyword matching with semantic similarity");
  expect(byName.get("find")).toContain("like grep -n");
  // A definition is found by its bare name with defines, never by a composed
  // signature (three such finds returned nothing on 2026-09-20 and the model
  // fell back to a regex grep).
  expect(byName.get("find")).toContain(FIND_BY_BARE_NAME);
  // The files the index named, read from it several at once - registered
  // on a chunks table, where paths are files.
  expect(byName.get("read")).toContain("several files in one call");
  // ask: the platform's retrieval loop, several at once; no answer tool.
  expect(byName.get("ask")).toContain(PREFER_SEVERAL_ASKS);
  // A harness may serialize calls to one MCP server, so the text promises no
  // parallel execution.
  expect(byName.get("ask")).not.toContain("they run at the same time");
  expect(byName.get("ask")).not.toContain("all issued together");
  expect(byName.has("answer")).toBe(false);
  // No explore: the tool that had the platform write the answer is gone (see
  // the note on `retrieve` in src/mcp/server.ts), and a line in the
  // instructions for a tool that is not there costs the caller a turn.
  expect(byName.has("explore")).toBe(false);
  // The files the index named, read from it several at a time, and routed to
  // from the instructions once the others have named them.
  expect(byName.get("read")).toContain("several files in one call, from the index");
  const instructions = s.client.getInstructions() ?? "";
  expect(instructions).toContain("- read - the numbered lines of the files the index named, several paths in one call");
  expect(instructions).toContain("Read the files the index named with read, every path in one call");
  expect(instructions).toContain("code-context is a local index of this repository");
  expect(instructions).not.toContain("- explore -");
  expect(instructions).toContain("- ask -");
  expect(instructions).not.toContain("- answer -");
  expect(instructions).toContain("- search - how does X work, where is Y handled, code by meaning.");
  expectSharedSentences(instructions);
  // The index ranks ahead of the model's own file tools, and the sentence
  // names the tools this server registers.
  expect(instructions).toContain(indexFirst());
  expect(instructions).toContain("find, search and sql cover every file in one call");
  expectListedNames(instructions);
}

/** The two sentences the hosted loop's answer writer is told, word for word,
 * in whatever instructions a model reads: what a citation is, and what a sweep
 * is. Pinned as text so a rewording here is a decision, not a drift. */
function expectSharedSentences(instructions: string): void {
  expect(instructions).toContain(
    "Cite the places your tool results gave you exactly as they gave them - the path and line numbers copied, never recalled or adjusted.",
  );
  expect(instructions).toContain(
    "Be efficient: prefer few, well-chosen tool calls, and hand a sweep across many files to a tool built for it rather than searching by hand.",
  );
}

/** The last line of the instructions the server sends: the tools' names as
 * the client lists them. A model that copied the bare "sql" from these
 * instructions was refused by Claude Code ("No such tool available: sql")
 * and spent the turn (the demo, 2026-10-03). Checked on what the server
 * sends, not on a variant's text alone, since the server adds the line. */
function expectListedNames(instructions: string): void {
  expect(
    instructions
      .trimEnd()
      .endsWith(
        "Call each tool by the name your client lists for it - in Claude Code that is mcp__code-context__search, mcp__code-context__sql, mcp__code-context__find and so on - never by the bare name written here, which the client refuses as no such tool.",
      ),
  ).toBe(true);
}

describe("an index of logs is told apart and gets its instructions in log words", () => {
  it("is a log index when more of its chunks are log windows than anything else", () => {
    expect(isLogIndex({ languages: { log: 4903 }, chunks: 4903 })).toBe(true);
    expect(isLogIndex({ languages: { log: 3000, other: 200 }, chunks: 3200 })).toBe(true);
    expect(isLogIndex({ languages: { ts: 5000, log: 12 }, chunks: 5012 })).toBe(false);
    expect(isLogIndex({ languages: { rs: 5539 }, chunks: 5539 })).toBe(false);
    expect(isLogIndex(undefined)).toBe(false);
  });

  it("names the logs, puts find and sql first, and says not to grep the files", () => {
    const text = logIndexInstructions(35, 4903);
    expect(text).toContain("an index of the 35 log files in this directory");
    expect(text).toContain("4903 windows");
    expect(text).not.toContain("repository");
    expect(text).toContain("- find - every line in every log containing an exact string");
    expect(text).toContain("- sql - counts and rankings across the logs");
    expect(text).not.toContain("- ask -");
    expect(text).not.toContain("use ask");
    expect(text).toContain("Start with find or sql");
    expect(text).toContain("Do not open, read or grep the log files with Bash, Grep or Read");
    // The looking around is named as not needed, the lines are sql's too,
    // and a cut find is a flood to narrow, never a file for the shell.
    expect(text).toContain("Begin with these tools, not with ls or a look at the directory");
    expect(text).toContain("what fills a log, how often a pattern occurs, the kinds of error");
    expect(text).toContain("A find that lists places without their text is a flood: every place is listed");
    expect(text).not.toContain("Read a file only");
    expectSharedSentences(text);
  });
});

describe("the hint on an empty find", () => {
  it("names the bare name with defines when a signature or phrase found nothing", () => {
    const hint = findHint("private void refresh(String source, SearcherScope scope, boolean block)", 0, false);
    expect(hint).toContain("No line holds this exact text.");
    expect(hint).toContain('query "refresh(", defines: true');
    expect(hint).toContain("use search");
    // A phrase with no call in it still points at defines and search.
    expect(findHint("Refresh the engine's searcher", 0, false)).toContain("find the bare name with defines");
  });
  it("doubts the name itself when defines found nothing for a bare identifier", () => {
    expect(findHint("maybeRefresh", 0, true)).toContain('Nothing declares "maybeRefresh"');
  });
  it("names every following page's skip, to be asked for in one reply, when a find could not carry every match", () => {
    const hint = findHint("unsafe {", 136, false, 40, 136, true, [40, 81, 118]);
    expect(hint).toContain("carried 40 of the 136 matching lines with their blocks");
    expect(hint).toContain("skip set to each of 40, 81, 118 - all of them in the same reply");
    expect(hint).not.toContain("under");
    const lines = findHint("unsafe {", 136, false, 40, 136, false, [40]);
    expect(lines).toContain("with their text");
    expect(findHint("unsafe {", 900, false, 40, 900, true, Array.from({ length: 16 }, (_, i) => 40 * (i + 1)))).toContain(
      "The last of them names where the next pages start.",
    );
    // A line-mode flood keeps its own wording.
    expect(findHint("unsafe {", 136, false, 40, 136)).toContain("40 of 136 lines carry their text");
  });
  it("says nothing on the last page, whose matches are all carried though the total counts earlier pages", () => {
    // The last page of a 136-match find: matches 121-136 with their blocks,
    // no pages after it. Taken as a flood, it would say the rest are listed
    // after them and send the caller back to find again with skip.
    expect(findHint("unsafe {", 136, false, 16, 16, true, undefined, 120)).toBeNull();
    expect(findHint("unsafe {", 136, false, 16, 16, false, [], 120)).toBeNull();
    // A page from skip that still could not carry its rest keeps the flood
    // hint, counted from its own start.
    expect(findHint("unsafe {", 136, false, 6, 16, false, undefined, 120)).toContain("6 of 136 lines carry their text");
    // Without skip, the same counts are a flood, as before.
    expect(findHint("unsafe {", 136, false, 16, 16, true)).toContain("16 of 136 matching lines came with their block");
  });
  it("says nothing when a bare identifier is simply absent, or when anything matched", () => {
    expect(findHint("refresh(", 0, false)).toBeNull();
    expect(findHint("private void refresh(String source)", 3, false)).toBeNull();
    expect(findHint("maybeRefresh", 2, true)).toBeNull();
  });
});

/** No write reached the platform and no local index was built. */
function expectNothingBuilt(s: Started): void {
  const ops = s.sent.map((x) => x.op);
  for (const forbidden of ["drop_table", "create_table", "append", "delete", "update"]) {
    expect(ops, `the server sent ${forbidden}`).not.toContain(forbidden);
  }
  expect(existsSync(join(s.root, ".infino", MANIFEST_NAME))).toBe(false);
}

beforeAll(() => {
  configureHosted(hostedSettingsFromFlags({ db: "http://127.0.0.1:9/testdb" }, { [API_KEY_ENV]: "inf_test_key_do_not_log" }));
});

afterAll(() => {
  configureHosted(null);
});

describe("the chunks table with the platform up", () => {
  let s: Started;
  beforeAll(async () => {
    s = await start(up(), "cx-chunks-");
  });
  afterAll(async () => {
    await stop(s);
  });

  it("listed the database's tables once and read the one card at startup, and nothing else: the default table is not probed for its shape", () => {
    expect(TABLE).toBe(DEFAULT_TABLE);
    // The database's tables, once - the platform lists no other here - then
    // the enriched card (the default tier) and, since the platform has none,
    // the lean one it falls back to - one card, two asks.
    expect(s.startup).toEqual(["list_tables", "table_card", "table_card"]);
    expect(s.sent.filter((x) => x.op === "table_card").slice(0, 2).map((x) => x.body?.tier)).toEqual(["enriched", "lean"]);
  });

  it("registered the chunks tool text, word for word", async () => {
    await expectChunksText(s);
  });

  it("find answers from the local side with no platform request at all", async () => {
    const { ok, value, ops } = await call(s, "find", { query: "body" });
    expect(ok).toBe(false);
    expect(value).toMatch(/^no index for .* yet - run `cx index`/);
    expect(ops).toEqual([]);
  });

  it("sql runs on the platform: a statement that embeds goes out with its placeholder folded into the platform's own, and its chunk rows come back numbered", async () => {
    const statement = `SELECT path, start_line, content FROM hybrid_search('${TABLE}','content','body','embedding', {{q}}, 30)`;
    const { ok, value, ops } = await call(s, "sql", { query: statement, embed: { q: "body" }, question: "where is body?" });
    expect(ok, String(value)).toBe(true);
    // The readiness memo, the statement - its verdict and its rerank asked
    // for on it, answered in the same call - and the graph's expansion (this
    // session's first retrieval: the deployment builds no graph, so no later
    // one asks), and no local index: there is none here, and the call did
    // not need one.
    expect(ops).toEqual(["list_tables", "query_sql", "graph_expand"]);
    // The statement runs as written, its placeholder folded into the platform's.
    const sent = s.sent.find((x) => x.op === "query_sql")?.body;
    expect(sent?.query).toBe(statement.replace("{{q}}", HOSTED_PLACEHOLDER));
    expect(sent?.validate).toMatchObject({ table_name: TABLE, field_name: "content", question: "where is body?" });
    expect(sent?.rerank).toEqual({ question: "where is body?" });
    const result = value as { rows: Array<Record<string, unknown>>; index: string; validation?: Record<string, unknown>; usage?: string };
    expect(result.index).toBe("platform");
    expect(result.rows[0]).toMatchObject({ path: "src/a.ts", start_line: 1 });
    expect(result.rows[0].content).toBe("1: fn f() {\n2:   body\n3: }");
    expect(result.validation).toEqual({ valid: true, check: "unchecked" });
    expect(result.usage).toMatch(/1 row/);
  });

  it("sql runs a plain statement locally, switch or no switch: only what embeds leaves the machine", async () => {
    const { ok, value, ops } = await call(s, "sql", { query: `SELECT COUNT(*) AS n FROM ${TABLE}` });
    expect(ok).toBe(false);
    expect(value).toMatch(/^no index for .* yet - run `cx index`/);
    expect(ops).toEqual([]);
    expectNothingBuilt(s);
  });

  it("search lists the tables at most once across the tools, then hybrid_search over content and embedding with the chunks projection, as it always did", async () => {
    const first = await call(s, "search", { query: "body", k: 3 });
    expect(first.ok, String(first.value)).toBe(true);
    // The readiness memo is the context's, so sql's listing above serves
    // search as well.
    expect(first.ops).toEqual(["hybrid_search"]);
    const request = s.sent.find((x) => x.op === "hybrid_search")?.body;
    expect(request).toMatchObject({ table_name: TABLE, text_field: "content", vector_field: "embedding", text_query: "body", vector_text: "body", k: 3, mode: "Or" });
    expect(request?.projection).toEqual(["path", "start_line", "end_line", "lang", "symbol", "content", "score"]);
    const result = first.value as { index: string; ranking: string; hits: Array<Record<string, unknown>>; usage?: string };
    expect(result.index).toBe("platform");
    expect(result.ranking).toBe("hybrid");
    expect(result.hits[0]).toMatchObject({ cite: "src/a.ts:1-3", path: "src/a.ts", startLine: 1, endLine: 3, lang: "ts", symbol: "f", score: 0.5 });
    // The citation leads the hit, so it is the first thing read.
    expect(Object.keys(result.hits[0])[0]).toBe("cite");
    expect(result.hits[0].content).toBe("1: fn f() {\n2:   body\n3: }");
    expect(result.usage).toMatch(/1 chunk \/ 1 file/);
    // The readiness memo holds: a second search is the search alone.
    const second = await call(s, "search", { query: "body", k: 3 });
    expect(second.ok).toBe(true);
    expect(second.ops).toEqual(["hybrid_search"]);
  });

  it("search with the question asks the platform to rerank its pool for it, and without one asks nothing", async () => {
    const before = s.sent.length;
    const asked = await call(s, "search", { query: "body", k: 3, question: "where is the body written?" });
    expect(asked.ok, String(asked.value)).toBe(true);
    const plain = await call(s, "search", { query: "body", k: 3 });
    expect(plain.ok, String(plain.value)).toBe(true);
    const searches = s.sent.slice(before).filter((x) => x.op === "hybrid_search").map((x) => x.body);
    expect(searches).toHaveLength(2);
    expect(searches[0]).toMatchObject({ k: 3, rerank: { question: "where is the body written?", k: 3 } });
    expect(searches[1]?.rerank).toBeUndefined();
  });

  it("sent no write and left no manifest", () => {
    expectNothingBuilt(s);
  });

  it("ask hands the question to the platform's loop over the code table and returns its rows as hits", async () => {
    const r = await call(s, "ask", { question: "where is f defined?" });
    expect(r.ok).toBe(true);
    expect(r.ops).toContain("sub_agent");
    expect(s.sent.filter((x) => x.op === "sub_agent").at(-1)?.body).toMatchObject({
      question: "where is f defined?",
      table: TABLE,
      max_turns: 4,
      max_wall_secs: 120,
    });
    const value = r.value as { hits: Array<{ path: string }>; sql: string; index: string };
    expect(value.hits.map((h) => h.path)).toEqual([CHUNK.path]);
    expect(value.sql).toContain("FROM chunks");
    expect(value.index).toBe("platform");
  });

  it("ask files what the platform billed in the ledger: the call's read tokens and the loop's inference tokens", async () => {
    await call(s, "ask", { question: "where is f called?" });
    const asks = readUsage(join(s.root, ".infino")).filter((e) => e.tool === "ask");
    expect(asks.at(-1)).toMatchObject({
      query: "where is f called?",
      inferenceTokens: 100,
      platform: { readTokens: Number(ASK_READ_TOKENS) },
    });
  });

  it("ask returns its receipt, naming the loop's inference tokens", async () => {
    const r = await call(s, "ask", { question: "where is f used?" });
    expect((r.value as { usage: string }).usage).toContain("~100 inference tokens");
  });
});

describe("an ask cancelled through the MCP request", () => {
  it("abandons the platform's loop when the caller cancels", async () => {
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted!: () => void;
    const sawAbort = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    const platform = scriptPlatform({
      list_tables: () => [200, [TABLE]],
      table_card: () => [404, { error: `no lean card for table ${TABLE}` }],
      sub_agent: (_body, request) => {
        entered();
        return new Promise<never>((_resolve, reject) => {
          request.signal?.addEventListener(
            "abort",
            () => {
              aborted();
              reject(request.signal?.reason as Error);
            },
            { once: true },
          );
        });
      },
    });
    const s = await start(platform, "cx-chunks-cancel-");
    try {
      const controller = new AbortController();
      const pending = s.client.callTool(
        { name: "ask", arguments: { question: "where is f defined?" } },
        undefined,
        { signal: controller.signal },
      );
      await inFlight;
      controller.abort();
      await expect(pending).rejects.toThrow();
      const abortedInTime = await Promise.race([
        sawAbort.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 1000)),
      ]);
      expect(abortedInTime).toBe(true);
    } finally {
      await stop(s);
    }
  });
});

/** The read tokens the platform meters on the statement run again to read
 * past the loop's first k. */
const REST_READ_TOKENS = "1.250";

/** The loop's statement for a question that matched a few rows more than it
 * returned, and for one that matched more than a result is completed to. */
const FEW_MORE = "SELECT path, start_line, end_line, content FROM chunks WHERE content LIKE '%f%'";
const MANY_MORE = "SELECT path, start_line, end_line, content FROM chunks WHERE content LIKE '%body%'";

/** A loop whose statement matched more rows than it returned: three for
 * `FEW_MORE`, which the client reads with the statement, and a thousand for
 * `MANY_MORE`, which it hands over instead. */
const cutAsks = () =>
  scriptPlatform({
    list_tables: () => [200, [TABLE]],
    table_card: () => [404, { error: `no lean card for table ${TABLE}` }],
    query_sql: (body) =>
      String(body?.query) === FEW_MORE
        ? [200, [0, 1, 2].map((i) => ({ path: `src/${i}.ts`, start_line: 1, end_line: 3, content: "fn f() {}" })), REST_READ_TOKENS]
        : [200, [{ n: 7 }]],
    sub_agent: (body) => {
      const many = String(body?.question).includes("every");
      return [
        200,
        {
          facts: [{ table: TABLE, row: { path: "src/0.ts", start_line: 1, end_line: 3, content: "fn f() {}" } }],
          statement: many ? MANY_MORE : FEW_MORE,
          coverage: { rows_total: many ? 1000 : 3, rows_returned: 1, truncated: true },
          terminate: "answered",
          inference_tokens: 100,
        },
        ASK_READ_TOKENS,
      ];
    },
  });

describe("an ask whose statement matched more rows than the loop returned", () => {
  let s: Started;
  beforeAll(async () => {
    s = await start(cutAsks(), "cx-chunks-cut-");
  });
  afterAll(async () => {
    await stop(s);
  });

  const lastAsk = () => readUsage(join(s.root, ".infino")).filter((e) => e.tool === "ask").at(-1);

  it("reads the rest with the statement, and bills both platform calls once each", async () => {
    const r = await call(s, "ask", { question: "which files define f?" });
    expect(r.ops.filter((op) => op === "sub_agent" || op === "query_sql")).toEqual(["sub_agent", "query_sql"]);
    const value = r.value as { hits: Array<{ path: string }>; completed?: string };
    expect(value.hits.map((h) => h.path)).toEqual(["src/0.ts", "src/1.ts", "src/2.ts"]);
    expect(value.completed).toBeDefined();
    expect(lastAsk()?.platform?.readTokens).toBeCloseTo(Number(ASK_READ_TOKENS) + Number(REST_READ_TOKENS), 5);
  });

  it("past the cap, hands the statement over without a second call, and bills the loop's call once", async () => {
    const r = await call(s, "ask", { question: "list every file with a body" });
    expect(r.ops).toContain("sub_agent");
    expect(r.ops).not.toContain("query_sql");
    expect((r.value as { more?: string }).more).toContain(MANY_MORE);
    expect(lastAsk()?.platform?.readTokens).toBeCloseTo(Number(ASK_READ_TOKENS), 5);
  });
});

describe("an ask cancelled while its completion read is in flight", () => {
  it("passes the MCP request's signal to the completion read", async () => {
    let entered!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let aborted!: () => void;
    const sawAbort = new Promise<void>((resolve) => {
      aborted = resolve;
    });
    const platform = scriptPlatform({
      list_tables: () => [200, [TABLE]],
      table_card: () => [404, { error: `no lean card for table ${TABLE}` }],
      sub_agent: () => [
        200,
        {
          facts: [{ table: TABLE, row: { path: "src/0.ts", start_line: 1, end_line: 3, content: "fn f() {}" } }],
          statement: FEW_MORE,
          coverage: { rows_total: 3, rows_returned: 1, truncated: true },
          terminate: "answered",
          inference_tokens: 100,
        },
        ASK_READ_TOKENS,
      ],
      query_sql: (_body, request) => {
        entered();
        return new Promise<never>((_resolve, reject) => {
          request.signal?.addEventListener(
            "abort",
            () => {
              aborted();
              reject(request.signal?.reason as Error);
            },
            { once: true },
          );
        });
      },
    });
    const s = await start(platform, "cx-chunks-cancel-read-");
    try {
      const controller = new AbortController();
      const pending = s.client.callTool(
        { name: "ask", arguments: { question: "which files define f?" } },
        undefined,
        { signal: controller.signal },
      );
      await inFlight;
      controller.abort();
      await expect(pending).rejects.toThrow();
      const abortedInTime = await Promise.race([
        sawAbort.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), 1000)),
      ]);
      expect(abortedInTime).toBe(true);
    } finally {
      await stop(s);
    }
  });
});

/** The platform with its routes as tools: a card computed for the table, the
 * check and the citation pass answering. */
const CARD = { schema: [{ name: "path", index: "key" }, { name: "content", index: "fts" }], rows: 12, samples: [] };
const withApiRoutes = () =>
  scriptPlatform({
    list_tables: () => [200, [TABLE]],
    table_card: () => [200, { card: CARD, built_at: "2026-09-23T00:00:00Z" }],
    hybrid_search: () => [200, [CHUNK]],
    query_sql: () => [200, [{ n: 7 }]],
    validate: (body) => [200, { valid: (body?.rows as unknown[]).length > 0, check: "anchors", anchors: ["f"], rows: (body?.rows as unknown[]).length }],
    cite: (body) => [200, { answer: body?.answer, citations: 1, held: 1, rows_read: 3, model_tokens: 0 }],
  });

describe("the chunks table with CX_API_TOOLS=1: the platform's routes as tools", () => {
  let s: Started;
  beforeAll(async () => {
    process.env.CX_API_TOOLS = "1";
    s = await start(withApiRoutes(), "cx-chunks-api-");
  });
  afterAll(async () => {
    delete process.env.CX_API_TOOLS;
    await stop(s);
  });

  it("registers table_card, validate and cite beside find, search and sql, and names them; sql carries neither card nor verdict", async () => {
    const { tools } = await s.client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["find", "search", "sql", "table_card", "validate", "cite"]));
    expect(names).toContain("ask");
    expect(names).not.toContain("answer");
    const sql = tools.find((t) => t.name === "sql")?.description ?? "";
    expect(sql).not.toContain("'validation'");
    expect(sql).not.toContain("The table's own measured shape");
    expect(sql).toContain("read the table's measured shape with table_card");
    const instructions = s.client.getInstructions() ?? "";
    expect(instructions).toContain("- table_card -");
    expect(instructions).toContain("- validate -");
    expect(instructions).toContain("- cite -");
    expect(instructions).toContain("- ask -");
    // The tables were listed and the card was still read at startup for the
    // sql text; under the tools it is the model's to ask for, so nothing
    // folds it in.
    expect(s.startup).toEqual(["list_tables", "table_card"]);
  });

  it("table_card returns the card, validate sends the question with the statement and rows, cite sends the draft", async () => {
    const card = await call(s, "table_card", {});
    expect(card.ok).toBe(true);
    expect(card.ops).toEqual(["table_card"]);
    expect(card.value).toEqual(CARD);

    const verdict = await call(s, "validate", { question: "where is f?", statement: "SELECT 1", rows: [{ path: "src/a.ts" }] });
    expect(verdict.ok).toBe(true);
    expect(verdict.ops).toEqual(["validate"]);
    expect(verdict.value).toMatchObject({ valid: true, check: "anchors", rows: 1 });
    const sent = s.sent.at(-1)?.body;
    expect(sent).toMatchObject({ table_name: TABLE, field_name: "content", statement: "SELECT 1", question: "where is f?", rows: [{ path: "src/a.ts" }] });

    const cited = await call(s, "cite", { answer: "f is at src/a.ts:1.", question: "where is f?" });
    expect(cited.ok).toBe(true);
    expect(cited.ops).toEqual(["cite"]);
    expect(cited.value).toMatchObject({ answer: "f is at src/a.ts:1.", held: 1 });
    expect(s.sent.at(-1)?.body).toMatchObject({ table_name: TABLE, field_name: "content", answer: "f is at src/a.ts:1.", question: "where is f?" });
  });

  it("a sql statement under the tools returns rows with no verdict attached", async () => {
    // A statement that embeds runs on the platform (the local index is not
    // built here); with the tools on, no validate follows it.
    const statement = `SELECT path FROM hybrid_search('${TABLE}','content','body','embedding', {{q}}, 30)`;
    const r = await call(s, "sql", { query: statement, embed: { q: "body" }, question: "where is body?" });
    expect(r.ok, String(r.value)).toBe(true);
    expect(r.ops).toContain("query_sql");
    expect(r.ops).not.toContain("validate");
    expect((r.value as Record<string, unknown>).validation).toBeUndefined();
  });
});

/** The platform with two sibling tables the primary may join, listed beside
 * it in the database: their schemas
 * and cards answered by name (the primary has no card), the cards saying
 * nothing about keys, join_keys answering with them, and query_sql
 * answering any statement. */
const ISSUES_FIELDS = [{ name: "instance_id", type: "utf8" }, { name: "project", type: "utf8" }, { name: "problem_statement", type: "large_utf8" }];
const LOGS_FIELDS = [{ name: "path", type: "utf8" }, { name: "start_line", type: "i64" }, { name: "content", type: "large_utf8" }, { name: "instance_id", type: "utf8" }, { name: "resolved", type: "utf8" }];
/** The joins as join_keys writes them: the logs' issue id into the issues,
 * and the code's first path segment against the issues' project. */
const LOGS_TO_ISSUES = { from_table: "chunks_swelogs", from_column: "instance_id", to_table: "swe_issues", to_column: "instance_id", inclusion: 1, coverage: 0.6, verified: false };
const CODE_TO_ISSUES = { from_table: TABLE, from_column: "path", from_expression: "split_part({column}, '/', 1)", to_table: "swe_issues", to_column: "project", inclusion: 1, coverage: 1, verified: false };
const siblingCard = (table: string, fields: Array<{ name: string; type: string }>) => ({
  card: { table, rows: 10, schema: fields.map((f) => ({ name: f.name, type: f.type, index: f.type === "large_utf8" ? "fts" : "scalar" })), sample_rows: [] },
  tier: "lean",
  built_ms: 1,
  storage_bytes: 1,
});
const withSiblings = () =>
  scriptPlatform({
    list_tables: () => [200, [TABLE, "swe_issues", "chunks_swelogs"]],
    schema: (body) => (body?.table_name === "swe_issues" ? [200, ISSUES_FIELDS] : body?.table_name === "chunks_swelogs" ? [200, LOGS_FIELDS] : [404, { error: "no such table" }]),
    // A card is the table's own shape and carries no key to any other table.
    table_card: (query) =>
      query?.table === "swe_issues"
        ? [200, siblingCard("swe_issues", ISSUES_FIELDS)]
        : query?.table === "chunks_swelogs"
        ? [200, siblingCard("chunks_swelogs", LOGS_FIELDS)]
        : [404, { error: "no card" }],
    // The route an agent calls before it writes a JOIN: the keys, each
    // once, with the predicate written out.
    join_keys: (body) =>
      Array.isArray(body?.tables) && (body.tables as string[]).length >= 2
        ? [200, { joins: [{ ...LOGS_TO_ISSUES, predicate: "chunks_swelogs.instance_id = swe_issues.instance_id" }, { ...CODE_TO_ISSUES, predicate: "split_part(chunks.path, '/', 1) = swe_issues.project" }], pairs: 3, counted: 0, model_tokens: 0 }]
        : [400, { error: "two tables at least" }],
    hybrid_search: () => [200, [CHUNK]],
    query_sql: () => [200, [{ project: "astropy__astropy", issues: 21, resolved: 10 }]],
    validate: () => [200, { valid: true, check: "unchecked" }],
  });

describe("the chunks table with other tables in its database: the tables a statement may join", () => {
  let s: Started;
  beforeAll(async () => {
    s = await start(withSiblings(), "cx-chunks-siblings-");
  });
  afterAll(async () => {
    await stop(s);
  });

  it("names the siblings once in the sql text, without their columns, and counts them in the instructions", async () => {
    // Startup listed the database's tables once, then read each sibling's
    // schema (and asked for its card), nothing more.
    expect(s.startup.filter((op) => op === "list_tables").length).toBe(1);
    expect(s.startup.filter((op) => op === "schema").length).toBe(2);
    expect(s.sent.filter((sent) => sent.op === "schema").map((sent) => sent.body?.table_name).sort()).toEqual(["chunks_swelogs", "swe_issues"]);
    const { tools } = await s.client.listTools();
    const sql = tools.find((t) => t.name === "sql")?.description ?? "";
    expect(sql).toContain("joinable with chunks in one statement");
    // Named once, with no column list: their columns are one
    // describe_columns away.
    expect(sql).toMatch(/joinable with chunks in one statement: (swe_issues, chunks_swelogs|chunks_swelogs, swe_issues)\./);
    expect(sql).not.toContain("swe_issues(instance_id");
    expect(sql).not.toContain("chunks_swelogs(path");
    expect(tools.map((t) => t.name)).toContain("describe_columns");
    // No key reaches the tool text. Each card is asked for by table, tier
    // and its share of the card budget alone (a card route parameter that
    // handed joins back with the card is gone); no join_keys call is made
    // at startup; the worked JOIN carries a placeholder and says to call
    // join_keys first, so no key is ever written into this text, by hand or
    // by a startup call.
    const cardAsks = s.sent.filter((sent) => sent.op === "table_card").map((sent) => [sent.body?.table, Object.keys(sent.body ?? {}).sort()]);
    expect(cardAsks).toContainEqual(["swe_issues", ["families", "table", "tier", "whole"]]);
    expect(cardAsks).toContainEqual(["chunks_swelogs", ["families", "table", "tier", "whole"]]);
    expect(s.sent.filter((sent) => sent.op === "join_keys")).toEqual([]);
    expect(sql).not.toContain("Keys found on the tables' values");
    expect(sql).not.toContain("instance_id = swe_issues.instance_id");
    expect(sql).toContain("JOIN chunks ON <the predicate join_keys returned> WHERE ...");
    // The siblings' cards here are lean, so the lean wording stands under
    // the enriched default.
    expect(sql).toContain("The keys are not written here: call join_keys with the tables first and paste its predicate into ON");
    // The rule, in the owner's words, heads the sibling text and the
    // routing line (2026-09-24: "it's not forceful enough").
    const rule = "YOU MUST CALL join_keys BEFORE ANY sql CALL IF THE QUERY INVOLVES MORE THAN ONE TABLE.";
    expect(sql.indexOf(rule)).toBeGreaterThan(-1);
    expect(sql.indexOf(rule)).toBeLessThan(sql.indexOf("Also in this database"));
    expect(s.client.getInstructions() ?? "").toContain(`- ${rule}`);
    // The model has join_keys as a tool of its own on any hosted server,
    // API-tools mode or not, named in the routing line; a call returns the
    // platform's keys with their predicates.
    const joinKeysTool = tools.find((t) => t.name === "join_keys");
    expect(joinKeysTool?.description).toContain("never by matching column names");
    expect(s.client.getInstructions() ?? "").toContain("call join_keys with the tables for the keys, then write the JOIN");
    const r = await call(s, "join_keys", { tables: ["chunks_swelogs", "swe_issues"] });
    expect(r.ok).toBe(true);
    expect(((r.value as Record<string, unknown>).joins as unknown[]).length).toBe(2);
    expect(r.ops).toEqual(["join_keys"]);
    const instructions = s.client.getInstructions() ?? "";
    // A question across the tables is one JOIN, written once join_keys has
    // returned the keys.
    expect(instructions).toContain(`- ${rule} sql also joins chunks with the 2 other tables the sql tool's text names in one statement`);
    expect(instructions).toContain("call join_keys with the tables for the keys, then write the JOIN");
    // The siblings come second in the sql text, before the recipes and the
    // card.
    expect(sql.indexOf("joinable with chunks in one statement")).toBeLessThan(sql.indexOf("The search functions are table-valued"));
    // Counted here, named once in the sql text.
    expect(instructions).toContain("beside it in the same database 2 other tables, named once in the sql tool's text");
    expect(instructions).not.toContain("swe_issues");
  });

  it("runs a statement across the tables on the platform once the platform's key is in it, asking join_keys itself first", async () => {
    const r = await call(s, "sql", {
      query: "SELECT i.project, count(*) AS issues FROM swe_issues i JOIN chunks_swelogs l ON l.instance_id = i.instance_id GROUP BY i.project",
      question: "how many issues per project have a log?",
    });
    expect(r.ok, String(r.value)).toBe(true);
    // The gate asked the platform for the keys of exactly the tables named,
    // then the statement ran; a second statement over the same tables asks
    // no second time.
    expect(r.ops[0]).toBe("join_keys");
    expect(r.ops).toContain("query_sql");
    // (The earlier test in this block called the join_keys tool by hand; the
    // gate's own call names the tables in the statement's order.)
    expect(s.sent.filter((sent) => sent.op === "join_keys").map((sent) => sent.body?.tables)).toContainEqual(["swe_issues", "chunks_swelogs"]);
    expect((r.value as Record<string, unknown>).rows).toEqual([{ project: "astropy__astropy", issues: 21, resolved: 10 }]);
    const again = await call(s, "sql", { query: "SELECT count(*) FROM chunks_swelogs l JOIN swe_issues i ON i.instance_id = l.instance_id" });
    expect(again.ok, String(again.value)).toBe(true);
    expect(again.ops).not.toContain("join_keys");
  });

  it("refuses a statement across the tables written on no key the platform found, and hands back the keys", async () => {
    // The shape the model wrote when measured (2026-09-24): the two columns
    // matched by name in a correlated subquery, no join_keys call.
    const r = await call(s, "sql", {
      query: "SELECT i.instance_id FROM swe_issues i WHERE i.instance_id IN (SELECT instance_id FROM chunks_swelogs WHERE resolved = 'false')",
    });
    expect(r.ok).toBe(false);
    const text = String(r.value);
    expect(text).toContain("sql refused: the statement spans swe_issues, chunks_swelogs without a key the platform found on their values");
    expect(text).toContain("chunks_swelogs.instance_id = swe_issues.instance_id");
    expect(text).not.toContain("split_part(chunks.path");
    expect(r.ops).not.toContain("query_sql");
    // A statement over one table is never gated and asks for no keys.
    const one = await call(s, "sql", { query: "SELECT count(*) FROM chunks_swelogs WHERE resolved = 'false'" });
    expect(one.ok, String(one.value)).toBe(true);
    expect(one.ops).not.toContain("join_keys");
  });

  it("runs a statement that opens with a comment as written, the gate reading it without its comments", async () => {
    // Opening with a comment is no longer refused as not read-only (13 such
    // refusals on the demo from 2026-09-30), and a table named in a comment
    // is not one the statement spans. `chunks` with `chunks_swelogs` is a
    // set of tables no earlier statement here asked the keys of, so a gate
    // that read the comment would ask for them now.
    const before = s.sent.length;
    const statement = "-- then join chunks on the path\nSELECT count(*) FROM chunks_swelogs WHERE resolved = '--false' /* the failing runs */";
    const r = await call(s, "sql", { query: statement });
    expect(r.ok, String(r.value)).toBe(true);
    expect(r.ops).not.toContain("join_keys");
    expect(s.sent.slice(before).find((x) => x.op === "query_sql")?.body?.query).toBe(statement);
  });

  it("refuses a block comment that never closes before anything runs, saying how to close it", async () => {
    // The nested opener in `src/*` leaves the comment open, so the WHERE
    // after it would be read as the comment and the count would run over
    // every row; the engine reads it the same way and refuses it.
    const before = s.sent.length;
    const r = await call(s, "sql", { query: "SELECT count(*) FROM chunks_swelogs /* the runs under src/* */ WHERE resolved = 'false'" });
    expect(r.ok).toBe(false);
    expect(String(r.value)).toContain("a /* comment in the statement never closes");
    expect(s.sent.slice(before)).toEqual([]);
  });
});

describe("the chunks table with the platform answering 503 at spawn", () => {
  let s: Started;
  beforeAll(async () => {
    process.env.CX_ANSWER_TOOL = "1";
    s = await start(cold(), "cx-chunks-cold-");
  });
  afterAll(async () => {
    delete process.env.CX_ANSWER_TOOL;
    await stop(s);
  });

  it("came up at once: one listing attempt, one card attempt, no retry, and the handshake never waited on the platform", () => {
    // The listing and the card are best-effort and asked for with no
    // cold-start retries, and the default table is not probed; a startup
    // that retried any would hold the MCP handshake for the cold-start
    // budget - two minutes, past a client's startup timeout - and the
    // session would lose the local tools.
    expect(s.startup).toEqual(["list_tables", "table_card"]);
    expect(s.startupMs).toBeLessThan(STARTUP_MS_MAX);
  });

  it("registered the chunks tool text without a card", async () => {
    await expectChunksText(s);
    const { tools } = await s.client.listTools();
    expect(tools.find((t) => t.name === "sql")?.description).not.toContain("The table's own measured shape");
  });

  it("find and plain sql are still the local tools, with no platform request", async () => {
    // Not a sql that embeds: that reads the hosted index, and against a
    // platform answering 503 it would wait the client's cold-start budget
    // out, as search would - which is the tool's behaviour, not this test's
    // subject.
    for (const [name, args] of [
      ["find", { query: "body" }],
      ["sql", { query: `SELECT COUNT(*) FROM ${TABLE}` }],
    ] as Array<[string, Record<string, unknown>]>) {
      const { ok, value, ops } = await call(s, name, args);
      expect(ok, name).toBe(false);
      expect(value, name).toMatch(/^no index for .* yet - run `cx index`/);
      expect(ops, name).toEqual([]);
    }
    expectNothingBuilt(s);
  });
});

describe("the chunks table without CX_REMOTE_SEARCH: only a statement that embeds leaves the machine", () => {
  let s: Started;
  beforeAll(async () => {
    // The switch is read when the server starts, so it is cleared here and
    // restored after, where it would otherwise reach no other server.
    delete process.env.CX_REMOTE_SEARCH;
    s = await start(up(), "cx-chunks-local-");
  });
  afterAll(async () => {
    process.env.CX_REMOTE_SEARCH = "1";
    await stop(s);
  });

  it("a statement with a {{q}} placeholder runs on the platform, which embeds it - the local side is lexical", async () => {
    const statement = `SELECT path FROM hybrid_search('${TABLE}','content','body','embedding', {{q}}, 30)`;
    const { ok, value, ops } = await call(s, "sql", { query: statement, embed: { q: "body" } });
    expect(ok, String(value)).toBe(true);
    // The verdict rides on the statement; with no question, no rerank.
    expect(ops).toEqual(["list_tables", "query_sql", "graph_expand"]);
    expect(s.sent.find((x) => x.op === "query_sql")?.body?.rerank).toBeUndefined();
    expect(s.sent.find((x) => x.op === "query_sql")?.body?.query).toBe(statement.replace("{{q}}", HOSTED_PLACEHOLDER));
    expect((value as { index: string }).index).toBe("platform");
  });

  it("so does one with the platform's own placeholder, or one spelled close to it, read as the platform's", async () => {
    for (const written of [HOSTED_PLACEHOLDER, "{q: 'body'}"]) {
      const statement = `SELECT path FROM hybrid_search('${TABLE}','content','body','embedding', ${written}, 30)`;
      const before = s.sent.length;
      const { ok, value, ops } = await call(s, "sql", { query: statement });
      expect(ok, String(value)).toBe(true);
      expect(ops, written).toContain("query_sql");
      expect(s.sent.slice(before).find((x) => x.op === "query_sql")?.body?.query, written).toBe(
        statement.replace(written, HOSTED_PLACEHOLDER),
      );
      expect((value as { index: string }).index).toBe("platform");
    }
  });

  it("a plain statement stays local, with no platform request", async () => {
    const { ok, value, ops } = await call(s, "sql", { query: `SELECT COUNT(*) FROM ${TABLE}` });
    expect(ok).toBe(false);
    expect(value).toMatch(/^no index for .* yet - run `cx index`/);
    expect(ops).toEqual([]);
    expectNothingBuilt(s);
  });
});
