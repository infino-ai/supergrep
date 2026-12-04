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

const { SQL_DESCRIPTION, FIND_BY_BARE_NAME, CODE_ONLY_SENTENCE, indexFirst, findHint, isLogIndex, logIndexInstructions } = await import("../src/mcp/server.js");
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
  // No ask and no answer: the retrieval loop is not a tool of this server.
  expect(byName.has("ask")).toBe(false);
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
  expect(instructions).not.toContain("- ask -");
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

  it("read the one card at startup, and nothing else: the table is not probed for its shape, and the database's other tables are not listed", () => {
    expect(TABLE).toBe(DEFAULT_TABLE);
    // The enriched card and, since the platform has none, the lean one it
    // falls back to - one card, two asks.
    expect(s.startup).toEqual(["table_card", "table_card"]);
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

  it("runs a statement that opens with a comment as written", async () => {
    // Opening with a comment is not refused as not read-only, and the
    // statement reaches the platform with its comments, the placeholder
    // folded into the platform's own.
    const before = s.sent.length;
    const written = `-- the files about body\nSELECT path FROM hybrid_search('${TABLE}','content','body','embedding', {{q}}, 30) WHERE lang <> '--ts' /* ranked */`;
    const r = await call(s, "sql", { query: written, embed: { q: "body" } });
    expect(r.ok, String(r.value)).toBe(true);
    expect(s.sent.slice(before).find((x) => x.op === "query_sql")?.body?.query).toBe(written.replace("{{q}}", HOSTED_PLACEHOLDER));
  });

  it("refuses a block comment that never closes before anything runs, saying how to close it", async () => {
    // The nested opener in `src/*` leaves the comment open, so the WHERE
    // after it would be read as the comment and the count would run over
    // every row; the engine reads it the same way and refuses it.
    const before = s.sent.length;
    const r = await call(s, "sql", { query: `SELECT count(*) FROM ${TABLE} /* the files under src/* */ WHERE lang = 'ts'` });
    expect(r.ok).toBe(false);
    expect(String(r.value)).toContain("a /* comment in the statement never closes");
    expect(s.sent.slice(before)).toEqual([]);
  });

  it("offers no tool of the account's data, and says once whose those are", async () => {
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["find", "read", "search", "sql"]);
    for (const tool of tools) expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("database");
    const instructions = s.client.getInstructions() ?? "";
    expect(instructions.split(CODE_ONLY_SENTENCE)).toHaveLength(2);
    expect(instructions).toContain("the Infino MCP server's, whose tools are prefixed infino_.");
  });

  it("sent no write and left no manifest", () => {
    expectNothingBuilt(s);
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

describe("the chunks table with CX_API_TOOLS=1: the citation pass as a tool", () => {
  let s: Started;
  beforeAll(async () => {
    process.env.CX_API_TOOLS = "1";
    s = await start(withApiRoutes(), "cx-chunks-api-");
  });
  afterAll(async () => {
    delete process.env.CX_API_TOOLS;
    await stop(s);
  });

  it("registers cite beside find, read, search and sql, and names it; sql keeps its card and its verdict", async () => {
    const { tools } = await s.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["cite", "find", "read", "search", "sql"]);
    const sql = tools.find((t) => t.name === "sql")?.description ?? "";
    expect(sql).toContain("'validation'");
    expect(sql).toContain("The table's own measured shape");
    const instructions = s.client.getInstructions() ?? "";
    expect(instructions).toContain("- cite -");
    expect(instructions).not.toContain("- ask -");
    // The card, read at startup for the sql text, and its rendering asked
    // for once.
    expect(s.startup).toEqual(["table_card", "table_card"]);
  });

  it("cite sends the draft", async () => {
    const cited = await call(s, "cite", { answer: "f is at src/a.ts:1.", question: "where is f?" });
    expect(cited.ok).toBe(true);
    expect(cited.ops).toEqual(["cite"]);
    expect(cited.value).toMatchObject({ answer: "f is at src/a.ts:1.", held: 1 });
    expect(s.sent.at(-1)?.body).toMatchObject({ table_name: TABLE, field_name: "content", answer: "f is at src/a.ts:1.", question: "where is f?" });
  });

  it("a sql statement under the tool still carries its verdict", async () => {
    // A statement that embeds runs on the platform (the local index is not
    // built here), checked on the same request.
    const statement = `SELECT path FROM hybrid_search('${TABLE}','content','body','embedding', {{q}}, 30)`;
    const r = await call(s, "sql", { query: statement, embed: { q: "body" }, question: "where is body?" });
    expect(r.ok, String(r.value)).toBe(true);
    expect(r.ops).toContain("query_sql");
    expect((r.value as Record<string, unknown>).validation).toMatchObject({ valid: true, check: "anchors" });
  });
});

describe("the chunks table with CX_MEMORY=1: memory recalled beside a search", () => {
  let s: Started;
  beforeAll(async () => {
    process.env.CX_MEMORY = "1";
    s = await start(
      scriptPlatform({
        list_tables: () => [200, [TABLE]],
        table_card: () => [404, { error: "no card" }],
        hybrid_search: () => [200, [CHUNK]],
        graph_expand: () => NO_GRAPH,
        recall: () => [200, [{ kind: "answer", question: "where is the body?", content: "In f, at src/a.ts.", path: null, session_id: "s1", created_at: 1, score: 0.9 }]],
      }),
      "cx-chunks-memory-",
    );
  });
  afterAll(async () => {
    delete process.env.CX_MEMORY;
    await stop(s);
  });

  it("asks the platform for the memory nearest the query and carries it on the result; find asks nothing", async () => {
    const r = await call(s, "search", { query: "body", k: 3 });
    expect(r.ok, String(r.value)).toBe(true);
    expect(r.ops).toContain("recall");
    expect(s.sent.find((x) => x.op === "recall")?.body).toMatchObject({ query: "body" });
    const memory = (r.value as { memory?: { hits: Array<Record<string, unknown>> } }).memory;
    expect(memory?.hits[0]).toMatchObject({ kind: "answer", content: "In f, at src/a.ts." });
    const found = await call(s, "find", { query: "body" });
    expect(found.ops).toEqual([]);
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

  it("came up at once: one card attempt, no retry, and the handshake never waited on the platform", () => {
    // The card is best-effort and asked for with no cold-start retries, and
    // the table is not probed; a startup that retried would hold the MCP
    // handshake for the cold-start budget - two minutes, past a client's
    // startup timeout - and the session would lose the local tools.
    expect(s.startup).toEqual(["table_card"]);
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
