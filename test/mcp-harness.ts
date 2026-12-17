// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The MCP server end to end on an in-memory transport against a scripted
// platform: what the server test files (chunks-server, rows-server) share.
// Not a test file itself. `start` imports the server at call time rather
// than at load: the server reads its environment when its module loads
// (CX_TABLE is a constant of config.ts), and a static import here would run
// before the test file's own environment lines, which is also why nothing
// of the client's own code is imported at the top of this file.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as arrow from "apache-arrow";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
// A type alone: erased at load, so it reads no environment.
import type { Embedder } from "../src/core/embedder.js";

/** One request the platform saw: the op (`/v1/<op>/...`) and its JSON body -
 * or, for a GET, its query parameters, the only body such a request has -
 * with the method and the path after `/v1/` (the database, and `/uploads`
 * under hydrate), which tell a route the same op's requests apart. A
 * request to another host - a file's PUT to its upload session - is
 * recorded under that host as its op, with the body's byte count. */
export interface Sent {
  op: string;
  body: Record<string, unknown> | undefined;
  method: string;
  path: string;
}

/** What a route is told beside the body; `headers` as the client sent them,
 * a plain object with lowercase names. */
export interface Request {
  method: string;
  path: string;
  headers: Record<string, string>;
  /** The call's abort signal, when the client gave one. */
  signal?: AbortSignal;
}

/** What a route answers: a status, a JSON payload and, optionally, the read
 * tokens the platform metered for it (the default otherwise). */
export type Answer = [number, unknown] | [number, unknown, string];

/** What each route answers, by op - at once, or later, for a test about
 * calls in flight together. A GET route sees the request's query parameters
 * where a POST sees its body, and every route the request: its method, path
 * and headers, and its abort signal, for one that answers nothing until the
 * client gives up on it. */
export type Routes = Record<string, (body: Record<string, unknown> | undefined, request: Request) => Answer | Promise<Answer>>;

/** What an account with the agent routes answers `GET /v1/account/features`. */
export const ACCOUNT_WITH_AGENT_APIS: Answer = [200, { agent_apis: true }];

/** The read tokens a route's answer carries when it names none. */
const DEFAULT_READ_TOKENS = "0.010";

/** What a deployment that builds no knowledge graph answers an expansion
 * with, in the platform's words: a session's first retrieval from a table
 * asks, and no later one does. */
export const NO_GRAPH: Answer = [200, { seeds: 0, connected: [], note: "this deployment builds no knowledge graph (optimizer_settings.graph)" }];

export interface Platform {
  fetch: typeof fetch;
  /** Every request, in order, as it arrived. */
  sent: Sent[];
}

/** The bytes of a request body, whatever it was given as; a stream is
 * drained. */
async function bodyBytes(body: BodyInit | null | undefined): Promise<number> {
  if (body === null || body === undefined) return 0;
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  if (body instanceof ReadableStream) {
    let n = 0;
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) n += chunk.byteLength;
    return n;
  }
  return 0;
}

/** A scripted platform's chunks table as a build or sync writes it: the rows
 * its appends carry (Arrow IPC or the JSON envelope), emptied when the table
 * is dropped or created. `fetch` wraps the scripted platform's to keep them;
 * `files` answers the per-path read a build or sync takes (a statement with
 * `GROUP BY path`), and reads back after it writes, as the platform would. */
export function chunkRows(table: string, platform: Platform) {
  let rows: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const op = url.pathname.split("/v1/")[1]?.split("/")[0];
    const body = init?.body;
    const named = typeof body === "string" ? (JSON.parse(body) as { table_name?: string }).table_name : undefined;
    if ((op === "drop_table" || op === "create_table") && named === table) rows = [];
    if (op === "append" && url.searchParams.get("table") === table) {
      const appended =
        body instanceof Uint8Array
          ? arrow.tableFromIPC(body).toArray().map((r) => (r as { toJSON(): Record<string, unknown> }).toJSON())
          : (JSON.parse(String(body)) as { data: Array<Record<string, unknown>> }).data;
      rows.push(...appended);
    }
    return platform.fetch(input, init);
  };
  const files = () => {
    const byPath = new Map<string, Array<Record<string, unknown>>>();
    for (const r of rows) byPath.set(String(r.path), [...(byPath.get(String(r.path)) ?? []), r]);
    return [...byPath].map(([path, held]) => {
      const hashes = held.map((r) => r.file_hash).filter((h) => h !== null && h !== undefined).map(String);
      const writes = held.map((r) => r.write_id).filter((w) => w !== null && w !== undefined).map(String);
      return {
        path,
        hash: hashes.length > 0 ? [...hashes].sort()[0] : null,
        hashes: new Set(hashes).size,
        unhashed: held.length - hashes.length,
        writes: new Set(writes).size,
        write: writes.length > 0 ? [...writes].sort()[0] : null,
        expected: Math.max(...held.map((r) => Number(r.file_chunks ?? 0))),
        chunks: new Set(held.map((r) => Number(r.start_line))).size,
      };
    });
  };
  return { fetch: fetchImpl, sent: platform.sent, files, paths: () => new Set(rows.map((r) => String(r.path))).size };
}

