// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// What a server started with a removed setting does (core/moved.ts): one
// that chose what the server served stops it with the setting and its
// replacement in the Infino MCP server, before anything is asked of the
// platform; one that only added to the code index is said in a line and the
// server starts. A server that sets none says nothing, and docs/plugins.md
// carries the same table.
//
// CX_TABLE naming a table that is not the code index is in
// moved-table.test.ts: the variable is read when config.ts loads.

import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { scriptPlatform, start, stop, type Platform } from "./mcp-harness.js";

// Read at module load and at startup, so set before the server is imported.
delete process.env.CX_TABLE;
delete process.env.CX_INDEX_DIR;
process.env.CX_NO_EMBED = "1";

const {
  DATA_SERVER_PACKAGE,
  MOVED_DATABASE_ARGUMENT,
  MOVED_SETTINGS,
  MOVED_TOOLS,
  checkRemovedSettings,
  movedSettingsSet,
  removedNote,
  removedRefusal,
} = await import("../src/core/moved.js");
const { API_KEY_ENV, configureHosted, hostedSettingsFromFlags } = await import("../src/core/config.js");

/** The settings a process's environment alone decides, by what a server
 * started with one does. */
const ENV_SETTINGS = MOVED_SETTINGS.filter((s) => s.name !== "CX_TABLE");
const REFUSED = ENV_SETTINGS.filter((s) => s.startup === "refuse");
const NOTED = ENV_SETTINGS.filter((s) => s.startup === "note");
/** What marks a line as one about a removed setting. */
const isRemoval = (line: string) => line.includes("was removed") || line.includes(DATA_SERVER_PACKAGE);

for (const s of MOVED_SETTINGS) delete process.env[s.name];
afterEach(() => {
  for (const s of MOVED_SETTINGS) delete process.env[s.name];
  vi.restoreAllMocks();
});

