// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The notices for what is moving to the Infino MCP server (core/moved.ts):
// each setting and tool says so once on stderr, a server that sets none of
// them says nothing new, and docs/plugins.md carries the same table.
//
// CX_TABLE naming a table that is not the code index is in
// moved-table.test.ts: the variable is read when config.ts loads.

import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { scriptPlatform, start, stop } from "./mcp-harness.js";

// Read at module load and at startup, so set before the server is imported.
delete process.env.CX_TABLE;
delete process.env.CX_INDEX_DIR;
delete process.env.CX_LOCAL_DB;
process.env.CX_NO_EMBED = "1";

const {
  DATA_SERVER_PACKAGE,
  MOVED_DATABASE_ARGUMENT,
  MOVED_SETTINGS,
  MOVED_TOOLS,
  movedNotice,
  movedSettingsSet,
  noteMoved,
  noteMovedSettings,
  noteMovedTool,
} = await import("../src/core/moved.js");
const { API_KEY_ENV, configureHosted, hostedSettingsFromFlags } = await import("../src/core/config.js");

/** The settings a process's environment alone decides. */
const ENV_SETTINGS = MOVED_SETTINGS.filter((s) => s.name !== "CX_TABLE");
/** What marks a line as one of these notices. */
const isNotice = (line: string) => line.includes("Infino MCP server") || line.includes("is being removed");

afterEach(() => {
  for (const s of MOVED_SETTINGS) delete process.env[s.name];
  vi.restoreAllMocks();
});

describe("the table of what moves", () => {
  it("names a replacement in the Infino MCP server, or says there is none", () => {
    for (const moved of [...MOVED_SETTINGS, ...MOVED_TOOLS, MOVED_DATABASE_ARGUMENT]) {
      const notice = movedNotice(moved);
      expect(notice).toContain(moved.name);
      if (moved.replacement === null) expect(notice).toContain("with no replacement");
      else {
        expect(notice).toContain(DATA_SERVER_PACKAGE);
        expect(notice).toContain(moved.replacement);
        expect(moved.replacement).toMatch(/INFINO_|infino_/);
      }
      expect(notice).toContain("future release");
    }
  });

  it("has no replacement for the playbook, the card tier and the startup cache, and leaves memory out", () => {
    const removed = MOVED_SETTINGS.filter((s) => s.replacement === null).map((s) => s.name);
    expect(removed).toEqual(["CX_CARD_TIER", "CX_PLAYBOOK", "CX_STARTUP_CACHE_SECS"]);
    // Memory stays: its setting is no moving one, and says nothing.
    expect(MOVED_SETTINGS.map((s) => s.name)).not.toContain("CX_MEMORY");
    const lines: string[] = [];
    noteMovedSettings({ CX_MEMORY: "1" }, (l) => lines.push(l));
    expect(lines).toEqual([]);
  });

  it("is the table docs/plugins.md shows", () => {
    // A row of the page with its code marks taken off: `| name | replacement |`.
    const rows = new Set(
      readFileSync(new URL("../docs/plugins.md", import.meta.url), "utf8")
        .split("\n")
        .map((line) => line.replaceAll("`", "").trim()),
    );
    for (const moved of [...MOVED_SETTINGS, ...MOVED_TOOLS, MOVED_DATABASE_ARGUMENT]) {
      expect(rows, moved.name).toContain(`| ${moved.name} | ${moved.replacement ?? "removed, with no replacement"} |`);
    }
  });
});