/** A scripted platform. Anything unscripted - a drop, a create, an append -
 * is answered 500, so it also fails the call that made it. Every request is
 * recorded in `sent`. */
export function scriptPlatform(routes: Routes): Platform {
  const sent: Sent[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const afterPrefix = url.split("/v1/")[1];
    // A host other than the platform's: the op is the host, the path the rest.
    const parsed = new URL(url);
    const op = afterPrefix !== undefined ? afterPrefix.split(/[/?]/)[0] : parsed.host;
    const path = afterPrefix !== undefined ? afterPrefix.split("?")[0] : parsed.pathname;
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : afterPrefix === undefined
        ? { bytes: await bodyBytes(init?.body as BodyInit | null | undefined) }
        : url.includes("?")
        ? Object.fromEntries(parsed.searchParams)
        : undefined;
    sent.push({ op, body, method, path });
    const request: Request = { method, path, headers: (init?.headers ?? {}) as Record<string, string>, ...(init?.signal ? { signal: init.signal } : {}) };
    // The account plane's feature read: a deployment whose account has the
    // agent routes, unless the script says otherwise (`account`).
    const route = routes[op] ?? (path === "account/features" ? () => ACCOUNT_WITH_AGENT_APIS : undefined);
    let [status, payload, readTokens] = (await route?.(body, request)) ?? [500, { error: `unexpected ${op}` }];
    // A `query_sql` that asks for validation is answered as the platform
    // answers it: the rows beside the verdict on them, in one call - the
    // script's own `validate` route judging, with the statement and the
    // check's fields, as it would a posted-back check.
    const check = body?.validate as Record<string, unknown> | undefined;
    if (op === "query_sql" && check && status === 200 && Array.isArray(payload) && routes.validate) {
      const [, verdict] = await routes.validate({ ...check, statement: body?.query, rows: payload }, request);
      payload = { rows: payload, validation: verdict };
    }
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json", "x-infino-read-tokens": readTokens ?? DEFAULT_READ_TOKENS },
    });
  };
  return { fetch: fetchImpl, sent };
}

export interface Started {
  client: Client;
  /** The repository root the server was started for: a fresh temp dir. */
  root: string;
  sent: Sent[];
  /** What the server asked the platform at startup, before any call. */
  startup: string[];
  /** How many times the server read the account's features at startup. */
  features: number;
  /** How long the server took to come up and connect its transport. */
  startupMs: number;
}

/** Start the server for a fresh temp root against `platform`, with a client
 * connected to it. `prefix` names the temp dir; `startupBudgetMs`, when
 * given, is the server's wait on the database's other tables. */
export async function start(
  platform: Platform,
  prefix: string,
  options: { startupBudgetMs?: number; accountData?: "account" | "database" | "table"; localEmbedder?: Embedder } = {},
): Promise<Started> {
  const { serveMcp } = await import("../src/mcp/server.js");
  const root = mkdtempSync(join(tmpdir(), prefix));
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const t0 = performance.now();
  await serveMcp(root, { transport: serverSide, hostedOptions: { fetch: platform.fetch }, ...options });
  const startupMs = performance.now() - t0;
  // The data plane's startup reads: the account plane's feature read is
  // checked on its own (`features`).
  const startup = platform.sent.filter((s) => s.op !== "account").map((s) => s.op);
  const features = platform.sent.filter((s) => s.op === "account").length;
  const client = new Client({ name: "server-test", version: "0" });
  await client.connect(clientSide);
  return { client, root, sent: platform.sent, startup, startupMs, features };
}

export async function stop(started: Started): Promise<void> {
  await started.client.close();
  rmSync(started.root, { recursive: true, force: true });
}

/** A tool's JSON result, or the failure text when it errored, and the ops
 * the platform saw during the call alone. */
export async function call(
  started: Started,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; value: Record<string, unknown> | string; ops: string[] }> {
  const before = started.sent.length;
  const result = (await started.client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text: string }>; isError?: boolean };
  const ops = started.sent.slice(before).map((s) => s.op);
  const text = result.content[0].text;
  return result.isError ? { ok: false, value: text, ops } : { ok: true, value: JSON.parse(text) as Record<string, unknown>, ops };
}
