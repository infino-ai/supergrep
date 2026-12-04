// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// CX_TABLE naming a table that is not the code index is moving to the Infino
// MCP server (core/moved.ts): the server says so once at startup. A file of
// its own because CX_TABLE is read when config.ts loads; moved.test.ts has
// the rest.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scriptPlatform, start, stop } from "./mcp-harness.js";

/** The table the server is started for. */
const TABLE_NAME = "conversations";

// Read at module load and at startup, so set before the server is imported.
process.env.CX_TABLE = TABLE_NAME;
delete process.env.CX_INDEX_DIR;
delete process.env.CX_LOCAL_DB;
process.env.CX_NO_EMBED = "1";

const { API_KEY_ENV, configureHosted, hostedSettingsFromFlags } = await import("../src/core/config.js");

const SCHEMA = [
  { name: "id", nullable: true, type: "utf8" },
  { name: "content", nullable: true, type: "large_utf8" },
];

beforeAll(() => {
  configureHosted(hostedSettingsFromFlags({ db: "http://127.0.0.1:9/agent" }, { [API_KEY_ENV]: "inf_test_key_do_not_log" }));
});
afterAll(() => {
  configureHosted(null);
  delete process.env.CX_TABLE;
});

describe("a server started for a table that is not the code index", () => {
  it("says once that the table moves, with the settings that replace it", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    const platform = () =>
      scriptPlatform({
        list_tables: () => [200, [TABLE_NAME]],
        schema: () => [200, SCHEMA],
        table_card: () => [404, { error: "no card" }],
        hydrate: () => [404, { error: "no load record" }],
      });
    for (let i = 0; i < 2; i++) await stop(await start(platform(), "cx-moved-table-"));
    const notices = lines.filter((l) => l.includes("Infino MCP server"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("CX_TABLE naming a table that is not the code index is moving");
    expect(notices[0]).toContain("INFINO_MCP_URI=https://<host>/<database> with INFINO_API_KEY, and INFINO_MCP_TABLE=<table>");
    expect(notices[0]).toContain("A future release of this package removes it here.");
  });
});
