// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The tools each consumer of the code index is offered, pinned. A consumer is
// a set of settings from docs/plugins.md; a tool that reaches one of them
// unannounced is what this file exists to catch. Adding a tool changes a list
// here on purpose, in the same change, and docs/plugins.md with it.
//
// The tools over an account's data are the Infino MCP server's and none is
// offered here, whatever the settings (test/moved.test.ts has the settings
// that once chose them).

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { scriptPlatform, start, stop } from "./mcp-harness.js";

// Read at module load and at startup, so set before the server is imported.
delete process.env.CX_TABLE;
delete process.env.CX_INDEX_DIR;
process.env.CX_NO_EMBED = "1";
// The switch a consumer sets: each test sets its own, none leaks in.
delete process.env.CX_API_TOOLS;

const { API_KEY_ENV, configureHosted, hostedSettingsFromFlags } = await import("../src/core/config.js");

/** The platform a server with an account starts against: the repository's
 * own database, empty, and no card for anything. */
const platform = () =>
  scriptPlatform({
    list_tables: () => [200, []],
    table_card: () => [404, { error: "no card" }],
  });

async function toolsOf(): Promise<string[]> {
  const s = await start(platform(), "cx-consumer-");
  try {
    const { tools } = await s.client.listTools();
    return tools.map((t) => t.name).sort();
  } finally {
    await stop(s);
  }
}

afterEach(() => {
  delete process.env.CX_API_TOOLS;
});

describe("SuperGrep, local: the code index and no account", () => {
  it("offers code search alone", async () => {
    expect(await toolsOf()).toEqual(["find", "read", "sql"]);
  });

  it("offers no cite without an account, whatever CX_API_TOOLS says", async () => {
    process.env.CX_API_TOOLS = "1";
    expect(await toolsOf()).toEqual(["find", "read", "sql"]);
  });
});

describe("SuperGrep, with an account: the code index in both places", () => {
  beforeAll(() => {
    configureHosted(hostedSettingsFromFlags({ db: "http://127.0.0.1:9/repo" }, { [API_KEY_ENV]: "inf_test_key_do_not_log" }));
  });
  afterAll(() => {
    configureHosted(null);
  });

  const CODE = ["find", "read", "search", "sql"];

  it("offers code search, and nothing over the account's data", async () => {
    expect(await toolsOf()).toEqual(CODE);
  });

  it("with CX_API_TOOLS, the citation pass as a tool", async () => {
    process.env.CX_API_TOOLS = "1";
    expect(await toolsOf()).toEqual(["cite", ...CODE]);
  });
});