describe("a notice per setting, once per process", () => {
  it("says nothing when no moving setting is set", () => {
    const lines: string[] = [];
    noteMovedSettings({ CX_ROOT: "/repo", CX_INDEX_DIR: "/idx", CX_API_TOOLS: "1", CX_TABLE: "chunks" }, (l) => lines.push(l));
    expect(lines).toEqual([]);
    expect(movedSettingsSet({ CX_PLAYBOOK: " " })).toEqual([]);
  });

  it("says each setting that is set, and only the first time", () => {
    const lines: string[] = [];
    const env = Object.fromEntries(ENV_SETTINGS.map((s) => [s.name, "1"]));
    noteMovedSettings(env, (l) => lines.push(l));
    expect(lines).toHaveLength(ENV_SETTINGS.length);
    for (const s of ENV_SETTINGS) expect(lines.filter((l) => l.includes(`${s.name} is `))).toHaveLength(1);
    noteMovedSettings(env, (l) => lines.push(l));
    expect(lines).toHaveLength(ENV_SETTINGS.length);
  });

  it("says a tool once however often it is called, and nothing for a tool that stays", () => {
    const lines: string[] = [];
    for (const name of ["hydrate", "hydrate", "find", "search", "sql", "read", "cite"]) noteMovedTool(name, (l) => lines.push(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("infino_hydrate");
  });

  it("is keyed by what is named, so two things sharing a row are each said", () => {
    const lines: string[] = [];
    noteMoved(MOVED_DATABASE_ARGUMENT, "a", (l) => lines.push(l));
    noteMoved(MOVED_DATABASE_ARGUMENT, "b", (l) => lines.push(l));
    noteMoved(MOVED_DATABASE_ARGUMENT, "a", (l) => lines.push(l));
    expect(lines).toHaveLength(2);
  });
});

describe("the server", () => {
  const platform = () => scriptPlatform({ list_tables: () => [200, []], table_card: () => [404, { error: "no card" }] });
  /** Start a server, list its tools, call each of `calls`, and return what
   * it wrote to stderr that is one of these notices. */
  async function noticesOf(calls: Array<[string, Record<string, unknown>]> = []): Promise<string[]> {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    const s = await start(platform(), "cx-moved-");
    try {
      await s.client.listTools();
      for (const [name, args] of calls) await s.client.callTool({ name, arguments: args });
    } finally {
      await stop(s);
    }
    return lines.filter(isNotice);
  }

  it("over the code index with no account says nothing new", async () => {
    expect(await noticesOf([["find", { query: "nothing" }]])).toEqual([]);
  });

  describe("with an account", () => {
    beforeAll(() => {
      configureHosted(hostedSettingsFromFlags({ db: "http://127.0.0.1:9/repo" }, { [API_KEY_ENV]: "inf_test_key_do_not_log" }));
    });
    afterAll(() => {
      configureHosted(null);
    });

    it("over the code index says nothing new", async () => {
      expect(await noticesOf()).toEqual([]);
    });

    it("says a moving tool on its first call alone, and the database argument once", async () => {
      const notices = await noticesOf([
        ["tables", {}],
        ["tables", {}],
        ["sql", { query: "SELECT 1", database: "other" }],
        ["sql", { query: "SELECT 2", database: "other" }],
      ]);
      expect(notices.filter((l) => l.includes("the tables tool"))).toHaveLength(1);
      expect(notices.filter((l) => l.includes("the database argument"))).toHaveLength(1);
      expect(notices).toHaveLength(2);
    });

    it("says a setting it was started with, once across restarts in one process", async () => {
      // A process that has said nothing yet: the tests above said these.
      vi.resetModules();
      const fresh = await import("../src/core/config.js");
      fresh.configureHosted(fresh.hostedSettingsFromFlags({ db: "http://127.0.0.1:9/repo" }, { [fresh.API_KEY_ENV]: "inf_test_key_do_not_log" }));
      process.env.CX_ACCOUNT_DATA = "database";
      process.env.CX_WEB_FETCH = "1";
      const first = await noticesOf();
      expect(first.filter((l) => l.includes("CX_ACCOUNT_DATA is moving") && l.includes("INFINO_MCP_SCOPE"))).toHaveLength(1);
      expect(first.filter((l) => l.includes("CX_WEB_FETCH is moving") && l.includes("INFINO_MCP_WEB_FETCH=1"))).toHaveLength(1);
      expect(first).toHaveLength(2);
      expect(await noticesOf()).toEqual([]);
    });
  });
});
