// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What reaches the platform from the code index's doors: a hosted code
// search, with and without the question it is reranked for, and a `sql`
// statement's query placeholder, folded into the platform's own form and
// read as the platform's when it is spelled close to it.

import { describe, expect, it } from "vitest";
import { embedsAQuery, foldEmbeds, normalizeQueryPlaceholders, searchHosted } from "../src/core/searcher.js";
import { topKAggregateRefusal } from "../src/core/topk-aggregate.js";

describe("code search on the platform", () => {
  it("code search with the question asks the platform to rerank its pool for it; without one it asks nothing", async () => {
    const calls: unknown[][] = [];
    const hosted = {
      hybridSearch: async (...args: unknown[]) => {
        calls.push(args);
        return [{ path: "a.rs", start_line: 1, end_line: 2, lang: "rust", symbol: "f", content: "fn f() {}", score: 1 }];
      },
    };
    await searchHosted(hosted, "parse config", 4, { question: "  where is the config parsed?  " });
    await searchHosted(hosted, "parse config", 4);
    expect(calls[0].at(-1)).toEqual({ question: "where is the config parsed?", k: 4 });
    expect(calls[1]).toHaveLength(6);
  });

  it("code search returns one hit per chunk when a load cut a chunk into passages", async () => {
    const passage = (score: number) => ({ path: "a.ts", start_line: 10, end_line: 60, lang: "ts", symbol: "f", content: "x", score });
    const hosted = {
      hybridSearch: async () => [passage(0.9), passage(0.8), { ...passage(0.5), path: "b.ts" }],
    };
    const result = await searchHosted(hosted, "f", 3);
    expect(result.hits.map((h) => h.path)).toEqual(["a.ts", "b.ts"]);
  });
});

