// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The server over Streamable HTTP: the shape a remote connector adds by
// URL. One listener, a session per client, each session a server of its
// own, offering the code search tools and none that writes (the transport
// still passes `readOnly`, which the server now only remarks on); a request
// naming no session and carrying no initialize is refused without building
// anything; the health path answers the proxy.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { scriptPlatform, type Platform } from "./mcp-harness.js";

delete process.env.CX_TABLE;
delete process.env.CX_SIBLING_TABLES;
process.env.CX_NO_EMBED = "1";
process.env.CX_AUTO_INDEX = "0";
delete process.env.CX_READ_ONLY;

const { API_KEY_ENV, configureHosted, hostedSettingsFromFlags } = await import("../src/core/config.js");
const { serveHttp } = await import("../src/mcp/http.js");
type HttpServed = Awaited<ReturnType<typeof serveHttp>>;

/** The code an unknown session is answered with: the SDK transport's own. */
const SESSION_NOT_FOUND_CODE = -32001;

function platform(): Platform {
  return scriptPlatform({
    list_tables: () => [200, ["chunks"]],
    table_card: (body) => [404, { error: `no lean card for table ${String(body?.table)}` }],
  });
}

async function connect(url: string): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client({ name: "http-test", version: "0" });
  await client.connect(transport);
  return { client, transport };
}

beforeAll(() => {
  configureHosted(hostedSettingsFromFlags({ db: "http://127.0.0.1:9/testdb" }, { [API_KEY_ENV]: "inf_test_key_do_not_log" }));
});

afterAll(() => {
  configureHosted(null);
});

describe("the server over Streamable HTTP, read-only", () => {
  let served: HttpServed;
  let scripted: Platform;
  let url: string;
  beforeAll(async () => {
    scripted = platform();
    served = await serveHttp(undefined, { port: 0, hostedOptions: { fetch: scripted.fetch }, readOnly: true });
    url = `http://${served.host}:${served.port}${served.path}`;
  });
  afterAll(async () => {
    await served.close();
  });

  it("answers the health path and refuses other paths", async () => {
    const health = await fetch(`http://${served.host}:${served.port}/healthz`);
    expect(health.status).toBe(200);
    const other = await fetch(`http://${served.host}:${served.port}/other`);
    expect(other.status).toBe(404);
  });

  it("refuses a request naming no session that is not an initialize, before building anything", async () => {
    const sent = scripted.sent.length;
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(res.status).toBe(400);
    expect(scripted.sent.length).toBe(sent);
    const unknown = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "nope" }, body: "{}" });
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { error: { code: number } }).error.code).toBe(SESSION_NOT_FOUND_CODE);
    expect(served.sessions()).toBe(0);
  });

  it("reads no directory of its machine but the one it was started for, and offers none", async () => {
    const other = mkdtempSync(join(tmpdir(), "cx-http-other-"));
    writeFileSync(join(other, "secret.txt"), "zebracornflower\n");
    const { client, transport } = await connect(url);
    try {
      expect(client.getInstructions()).not.toContain("to target another repository");
      for (const path of [other, join(other, "missing")]) {
        const result = (await client.callTool({ name: "find", arguments: { query: "zebracornflower", path } })) as { content: Array<{ text: string }>; isError?: boolean };
        expect(result.isError, path).toBe(true);
        expect(result.content[0].text, path).toContain("which is not yours");
        expect(result.content[0].text, path).not.toContain("zebracornflower");
      }
      expect(existsSync(join(other, ".infino"))).toBe(false);
    } finally {
      // Closed, not left to the idle sweep: the next test counts sessions.
      await transport.terminateSession();
      await client.close();
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("opens a session per client, and offers the code search tools and nothing that writes", async () => {
    const one = await connect(url);
    const two = await connect(url);
    expect(served.sessions()).toBe(2);
    expect(one.transport.sessionId).toBeDefined();
    expect(one.transport.sessionId).not.toBe(two.transport.sessionId);

    const { tools } = await one.client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["find", "read", "search", "sql"]);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);

    await one.transport.terminateSession();
    expect(served.sessions()).toBe(1);
    await one.client.close();
    await two.client.close();
  });
});
