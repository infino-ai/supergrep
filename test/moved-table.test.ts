// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// CX_TABLE names the code index's table. With a platform, a name the local
// index does not hold is a table of the account's data, which the Infino MCP
// server serves: this server stops rather than start as code search over it.
// The code index under that name, and a server with no platform, start as
// they always did. A file of its own because CX_TABLE is read when config.ts
// loads; moved.test.ts has the other removed settings.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { scriptPlatform, start, stop } from "./mcp-harness.js";

/** The table the server is started for. */
const TABLE_NAME = "conversations";

// Read at module load and at startup, so set before the server is imported.
process.env.CX_TABLE = TABLE_NAME;
delete process.env.CX_INDEX_DIR;
delete process.env.CX_AUTO_INDEX;
process.env.CX_NO_EMBED = "1";
process.env.CX_AUTO_SYNC = "0";

const { API_KEY_ENV, configureHosted, hostedSettingsFromFlags } = await import("../src/core/config.js");
const { removedTableRefusal } = await import("../src/core/moved.js");

const withPlatform = () => configureHosted(hostedSettingsFromFlags({ db: "http://127.0.0.1:9/agent" }, { [API_KEY_ENV]: "inf_test_key_do_not_log" }));
const platform = () => scriptPlatform({ list_tables: () => [200, [TABLE_NAME]], table_card: () => [404, { error: "no card" }] });

afterEach(() => {
  configureHosted(null);
  vi.restoreAllMocks();
});
afterAll(() => {
  delete process.env.CX_TABLE;
  delete process.env.CX_AUTO_SYNC;
});

describe("a server started with CX_TABLE", () => {
  it("will not start over a table of the account that is not the code index, and asks the platform nothing first", async () => {
    withPlatform();
    const scripted = platform();
    const refusal = removedTableRefusal(TABLE_NAME);
    await expect(start(scripted, "cx-moved-table-")).rejects.toThrow(refusal);
    expect(refusal).toContain(`will not start with CX_TABLE=${TABLE_NAME}`);
    expect(refusal).toContain("(@infino-ai/mcp-server): use INFINO_MCP_URI=https://<host>/<database> with INFINO_API_KEY, and INFINO_MCP_TABLE=<table> there.");
    expect(refusal).toContain("Unset CX_TABLE to serve this repository's code index.");
    expect(refusal).not.toContain("\n");
    expect(scripted.sent).toEqual([]);
  });

  it("serves the code index under that name, with no platform and then with one", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    const root = mkdtempSync(join(tmpdir(), "cx-moved-table-root-"));
    try {
      writeFileSync(join(root, "notes.md"), "# Notes\n\nzebracornflower lives here.\n");
      // No platform: the name is the local index's table, built on the first
      // query as it always was.
      const local = await start(scripted(), "", { root });
      const found = (await local.client.callTool({ name: "find", arguments: { query: "zebracornflower" } })) as { content: Array<{ text: string }>; isError?: boolean };
      expect(found.isError, found.content[0].text).toBeFalsy();
      expect(found.content[0].text).toContain("notes.md");
      await local.client.close();
      // With a platform: the local index holds the table, so it is the code
      // index's, and the server starts as code search over it.
      withPlatform();
      const hosted = await start(platform(), "", { root });
      expect((await hosted.client.listTools()).tools.map((t) => t.name).sort()).toEqual(["find", "read", "search", "sql"]);
      await stop(hosted);
      expect(lines.filter((l) => l.includes("will not start") || l.includes("was removed"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

/** A platform nothing is asked of. */
function scripted() {
  return scriptPlatform({});
}
