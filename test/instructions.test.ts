// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The one instructions builder over both shapes of index, a code checkout
// and a directory of logs; and the code table's card, read at the enriched
// tier with the lean one where a table has none.

import { describe, expect, it } from "vitest";
import { HostedError } from "../src/core/hosted.js";
import { codeCard, codeInstructions, COUNTS_IN_THE_ANSWER, logIndexInstructions, SWEEP_TO_A_TOOL } from "../src/mcp/server.js";

describe("the one instructions builder over every shape of index", () => {
  const code = codeInstructions("chunks");
  const logs = logIndexInstructions(35, 4903);

  it("lays every shape out the same way: the frame, the tool lines, the sweep, the hits, the closing", () => {
    for (const text of [code, logs]) {
      expect(text).toContain(" Which tool for which question:\n");
      // The sweep sentence ends its line, or carries the batch sentence on it.
      expect(text).toMatch(new RegExp(`${SWEEP_TO_A_TOOL.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}( [^\n]*)?\n`));
      expect(text).toContain(COUNTS_IN_THE_ANSWER);
      expect(text.endsWith(".")).toBe(true);
    }
  });

  it("keeps each shape's own sentences: find first on code and logs", () => {
    expect(code.indexOf("- find -")).toBeLessThan(code.indexOf("- sql -"));
    expect(logs.indexOf("- find -")).toBeLessThan(logs.indexOf("- sql -"));
    expect(logs).toContain("Start with find or sql - a literal, a count, a ranking across the logs. ");
    expect(code).toContain("Hits carry the code: when a hit answers the question, answer from it.");
  });

  it("routes to no ask and no answer tool on any shape", () => {
    for (const text of [code, logs]) {
      expect(text).not.toContain("- ask -");
      expect(text).not.toContain("- answer -");
      expect(text).not.toMatch(/\bask first\b|is ask's|an ask\b/);
    }
  });

  it("names no tool or table that is the Infino MCP server's", () => {
    for (const text of [code, logs]) {
      expect(text).not.toMatch(/describe_columns|join_keys|hydrate|\btables -|other table/);
    }
  });
});

describe("codeCard", () => {
  /** The statuses the card route answers with: no card at that tier, a
   * database still starting, a refused key. */
  const NOT_FOUND = 404;
  const STARTING = 503;
  const UNAUTHORIZED = 401;

  /** A platform holding the given cards, by `<table>:<tier>`, recording what it was asked. */
  const holding = (cards: Record<string, unknown>) => {
    const asked: string[] = [];
    return {
      asked,
      tableCard: async (table: string, tier?: string) => {
        asked.push(`${table}:${tier}`);
        const card = cards[`${table}:${tier ?? "lean"}`];
        if (!card) throw new HostedError("table_card", NOT_FOUND, `no ${tier} card for table ${table}`);
        return card as Record<string, unknown>;
      },
    };
  };

  it("reads the enriched card, and the lean card where a table has no enriched one", async () => {
    const platform = holding({ "t:enriched": { tier: "enriched" }, "u:lean": { tier: "lean" } });
    const heard: string[] = [];
    expect(await codeCard(platform, "t", (l) => heard.push(l))).toEqual({ tier: "enriched" });
    expect(await codeCard(platform, "u", (l) => heard.push(l))).toEqual({ tier: "lean" });
    expect(platform.asked).toEqual(["t:enriched", "u:enriched", "u:lean"]);
    expect(heard).toEqual(["no enriched card for u (table_card: server returned 404: no enriched card for table u); folding in the lean card"]);
  });

  it("rejects where a table has no card at all, after asking the lean tier once", async () => {
    const platform = holding({});
    await expect(codeCard(platform, "t")).rejects.toThrow(/no lean card/);
    expect(platform.asked).toEqual(["t:enriched", "t:lean"]);
  });

  it("reads only a missing card as a reason to try the lean one: a cold start or a refused key is asked once", async () => {
    for (const [status, words] of [[STARTING, "the database is starting"], [UNAUTHORIZED, "invalid API key"]] as const) {
      const asked: string[] = [];
      const platform = {
        tableCard: async (table: string, tier?: string) => {
          asked.push(`${table}:${tier}`);
          throw new HostedError("table_card", status, words);
        },
      };
      await expect(codeCard(platform, "t")).rejects.toThrow(words);
      expect(asked).toEqual(["t:enriched"]);
    }
  });
});