describe("a statement's query placeholder", () => {
  it("foldEmbeds turns {{q}} with an embed map into the platform's inline form and leaves that form alone", () => {
    expect(foldEmbeds("SELECT * FROM hybrid_search('t','b','x','e', {{q}}, 5)", { q: "rust jobs" })).toBe(
      'SELECT * FROM hybrid_search(\'t\',\'b\',\'x\',\'e\', {{q:"rust jobs"}}, 5)',
    );
    const inline = 'SELECT * FROM vector_search(\'t\',\'e\', {{q:"already inline"}}, 5)';
    expect(foldEmbeds(inline, undefined)).toBe(inline);
    expect(foldEmbeds("SELECT 1", undefined)).toBe("SELECT 1");
    expect(() => foldEmbeds("SELECT {{q}}", undefined)).toThrow(/no 'embed' map/);
    expect(() => foldEmbeds("SELECT {{q}}", {})).toThrow(/no 'embed' text/);
    expect(() => foldEmbeds("SELECT {{q}}", { q: 'a"}}b' })).toThrow(/ends the platform's placeholder/);
  });

  it("foldEmbeds drops the quotes a model put around {{q}}", () => {
    // The platform's vector carries its own quotes, so the model's doubled
    // them into a parser error.
    expect(foldEmbeds("SELECT * FROM vector_search('t','e', '{{q}}', 5) WHERE s = 'a''b'", { q: "security" })).toBe(
      "SELECT * FROM vector_search('t','e', {{q:\"security\"}}, 5) WHERE s = 'a''b'",
    );
  });

  // Three hybrid_search calls as a model wrote them, each refused by the
  // platform as written.
  const WRITTEN = [
    {
      as: '{q: "..."}',
      sql: "SELECT url, name FROM hybrid_search('chunks_wikipedia_v5', 'sections', 'Brexit', 'emb', {q: \"Brexit United Kingdom European Union\"}, 50) WHERE chunk = 0",
      text: "Brexit United Kingdom European Union",
    },
    {
      as: '{{"q": "..."}}',
      sql: "SELECT url, name FROM hybrid_search('chunks_wikipedia_v5', 'sections', 'Brexit', 'emb', {{\"q\": \"Brexit United Kingdom European Union\"}}, 50) WHERE chunk = 0",
      text: "Brexit United Kingdom European Union",
    },
    {
      as: "{q: '...'}",
      sql: "SELECT url, name FROM hybrid_search('chunks_wikipedia_v5', 'sections', 'Brexit India', 'emb', {q: 'Brexit impact on India Indian perspective'}, 50) WHERE chunk = 0",
      text: "Brexit impact on India Indian perspective",
    },
  ];

  it.each(WRITTEN)("normalizeQueryPlaceholders reads $as in a hybrid_search call as the platform's placeholder", ({ sql, text }) => {
    const out = normalizeQueryPlaceholders(sql);
    expect(out).toContain(`'emb', {{q:"${text}"}}, 50) WHERE chunk = 0`);
    expect(out.startsWith("SELECT url, name FROM hybrid_search('chunks_wikipedia_v5', 'sections', 'Brexit")).toBe(true);
    expect(embedsAQuery(out)).toBe(true);
  });

  it("normalizeQueryPlaceholders unquotes a SQL string, takes either function in any case, and every call in a statement", () => {
    expect(normalizeQueryPlaceholders("SELECT _id FROM vector_search('t','emb', { q : 'India''s response' }, 5)")).toBe(
      "SELECT _id FROM vector_search('t','emb', {{q:\"India's response\"}}, 5)",
    );
    expect(normalizeQueryPlaceholders("SELECT _id FROM HYBRID_SEARCH ('t','b','x','emb', {'q': 'x'}, 5)")).toBe(
      "SELECT _id FROM HYBRID_SEARCH ('t','b','x','emb', {{q:\"x\"}}, 5)",
    );
    expect(
      normalizeQueryPlaceholders("SELECT _id FROM vector_search('t','e', {q: 'a'}, 1) UNION ALL SELECT _id FROM vector_search('t','e', {q: \"b\"}, 1)"),
    ).toBe("SELECT _id FROM vector_search('t','e', {{q:\"a\"}}, 1) UNION ALL SELECT _id FROM vector_search('t','e', {{q:\"b\"}}, 1)");
    // A comment between the name and its parenthesis is whitespace.
    expect(normalizeQueryPlaceholders("SELECT * FROM vector_search /* top 5 */ ('t','e', {q: 'x'}, 5)")).toBe(
      "SELECT * FROM vector_search /* top 5 */ ('t','e', {{q:\"x\"}}, 5)",
    );
  });

  it("normalizeQueryPlaceholders keeps the platform's own form byte for byte, read as the platform reads it", () => {
    for (const sql of [
      "SELECT * FROM vector_search('t','e', {{q:\"a\\b\"}}, 1)",
      "SELECT * FROM vector_search('t','e', {{q:\"the \"best\" one\"}}, 1)",
      // The platform reads the text to the first `"}}`: `12"} monitor` here.
      "SELECT * FROM vector_search('t','emb', {{q:\"12\"} monitor\"}}, 5)",
      "SELECT * FROM vector_search('t','emb', {{q:\"a\" }}b\"}}, 5)",
      // One closing brace short: the platform reads it its own way, not ours.
      "SELECT * FROM vector_search('t','e', {{q:\"x\"}, 1)",
      "SELECT * FROM hybrid_search('t','b','x','e', {{q}}, 5)",
      "SELECT 1",
    ]) {
      expect(normalizeQueryPlaceholders(sql)).toBe(sql);
    }
    // An odd count of quotes in its text does not put what follows out of step.
    expect(
      normalizeQueryPlaceholders("SELECT * FROM vector_search('t','emb', {{q:\"27\" monitor\"}}, 5) UNION ALL SELECT * FROM vector_search('t','emb', {q: \"laptop\"}, 5)"),
    ).toBe("SELECT * FROM vector_search('t','emb', {{q:\"27\" monitor\"}}, 5) UNION ALL SELECT * FROM vector_search('t','emb', {{q:\"laptop\"}}, 5)");
    const later = "SELECT * FROM vector_search('t','emb', {{q:\"27\" monitor\"}}, 5) WHERE title <> 'a \"b' AND body LIKE '%{q: \"x\"}%'";
    expect(normalizeQueryPlaceholders(later)).toBe(later);
  });

  it("normalizeQueryPlaceholders leaves a struct literal alone wherever it is not a vector search's argument", () => {
    for (const sql of [
      // A struct in the select list, and in a function that merely ends in a search function's name.
      "SELECT {q: 'x'} AS s FROM t",
      "SELECT * FROM my_hybrid_search('t', {q: 'x'})",
      // Inside a string, an escape string, an identifier or a comment, nested ones included.
      "SELECT * FROM hybrid_search('t','b','{q: ''x''}','e', {{q:\"x\"}}, 5)",
      "SELECT * FROM hybrid_search('t','c',E'it\\'s {q: \"x\"}', 'emb', {{q}}, 5)",
      "SELECT * FROM hybrid_search('t','b','x','e', /* {q: 'x'} */ {{q:\"x\"}}, 5) -- {q: 'y'}",
      "SELECT * FROM vector_search('t','emb', /* a /* b */ {q: 'x'} */ {{q}}, 5)",
      // A vector search's name inside a comment calls nothing.
      "SELECT * FROM t UNION ALL -- then hybrid_search\n(SELECT {q: 'x'} AS s)",
      // Not a direct argument: inside another call, or another struct, within the search's.
      "SELECT * FROM vector_search('t','e', coalesce({q: 'x'}), 5)",
      "SELECT * FROM vector_search('t','e', {a: {q: 'x'}}, 5)",
    ]) {
      expect(normalizeQueryPlaceholders(sql)).toBe(sql);
    }
    // Quotes the engine reads - a comment's, a backticked name's, an escape
    // string's, a dollar-quoted string's - do not shift what is read as
    // quoted after them.
    for (const before of [
      "-- don't\nSELECT *",
      "SELECT title AS `Brexit's article`",
      "SELECT E'Brexit\\'s impact' AS a",
      "SELECT $$Brexit's impact$$ AS a",
      "SELECT $q$Brexit's {impact$q$ AS a",
    ]) {
      expect(normalizeQueryPlaceholders(`${before} FROM vector_search('t','e', {q: 'x'}, 5)`)).toBe(
        `${before} FROM vector_search('t','e', {{q:"x"}}, 5)`,
      );
    }
    // Inside a dollar-quoted string, a placeholder's spelling is the string's.
    const inside = "SELECT title FROM hybrid_search('t', 'sections', $$about {q: 'x'} syntax$$, 'emb', {{q:\"Brexit\"}}, 5)";
    expect(normalizeQueryPlaceholders(inside)).toBe(inside);
    // A `$` within a name is part of the name, not a dollar quote.
    expect(normalizeQueryPlaceholders("SELECT a$b FROM vector_search('t','e', {q: 'x'}, 5) WHERE c$ = 1")).toBe(
      "SELECT a$b FROM vector_search('t','e', {{q:\"x\"}}, 5) WHERE c$ = 1",
    );
  });

  it("normalizeQueryPlaceholders reads a near spelling whole, so one a brace short leaves no struct open behind it", () => {
    expect(
      normalizeQueryPlaceholders("SELECT _id FROM vector_search('t','e', {{q: 'a'}, 5) UNION ALL SELECT _id FROM vector_search('t','e', {q: 'b'}, 5)"),
    ).toBe("SELECT _id FROM vector_search('t','e', {{q:\"a\"}}, 5) UNION ALL SELECT _id FROM vector_search('t','e', {{q:\"b\"}}, 5)");
    expect(
      normalizeQueryPlaceholders(
        "SELECT _id FROM hybrid_search('t','c','x','e', {{\"q\": \"a\"}, 5) UNION ALL SELECT _id FROM vector_search('t','e', {{\"q\": \"b\"}}, 5)",
      ),
    ).toBe("SELECT _id FROM hybrid_search('t','c','x','e', {{q:\"a\"}}, 5) UNION ALL SELECT _id FROM vector_search('t','e', {{q:\"b\"}}, 5)");
  });

  it("normalizeQueryPlaceholders leaves a near spelling whose text holds a double quote as written, so the top-k check still reads it", () => {
    for (const sql of [
      "SELECT * FROM vector_search('t','e', {q: 'a\"}}b'}, 5)",
      "SELECT path, COUNT(*) AS n FROM hybrid_search('chunks','content','disk','embedding', {q: 'a 3.5\" disk'}, 50) GROUP BY path",
    ]) {
      expect(normalizeQueryPlaceholders(sql)).toBe(sql);
    }
    expect(
      topKAggregateRefusal("sql", normalizeQueryPlaceholders("SELECT path, COUNT(*) AS n FROM hybrid_search('chunks','content','disk','embedding', {q: 'a 3.5\" disk'}, 50) GROUP BY path")),
    ).toMatch(/^sql refused: a GROUP BY over hybrid_search\(\.\.\., 50\)/);
  });

  it("embedsAQuery counts the platform's own placeholder only where a vector search takes it", () => {
    expect(embedsAQuery("SELECT * FROM vector_search('t','e', {{q:\"x\"}}, 5)")).toBe(true);
    expect(embedsAQuery("SELECT * FROM hybrid_search('t','b','x','e', {{q}}, 5)")).toBe(true);
    // After a dollar-quoted string holding an apostrophe too.
    expect(embedsAQuery("SELECT path FROM hybrid_search('chunks', 'content', $$it's$$, 'embedding', {{q:\"Brexit\"}}, 30)")).toBe(true);
    for (const sql of [
      "SELECT path, start_line FROM chunks WHERE content LIKE '%{{q:\"%'",
      "SELECT path FROM chunks WHERE content LIKE '%{{q:\"text\"}}%'",
      "SELECT COUNT(*) AS n FROM chunks -- the {{q:\"...\"}} form",
    ]) {
      expect(embedsAQuery(sql), sql).toBe(false);
    }
  });

  /** A statement far past any a model writes, of many short parenthesized
   * rows and no placeholder, and the most its reading may take: the pass is
   * linear, so this is generous by orders of magnitude (the first version,
   * which re-read the text before every parenthesis, took 3 s on it). */
  const LARGE_ROWS = 20_000;
  const LARGE_READ_MS_MAX = 500;

  it("normalizeQueryPlaceholders reads a large statement in one pass and returns it as written", () => {
    const rows = Array.from({ length: LARGE_ROWS }, (_, i) => `(${i}, 'r${i}')`).join(", ");
    const sql = `SELECT * FROM (VALUES ${rows}) AS v(a, b)`;
    const t0 = performance.now();
    expect(normalizeQueryPlaceholders(sql)).toBe(sql);
    expect(performance.now() - t0).toBeLessThan(LARGE_READ_MS_MAX);
  });
});