describe("the table of what moved", () => {
  it("stops a server for a setting that chose what it served, and only notes one that added to the code index", () => {
    expect(MOVED_SETTINGS.filter((s) => s.startup === "refuse").map((s) => s.name)).toEqual(["CX_TABLE", "CX_LOCAL_DB", "CX_ACCOUNT_DATA", "CX_PLAYBOOK"]);
    expect(NOTED.map((s) => s.name)).toEqual(["CX_READ_ONLY", "CX_WEB_FETCH", "CX_CARD_TIER", "CX_STARTUP_CACHE_SECS"]);
  });

  it("has no replacement for the playbook, the card tier and the startup cache, and leaves memory out", () => {
    expect(MOVED_SETTINGS.filter((s) => s.replacement === null).map((s) => s.name)).toEqual(["CX_CARD_TIER", "CX_PLAYBOOK", "CX_STARTUP_CACHE_SECS"]);
    // Memory stays: its setting is no removed one, and a start with it says nothing.
    expect(MOVED_SETTINGS.map((s) => s.name)).not.toContain("CX_MEMORY");
    const lines: string[] = [];
    checkRemovedSettings({ CX_MEMORY: "1" }, (l) => lines.push(l));
    expect(lines).toEqual([]);
    for (const moved of [...MOVED_SETTINGS, ...MOVED_TOOLS, MOVED_DATABASE_ARGUMENT]) {
      if (moved.replacement !== null) expect(moved.replacement, moved.name).toMatch(/INFINO_|infino_/);
    }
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

describe("a start held to the removed settings", () => {
  it("says nothing, and starts, when none is set", () => {
    const lines: string[] = [];
    checkRemovedSettings({ CX_ROOT: "/repo", CX_INDEX_DIR: "/idx", CX_API_TOOLS: "1", CX_TABLE: "chunks", CX_WEB_FETCH: " " }, (l) => lines.push(l));
    expect(lines).toEqual([]);
    expect(movedSettingsSet({ CX_WEB_FETCH: " " })).toEqual([]);
  });

  it.each(REFUSED)("refuses $name in one paragraph naming it and what replaces it", (setting) => {
    const lines: string[] = [];
    let message = "";
    try {
      checkRemovedSettings({ [setting.name]: "x" }, (l) => lines.push(l));
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toBe(removedRefusal([setting]));
    expect(message).toContain(`will not start with ${setting.name} set`);
    expect(message).toContain(setting.replacement === null ? "It has no replacement." : `(${DATA_SERVER_PACKAGE}): use ${setting.replacement} there.`);
    expect(message).toContain("Unset it to serve this repository's code index.");
    expect(message).not.toContain("\n");
    expect(lines).toEqual([]);
  });

  it.each(NOTED)("says $name in one line and goes on", (setting) => {
    const lines: string[] = [];
    checkRemovedSettings({ [setting.name]: "1" }, (l) => lines.push(l));
    expect(lines).toEqual([removedNote(setting)]);
    expect(lines[0]).toContain(`${setting.name} was removed and is ignored`);
    expect(lines[0]).toContain(setting.replacement === null ? "It has no replacement." : setting.replacement);
    expect(lines[0]).not.toContain("\n");
  });

  it("names every setting that stops it, and notes nothing beside a refusal", () => {
    const lines: string[] = [];
    const env = Object.fromEntries(ENV_SETTINGS.map((s) => [s.name, "1"]));
    expect(() => checkRemovedSettings(env, (l) => lines.push(l))).toThrow(/will not start with CX_LOCAL_DB, CX_ACCOUNT_DATA, CX_PLAYBOOK set\..*Unset them/);
    expect(lines).toEqual([]);
  });
});

describe("the server", () => {
  const platform = () => scriptPlatform({ list_tables: () => [200, []], table_card: () => [404, { error: "no card" }] });
  /** Start a server and list its tools; what it wrote to stderr about a
   * removed setting, its tools, and what it asked the platform. */
  async function started(scripted: Platform, options: { readOnly?: boolean } = {}): Promise<{ notes: string[]; tools: string[] }> {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    const s = await start(scripted, "cx-moved-", options);
    try {
      const { tools } = await s.client.listTools();
      return { notes: lines.filter(isRemoval), tools: tools.map((t) => t.name).sort() };
    } finally {
      await stop(s);
    }
  }

  it("over the code index with no account says nothing of any of it", async () => {
    expect(await started(platform())).toEqual({ notes: [], tools: ["find", "read", "sql"] });
  });

  describe("with an account", () => {
    beforeAll(() => {
      configureHosted(hostedSettingsFromFlags({ db: "http://127.0.0.1:9/repo" }, { [API_KEY_ENV]: "inf_test_key_do_not_log" }));
    });
    afterAll(() => {
      configureHosted(null);
    });

    it("over the code index says nothing of any of it", async () => {
      expect(await started(platform())).toEqual({ notes: [], tools: ["find", "read", "search", "sql"] });
    });

    it.each(REFUSED)("will not start with $name, and asks the platform nothing first", async (setting) => {
      process.env[setting.name] = setting.name === "CX_ACCOUNT_DATA" ? "database" : "/some/where";
      const scripted = platform();
      await expect(start(scripted, "cx-moved-")).rejects.toThrow(removedRefusal([setting]));
      expect(scripted.sent).toEqual([]);
    });

    it.each(NOTED)("starts as code search with $name set, saying so in one line", async (setting) => {
      process.env[setting.name] = setting.name === "CX_CARD_TIER" ? "lean" : "1";
      expect(await started(platform())).toEqual({ notes: [removedNote(setting)], tools: ["find", "read", "search", "sql"] });
    });

    it("starts with CX_MEMORY set and says nothing of it: memory stays", async () => {
      process.env.CX_MEMORY = "1";
      try {
        expect(await started(platform())).toEqual({ notes: [], tools: ["find", "read", "search", "sql"] });
      } finally {
        delete process.env.CX_MEMORY;
      }
    });

    it("treats --read-only, which the HTTP transport still passes, as CX_READ_ONLY", async () => {
      const readOnly = NOTED.find((s) => s.name === "CX_READ_ONLY")!;
      expect(await started(platform(), { readOnly: true })).toEqual({ notes: [removedNote(readOnly)], tools: ["find", "read", "search", "sql"] });
    });
  });
});
