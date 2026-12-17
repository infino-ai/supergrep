// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The indexer with a platform database configured: one build writes the local
// index and then the platform table from the same spill (the table lifecycle
// - drop only when present, create with the analyzer and the right vector
// column and indexes - and the append encodings: Arrow IPC waves for client
// vectors, the JSON envelope for a platform-embedded table); the two manifests
// it leaves behind; the platform-side cost in the stats; a platform failure
// that leaves the local index complete; and the incremental sync that applies
// one diff to both tables at once. The local side is a real engine catalog in
// a temp dir; a fake answers every `/v1/<op>/<db>` route on the platform side.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as arrow from "apache-arrow";
import { connect, type Connection } from "@infino-ai/infino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APPEND_BATCH, TABLE } from "../src/core/config.js";
import { HostedDb } from "../src/core/hosted.js";
import {
  BUILD_TABLE,
  SYNC_REASON_PLATFORM_LOADING,
  indexRepo,
  indexRepoStaged,
  syncInProgress,
  syncRepo,
  type IndexOptions,
  type SyncResult,
} from "../src/core/indexer.js";
import { readManifest, readPlatformManifest, writePlatformManifest, type Manifest } from "../src/core/manifest.js";
import { readFileState } from "../src/core/filestate.js";
import type { Embedder } from "../src/core/embedder.js";

/** What a failed sync writes for every path it touched: an entry no file can
 * match, so the next sync re-applies the path whatever the tree did since. */
const UNAPPLIED = { size: -1, mtimeMs: -1, hash: "" };

// --- fixtures -------------------------------------------------------------------------

/** Engine minimum vector width; also what the fake embedder produces. */
const DIM = 16;

/** Plain-text files chunk as fixed 60-line windows stepping 50 lines, so a
 * file of this many lines yields 100 chunks without tree-sitter. */
const LINES_PER_BIG_FILE = 5001;
const CHUNKS_PER_BIG_FILE = 100;

/** Files in the big fixture: enough chunks to cross APPEND_BATCH (512) so the
 * append path runs multi-wave. */
const BIG_FILES = 6;

/** The small fixture: three short text files, one chunk each. */
const SMALL_LINES = 12;

/** Write tokens the fake stamps on every write response. */
const WRITE_TOKENS_PER_CALL = 0.5;

export const KEY = "inf_test_key_do_not_log";
export const TARGET = { baseUrl: "https://api.example.test", database: "cx", apiKey: KEY };

const TEXT_COLUMNS = [
  { name: "path", type: "large_utf8" },
  { name: "start_line", type: "int32" },
  { name: "end_line", type: "int32" },
  { name: "lang", type: "large_utf8" },
  { name: "symbol", type: "large_utf8" },
  { name: "content", type: "large_utf8" },
];

/** The per-file columns every platform row carries beside the text. */
const FILE_COLUMNS = [
  { name: "file_hash", type: "large_utf8" },
  { name: "file_chunks", type: "int32" },
  { name: "write_id", type: "large_utf8" },
];

/** The platform chunks table's columns before its vector column. */
const CHUNK_COLUMNS = [...TEXT_COLUMNS, ...FILE_COLUMNS];
const CHUNK_FIELDS = CHUNK_COLUMNS.map((c) => c.name);

function vectorFor(t: string): number[] {
  const v = new Array<number>(DIM).fill(0.01);
  for (let i = 0; i < t.length; i++) v[i % DIM] += t.charCodeAt(i) / 1000;
  return v;
}

const fakeEmbedder: Embedder = {
  embed: async (texts) => texts.map(vectorFor),
  embedToFloat32: async (texts) => {
    const vectors = new Float32Array(texts.length * DIM);
    texts.forEach((t, i) => vectors.set(vectorFor(t), i * DIM));
    return { vectors, dim: DIM };
  },
  dim: async () => DIM,
  provider: "fake",
  model: "fake-16d",
};

function textFile(name: number, lines: number, marker: string): string {
  return Array.from({ length: lines }, (_, i) => `file ${name} line ${i + 1} ${marker}`).join("\n") + "\n";
}

function writeBigFixture(root: string): void {
  mkdirSync(join(root, "docs"), { recursive: true });
  for (let f = 0; f < BIG_FILES; f++) {
    writeFileSync(join(root, "docs", `big${f}.txt`), textFile(f, LINES_PER_BIG_FILE, `bigmarker${f}`));
  }
}

function writeSmallFixture(root: string): void {
  mkdirSync(join(root, "src"), { recursive: true });
  for (let f = 0; f < 3; f++) {
    writeFileSync(join(root, "src", `small${f}.txt`), textFile(f, SMALL_LINES, `smallmarker${f}`));
  }
}

// --- the fake platform -----------------------------------------------------------------

interface Call {
  op: string;
  url: string;
  method: string;
  headers: Record<string, string>;
  /** A JSON body, parsed. */
  json?: unknown;
  /** An Arrow IPC body, decoded. */
  ipc?: arrow.Table;
}

type Row = Record<string, unknown>;

const STORAGE = "https://storage.example.test";

/** The table a call is about: the `table` query parameter, the body's
 * `table_name`, or the table a statement reads. */
function tableOf(call: Call): string | undefined {
  const named = new URL(call.url).searchParams.get("table");
  if (named) return named;
  const json = call.json as { table_name?: string; query?: string } | undefined;
  return json?.table_name ?? json?.query?.match(/FROM (\w+)/)?.[1];
}

/** Whether a call reads what the platform table holds rather than writing or
 * recounting it: the build row's calls, and the per-path read a build or sync
 * diffs against. */
const isStateCall = (call: Call): boolean => {
  if (tableOf(call) === BUILD_TABLE) return true;
  const query = (call.json as { query?: string } | undefined)?.query ?? "";
  return call.op === "query_sql" && (query.includes("GROUP BY path") || /^SELECT COUNT\(DISTINCT path\) AS f FROM/.test(query));
};

/** The ops of the calls that write or recount the chunks table, and the listings. */
const chunkOps = (calls: Call[]): string[] => calls.filter((c) => !isStateCall(c)).map((c) => c.op);

/** The append calls into the chunks table. */
const chunkAppends = (calls: Call[]): Call[] => calls.filter((c) => c.op === "append" && tableOf(c) === TABLE);

/** The chunks table's rows, read back per path as PLATFORM_FILES_SQL does. */
function filesOf(rows: Row[]): Row[] {
  const byPath = new Map<string, Row[]>();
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
      chunks: new Set(held.map((r) => r.start_line)).size,
    };
  });
}

/** A platform database with one table registry and a row mirror of the chunks
 * table (path, lang, first line and the per-file columns - enough to answer
 * the sync's recount and the per-path read), and the build row, driven by
 * op. Every write response carries a write-tokens header. `failOn` makes one
 * op answer 500, to see what a platform failure leaves behind. Loads from
 * this machine's disk are answered too: an upload opens one session per file on STORAGE, whose
 * `PUT` keeps the bytes; a submitted load takes the rows of the last upload
 * into the mirror (all of them for `replace`, added for `append`); and a
 * load's record reports `loadState`. The schema names the platform's
 * embedding `emb`. `holdNext` stops the next write of an op to the chunks
 * table until it is released, to interleave two runs; `shortRead` makes the
 * per-path read leave one path out; `loadDropsFileColumns` makes a load keep
 * its rows without their per-file columns. */
export function fakePlatform(tables: string[] = [], failOn?: string, loadState = "succeeded", databaseExists = true, passages = 1) {
  const calls: Call[] = [];
  let failing = failOn;
  let registered = databaseExists;
  const live = new Set(tables);
  let rows: Row[] = [];
  /** The build row's table, while it is there. */
  let build: Row[] = [];
  /** The chunks table's columns, as created: a statement naming a per-file
   * column the table lacks answers 400, as the platform's schema check does. */
  let chunkColumns: string[] = [...CHUNK_FIELDS];
  let uploaded = "";
  const loads: Row[] = [];
  let held: { op: string; arrived: () => void; gate: Promise<void> } | undefined;
  let short = false;
  let loadDrops = false;
  const mirror = (r: Row): Row => ({
    path: String(r.path),
    lang: String(r.lang),
    start_line: Number(r.start_line),
    file_hash: r.file_hash ?? null,
    file_chunks: r.file_chunks ?? null,
    write_id: r.write_id ?? null,
  });

  const respond = (value: unknown, write = false): Response =>
    new Response(JSON.stringify(value), {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...(write ? { "x-infino-write-tokens": String(WRITE_TOKENS_PER_CALL) } : {}),
      },
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith(STORAGE)) {
      uploaded = await new Response(init?.body as BodyInit).text();
      calls.push({ op: "storage", url, method: init?.method ?? "PUT", headers: {} });
      return new Response(null, { status: 200 });
    }
    const op = url.split("/v1/")[1].split(/[/?]/)[0];
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const call: Call = { op, url, method: init?.method ?? "GET", headers };
    const body = init?.body;
    if (typeof body === "string") call.json = JSON.parse(body);
    else if (body instanceof Uint8Array) call.ipc = arrow.tableFromIPC(body);
    calls.push(call);
    if (held && op === held.op && tableOf(call) === TABLE && !isStateCall(call)) {
      const hold = held;
      held = undefined;
      hold.arrived();
      await hold.gate;
    }
    // A failing op fails the chunks table's writes and recounts, not the reads
    // of what the table holds that come before them.
    if (op === failing && !isStateCall(call)) return new Response("the platform declined", { status: 500 });
    if (!registered && op !== "databases") {
      return new Response(JSON.stringify({ error: `database '${TARGET.database}' does not exist` }), { status: 404 });
    }

    switch (op) {
      case "list_tables":
        return respond([...live]);
      case "drop_table": {
        const name = (call.json as { table_name: string }).table_name;
        live.delete(name);
        if (name === BUILD_TABLE) build = [];
        else rows = [];
        return respond({}, true);
      }
      case "create_table": {
        const name = (call.json as { table_name: string }).table_name;
        live.add(name);
        if (name === BUILD_TABLE) build = [];
        else {
          rows = [];
          chunkColumns = createBody(call).schema.map((c) => String(c.name));
        }
        return respond({}, true);
      }
      case "append": {
        if (tableOf(call) === BUILD_TABLE) {
          build.push(...(call.json as { data: Row[] }).data);
          return respond({}, true);
        }
        const appended: Row[] = call.ipc ? call.ipc.toArray().map((r) => mirror(r as Row)) : (call.json as { data: Row[] }).data.map(mirror);
        rows.push(...appended);
        return respond({}, true);
      }
      case "delete": {
        const predicate = new URL(url).searchParams.get("predicate") ?? "";
        const gone = new Set([...predicate.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'")));
        const before = rows.length;
        rows = rows.filter((r) => !gone.has(String(r.path)));
        const n = before - rows.length;
        return respond({ matched: n, n_tombstoned: n, n_not_found: 0 }, true);
      }
      case "databases":
        registered = true;
        return respond({ name: TARGET.database }, true);
      case "hydrate": {
        if (new URL(url).pathname.endsWith("/uploads")) {
          const files = (call.json as { files: Array<{ name: string }> }).files;
          return respond({ upload: "u1", prefix: "_source/u1/", files: files.map((f, i) => ({ name: f.name, url: `${STORAGE}/u1/${i}` })) }, true);
        }
        if (call.method === "GET") {
          // The record names its request's source, as the platform's does.
          const source = (loads.at(-1) as { source?: unknown } | undefined)?.source;
          return respond({ job: `hydrate/${TARGET.database}/${TABLE}`, state: loadState, ...(source ? { request: { source } } : {}), ...(loadState === "failed" ? { error: "the load failed" } : {}) });
        }
        if (call.method === "DELETE") {
          // An ended load's record is cleared; with none, there is nothing to clear.
          return loads.length > 0 ? new Response(null, { status: 200 }) : new Response(JSON.stringify({ error: "no job" }), { status: 404 });
        }
        const load = call.json as { table: string; if_exists?: string };
        loads.push(load as unknown as Row);
        live.add(load.table);
        for (const line of uploaded.split("\n")) {
          if (line === "") continue;
          const r = JSON.parse(line) as Row;
          // The platform may cut a chunk into passages: a row each, all with
          // the chunk's path and first line.
          const row = loadDrops ? { ...r, file_hash: null, file_chunks: null, write_id: null } : r;
          for (let i = 0; i < passages; i++) rows.push(mirror(row));
        }
        return respond({ job: `hydrate/${load.table}`, state: "pending" }, true);
      }
      case "schema":
        return respond([...chunkColumns.filter((c) => c !== "embedding").map((name) => ({ name, type: "large_utf8" })), { name: "emb", type: "embedding", source: ["content"] }]);
      case "table_card":
        return new Response("no card yet", { status: 404 });
      case "vector_search":
        return respond([]);
      case "query_sql": {
        const sql = (call.json as { query: string }).query;
        if (tableOf(call) === BUILD_TABLE) return respond(build);
        const missing = ["file_hash", "file_chunks", "write_id"].find((c) => sql.includes(c) && !chunkColumns.includes(c));
        if (missing) return new Response(JSON.stringify({ error: `Schema error: No field named ${missing}.` }), { status: 400 });
        if (sql.includes("GROUP BY path")) return respond(short ? filesOf(rows).slice(1) : filesOf(rows));
        // COUNT(DISTINCT path || ':' || start_line) counts chunks, COUNT(*) rows.
        const byChunk = sql.includes("COUNT(DISTINCT path ||");
        const counted = byChunk ? [...new Map(rows.map((r) => [`${r.path}:${r.start_line}`, r])).values()] : rows;
        if (sql.includes("GROUP BY lang")) {
          const byLang = new Map<string, number>();
          for (const r of counted) byLang.set(String(r.lang), (byLang.get(String(r.lang)) ?? 0) + 1);
          return respond([...byLang].map(([lang, n]) => ({ lang, n })));
        }
        return respond([{ n: counted.length, f: new Set(rows.map((r) => r.path)).size }]);
      }
      default:
        return new Response(`unexpected op ${op}`, { status: 400 });
    }
  };

  return {
    fetch: fetchImpl,
    calls,
    /** The ops of the calls that write or recount the chunks table (see chunkOps). */
    ops: () => chunkOps(calls),
    /** Every op, the build row's and the per-path reads included. */
    allOps: () => calls.map((c) => c.op),
    rows: () => rows,
    /** The build row's table, while it is there. */
    build: () => build,
    /** Drop the build row, as a load that stopped (or is under way) leaves it. */
    forgetBuild: () => {
      live.delete(BUILD_TABLE);
      build = [];
    },
    /** Turn the chunks table into one loaded before rows carried per-file columns. */
    olderTable: () => {
      chunkColumns = [...TEXT_COLUMNS.map((c) => c.name), "embedding"];
      for (const r of rows) for (const c of FILE_COLUMNS) delete r[c.name];
    },
    /** The loads submitted, in order. */
    loads,
    /** The bytes of the last upload. */
    uploaded: () => uploaded,
    db: () => new HostedDb(TARGET, { fetch: fetchImpl }),
    /** Stop the next write of `op` to the chunks table, once it has been sent,
     * until `release`; `reached` settles when it arrives. */
    holdNext: (op: string) => {
      let arrived!: () => void;
      let release!: () => void;
      const reached = new Promise<void>((r) => (arrived = r));
      const gate = new Promise<void>((r) => (release = r));
      held = { op, arrived, gate };
      return { reached, release };
    },
    /** Make the per-path read leave a path out. */
    shortRead: () => {
      short = true;
    },
    /** Make every load from now on keep its rows without their per-file columns. */
    loadDropsFileColumns: () => {
      loadDrops = true;
    },
    /** Make `op` answer 500 from now on, as `failOn` does; none answers again. */
    failWith: (op?: string) => {
      failing = op;
    },
  };
}

const createBody = (call: Call) => call.json as { table_name: string; schema: Row[]; indexes: Row };

/** The indexer's own files in the index dir - the manifests, the file state
 * and any spills - beside the engine catalog's table directories. */
const indexDirFiles = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") || f.startsWith("spill.")).sort() : [];

/** The paths the local chunks table holds, sorted. */
const localPaths = (db: Connection): string[] =>
  (db.querySql(`SELECT DISTINCT path FROM ${TABLE} ORDER BY path`) as Array<{ path: string }>).map((r) => r.path);

const localRowCount = (db: Connection): number => Number((db.querySql(`SELECT COUNT(*) AS n FROM ${TABLE}`) as Array<{ n: unknown }>)[0].n);

// --- fixture directories -----------------------------------------------------------------

let root: string;
let dir: string;
let db: Connection;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cx-both-index-"));
  dir = join(root, ".infino");
  db = connect(dir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  delete process.env.CX_LOAD_JOB_MIN_CHUNKS;
});

// --- the build -------------------------------------------------------------------------------

describe("a build with a platform database (client vectors)", () => {
  it("keeps the local index lexical (keyword-only), and fills the platform table's vectors from the same spill", async () => {
    writeBigFixture(root);
    const platform = fakePlatform([TABLE, "other"]);
    const phases: string[] = [];
    const stats = await indexRepo({
      root,
      db,
      hosted: platform.db(),
      indexDirPath: dir,
      embedder: fakeEmbedder,
      embedProvider: "local",
      onPhase: (p) => phases.push(p),
    });

    expect(stats.files).toBe(BIG_FILES);
    expect(stats.chunks).toBe(BIG_FILES * CHUNKS_PER_BIG_FILE);
    expect(stats.chunks).toBeGreaterThan(APPEND_BATCH);
    // The local table never gains a vector column any more (owner,
    // 2026-09-09): "vectors" only ever describes the platform's copy.
    expect(stats.vectors).toBe("none");
    expect(stats.embedMs).toBeGreaterThanOrEqual(0);
    expect(stats.embedError).toBeUndefined();
    expect(stats.hostedError).toBeUndefined();
    // No "commit-vectors" phase any more: the embed step feeds the platform
    // load directly, with nothing local to swap in afterward.
    expect(phases).toEqual(["scan", "chunk", "commit-text", "embed", "load"]);

    // The local index holds every chunk.
    expect(localRowCount(db)).toBe(stats.chunks);
    expect(localPaths(db)).toEqual(Array.from({ length: BIG_FILES }, (_, f) => `docs/big${f}.txt`));

    // The platform lifecycle: the existing table goes, one create, one append per wave.
    const waves = Math.ceil(stats.chunks / APPEND_BATCH);
    expect(platform.ops()).toEqual(["list_tables", "drop_table", "create_table", ...Array<string>(waves).fill("append")]);
    for (const call of platform.calls) expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(platform.calls[1].json).toEqual({ table_name: TABLE, purge: true });

    const created = createBody(platform.calls[2]);
    expect(created.table_name).toBe(TABLE);
    expect(created.schema).toEqual([...CHUNK_COLUMNS, { name: "embedding", type: "vector", dim: DIM }]);
    expect(created.indexes).toEqual({
      fts: [{ column: "content", analyzer: "ascii_lower" }],
      vector: [{ column: "embedding", metric: "cosine" }],
    });

    // Every wave is an Arrow IPC stream with the table's schema; the first is
    // a full batch and the rows add up to the chunk count - the same rows the
    // local table got.
    const appends = chunkAppends(platform.calls);
    expect(appends).toHaveLength(waves);
    for (const a of appends) {
      expect(a.headers["content-type"]).toBe("application/vnd.apache.arrow.stream");
      expect(a.url).toBe(`https://api.example.test/v1/append/cx?table=${TABLE}`);
      const fields = a.ipc!.schema.fields;
      expect(fields.map((f) => f.name)).toEqual([...CHUNK_FIELDS, "embedding"]);
      expect((fields[fields.length - 1].type as arrow.FixedSizeList).listSize).toBe(DIM);
    }
    expect(appends[0].ipc!.numRows).toBe(APPEND_BATCH);
    expect(appends.reduce((n, a) => n + a.ipc!.numRows, 0)).toBe(stats.chunks);
    expect(platform.rows()).toHaveLength(stats.chunks);
    const first = appends[0].ipc!.get(0)!;
    expect(String(first.path)).toBe("docs/big0.txt");
    expect(Number(first.start_line)).toBe(1);
    expect(String(first.content)).toContain("bigmarker0");
    const vector = Array.from((first.embedding as arrow.Vector).toArray() as Float32Array);
    expect(vector).toHaveLength(DIM);
    expect(vector.some((x) => x !== 0)).toBe(true);

    // The platform-side cost: one meter per write, appends counted.
    expect(stats.hosted).toBeDefined();
    // The build row: one more create and append, after the chunks.
    expect(stats.hosted!.appendCalls).toBe(waves + 1);
    expect(stats.hosted!.writeTokens).toBeCloseTo(WRITE_TOKENS_PER_CALL * (4 + waves));
    expect(platform.allOps().slice(-2)).toEqual(["create_table", "append"]);
    expect(platform.build()).toHaveLength(1);
    expect(stats.hosted!.loadWallMs).toBeGreaterThanOrEqual(0);

    // Two manifests: the local one describes the local index (engine default
    // analyzer), the platform one the table (the analyzer sent), both the same
    // rows; the file state is shared; no spills are left.
    const local = readManifest(dir)!;
    expect(local.origin).toBeUndefined();
    expect(local.analyzer).toBe("standard");
    expect(local.vectors).toBe("none");
    expect(local.embedder).toBeUndefined();
    expect(local.chunks).toBe(stats.chunks);
    const remote = readPlatformManifest(dir)!;
    expect(remote.origin).toBe("hosted");
    expect(remote.analyzer).toBe("ascii_lower");
    expect(remote.vectors).toBe("ready");
    expect(remote.embedder).toEqual({ provider: "fake", model: "fake-16d", dim: DIM });
    expect(remote.chunks).toBe(stats.chunks);
    expect(remote.files).toBe(BIG_FILES);
    expect(remote.languages).toEqual({ txt: stats.chunks });
    expect(Object.keys(readFileState(dir)!.files).sort()).toEqual(
      Array.from({ length: BIG_FILES }, (_, f) => `docs/big${f}.txt`).sort(),
    );
    expect(indexDirFiles(dir)).toEqual(["codecontext.json", "filestate.json", "platform.json"]);
  });

  it("does not drop a table that is not there", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform([]);
    await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(platform.ops()).toEqual(["list_tables", "create_table", "append"]);
  });

  it("a first build into a database the account does not have yet registers it, then builds", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform([], undefined, "succeeded", false);
    const stats = await indexRepo({ root, db, hosted: platform.db(), registerDatabase: true, indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(stats.hostedError).toBeUndefined();
    expect(platform.ops()).toEqual(["list_tables", "databases", "list_tables", "create_table", "append"]);
  });

  it("a build into a database --db named that the platform does not have fails its load and registers nothing", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform([], undefined, "succeeded", false);
    const stats = await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(stats.hostedError).toBeDefined();
    expect(platform.ops()).toEqual(["list_tables"]);
  });

  it("names the analyzer it was given to the platform and records it in the platform manifest only", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local", analyzer: "standard" });
    const created = createBody(platform.calls.find((c) => c.op === "create_table")!);
    expect(created.indexes).toEqual({
      fts: [{ column: "content", analyzer: "standard" }],
      vector: [{ column: "embedding", metric: "cosine" }],
    });
    expect(readPlatformManifest(dir)!.analyzer).toBe("standard");
    // The local index took the engine's analyzer, whatever was given for the
    // platform: on the pinned engine that is `standard`, the one it has.
    expect(readManifest(dir)!.analyzer).toBe("standard");
  });

  it("indexes an empty tree to an empty, complete table on both sides", async () => {
    // One binary file: walked and fingerprinted, zero chunks.
    writeFileSync(join(root, "blob.txt"), Buffer.from([0, 1, 2, 0, 3]));
    const platform = fakePlatform();
    const stats = await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(stats.chunks).toBe(0);
    expect(stats.vectors).toBe("none"); // local; only the platform's copy embeds
    expect(stats.hosted!.appendCalls).toBe(1); // the build row's
    expect(localRowCount(db)).toBe(0);
    const created = createBody(platform.calls.find((c) => c.op === "create_table")!);
    expect(created.schema[created.schema.length - 1]).toEqual({ name: "embedding", type: "vector", dim: DIM });
    expect(platform.ops()).toEqual(["list_tables", "create_table"]);
  });

  it("reports keyword-live before the platform load, with a provisional platform manifest until the load lands", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    const run = await indexRepoStaged({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(run.text.vectors).toBe("none"); // local; the local table never gets one
    expect(run.text.hosted).toBeUndefined();
    expect(platform.calls).toHaveLength(0); // nothing on the wire yet
    // The provisional platform manifest says a load is under way: a sync in
    // this window waits on it, reading "in progress", never "rebuild".
    const provisional = readPlatformManifest(dir)!;
    expect(provisional.vectors).toBe("building");
    expect(provisional.analyzer).toBe("ascii_lower");
    const waiting = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(waiting.action).toBe("rebuild-required");
    expect(syncInProgress(waiting)).toBe(true);
    expect(platform.calls).toHaveLength(0); // the sync made no platform call either
    const final = await run.completion;
    expect(final.vectors).toBe("none"); // local; the platform manifest below is the one that goes "ready"
    expect(final.hosted!.appendCalls).toBe(2); // one wave, and the build row
    expect(readPlatformManifest(dir)!.vectors).toBe("ready");
  });

  it("keeps the analyzer the table has when a rebuild or sync names none", async () => {
    writeSmallFixture(root);
    const first = fakePlatform();
    await indexRepo({ root, db, hosted: first.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local", analyzer: "standard" });
    expect(readPlatformManifest(dir)!.analyzer).toBe("standard");
    // A sync with no analyzer asks for nothing: no rebuild, the record stands.
    const synced = await syncRepo({ root, db, hosted: first.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(synced.action).toBe("noop");
    expect(readPlatformManifest(dir)!.analyzer).toBe("standard");
    // A rebuild with no analyzer recreates the table with the one it had.
    const second = fakePlatform([TABLE]);
    await indexRepo({ root, db, hosted: second.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    const created = createBody(second.calls.find((c) => c.op === "create_table")!);
    expect(created.indexes).toMatchObject({ fts: [{ column: "content", analyzer: "standard" }] });
    expect(readPlatformManifest(dir)!.analyzer).toBe("standard");
    // Only an explicit, differing request changes it.
    const changed = await syncRepo({ root, db, hosted: second.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local", analyzer: "ascii_lower" });
    expect((changed as { reason: string }).reason).toMatch(/analyzer changed \(platform table: standard, current: ascii_lower\)/);
  });
});

describe("a build with a platform database (the platform embeds)", () => {
  it("declares an embedding column the platform fills and loads the chunks into it by one load job; the local index stays keyword-only regardless of an embedder passed in", async () => {
    process.env.CX_LOAD_JOB_MIN_CHUNKS = "1"; // a build this small loads by one job only with the threshold below it
    writeSmallFixture(root);
    const platform = fakePlatform([TABLE]);
    const phases: string[] = [];
    const stats = await indexRepo({
      root,
      db,
      hosted: platform.db(),
      indexDirPath: dir,
      embedder: fakeEmbedder,
      embedProvider: "platform",
      onPhase: (p) => phases.push(p),
    });
    // No "commit-vectors" phase: the local table never gains a vector column.
    expect(phases).toEqual(["scan", "chunk", "commit-text", "embed", "load"]);
    expect(stats.vectors).toBe("none");
    expect(stats.embedMs).toBeGreaterThanOrEqual(0);

    const created = createBody(platform.calls.find((c) => c.op === "create_table")!);
    expect(created.schema).toEqual([...CHUNK_COLUMNS, { name: "embedding", type: "embedding", source: ["content"] }]);
    // The platform indexes an embedding column by itself; a vector entry for
    // it would be a 400.
    expect(created.indexes).toEqual({ fts: [{ column: "content", analyzer: "ascii_lower" }] });

    // A build's chunks go in one load job from this machine's disk, appended to
    // the table just created (which keeps its columns and indexes); no append.
    expect(chunkAppends(platform.calls)).toHaveLength(0);
    const ops = platform.ops();
    expect(ops.indexOf("create_table")).toBeLessThan(ops.indexOf("storage"));
    expect(platform.loads).toHaveLength(1);
    expect(platform.loads[0]).toMatchObject({ table: TABLE, format: "ndjson", if_exists: "append" });
    const data = platform.uploaded().trim().split("\n").map((l) => JSON.parse(l) as Row);
    expect(data).toHaveLength(stats.chunks);
    for (const row of data) {
      expect(Object.keys(row).sort()).toEqual([...CHUNK_FIELDS].sort());
      expect(row).not.toHaveProperty("embedding");
    }
    expect(stats.hosted!.appendCalls).toBe(1); // the build row's

    // The local manifest never records an embedder any more - only the
    // platform's, since only the platform's copy ever gets vectors.
    expect(readManifest(dir)!.embedder).toBeUndefined();
    const remote = readPlatformManifest(dir)!;
    expect(remote.vectors).toBe("ready");
    expect(remote.embedder).toEqual({ provider: "platform", model: "server-side" });
  });

  it("appends a build of fewer chunks than the load-job threshold, and loads one of at least that many", async () => {
    writeSmallFixture(root);
    const small = fakePlatform();
    const stats = await indexRepo({ root, db, hosted: small.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "platform" });
    expect(small.ops()).toContain("append");
    expect(small.loads).toHaveLength(0);

    process.env.CX_LOAD_JOB_MIN_CHUNKS = String(stats.chunks);
    const root2 = mkdtempSync(join(tmpdir(), "cx-both-index-"));
    const dir2 = join(root2, ".infino");
    writeSmallFixture(root2);
    const big = fakePlatform();
    try {
      await indexRepo({ root: root2, db: connect(dir2), hosted: big.db(), indexDirPath: dir2, embedder: fakeEmbedder, embedProvider: "platform" });
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
    expect(big.ops()).not.toContain("append");
    expect(big.loads).toHaveLength(1);
    expect(big.rows()).toHaveLength(stats.chunks);
  });

  it("is the default provider", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder });
    const created = createBody(platform.calls.find((c) => c.op === "create_table")!);
    expect(created.schema.at(-1)).toEqual({ name: "embedding", type: "embedding", source: ["content"] });
  });
});

describe("a build with a platform database (keyword only)", () => {
  it("creates a text-only table with the FTS index and appends IPC when there is no embedder and the provider is local", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    const stats = await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "local" });
    expect(stats.vectors).toBe("none");
    const created = createBody(platform.calls.find((c) => c.op === "create_table")!);
    expect(created.schema).toEqual(CHUNK_COLUMNS);
    expect(created.indexes).toEqual({ fts: [{ column: "content", analyzer: "ascii_lower" }] });
    const append = chunkAppends(platform.calls)[0];
    expect(append.headers["content-type"]).toBe("application/vnd.apache.arrow.stream");
    expect(append.ipc!.schema.fields.map((f) => f.name)).toEqual(CHUNK_FIELDS);
    expect(readManifest(dir)!.vectors).toBe("none");
    const remote = readPlatformManifest(dir)!;
    expect(remote.vectors).toBe("none");
    expect(remote.embedder).toBeUndefined();
  });
});

describe("failures during a build", () => {
  it("an embed failure leaves the keyword index live locally and loads a keyword-only platform table", async () => {
    writeSmallFixture(root);
    const broken: Embedder = {
      ...fakeEmbedder,
      embedToFloat32: async () => {
        throw new Error("model download failed");
      },
    };
    const platform = fakePlatform([TABLE]);
    const stats = await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: broken, embedProvider: "local" });
    expect(stats.vectors).toBe("none");
    expect(stats.embedError).toBe("model download failed");
    expect(stats.hostedError).toBeUndefined();
    expect(localRowCount(db)).toBe(3);
    const created = createBody(platform.calls.find((c) => c.op === "create_table")!);
    expect(created.schema).toEqual(CHUNK_COLUMNS);
    expect(indexDirFiles(dir).filter((f) => f.startsWith("spill."))).toEqual([]);
  });

  it("a platform failure is recorded, never thrown: the local index is complete and the platform manifest is not written", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform([], "create_table");
    const stats = await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder });
    expect(stats.vectors).toBe("none"); // local; never affected by the platform's failure
    expect(stats.hosted).toBeUndefined();
    expect(stats.hostedError).toMatch(/create_table: server returned 500/);
    expect(localRowCount(db)).toBe(3);
    expect(readManifest(dir)!.vectors).toBe("none");
    expect(readPlatformManifest(dir)).toBeUndefined();
    expect(indexDirFiles(dir).filter((f) => f.startsWith("spill."))).toEqual([]);
  });

  it("a rebuild whose platform load fails forgets the earlier load, so the next sync asks for a build instead of trusting a stale record", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder });
    expect(readPlatformManifest(dir)!.vectors).toBe("ready");
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));

    // The rebuild's append fails: the table on the platform is empty (created,
    // never filled) while the file state describes the new tree.
    const failing = fakePlatform([TABLE], "append");
    const stats = await indexRepo({ root, db, hosted: failing.db(), indexDirPath: dir, embedder: fakeEmbedder });
    expect(stats.hostedError).toMatch(/append: server returned 500/);
    expect(readPlatformManifest(dir)).toBeUndefined();

    // Not "up to date": the table has no record here, a build reloads it.
    const outcome = await syncRepo({ root, db, hosted: failing.db(), indexDirPath: dir, embedder: fakeEmbedder });
    expect(outcome.action).toBe("rebuild-required");
    expect((outcome as { reason: string }).reason).toMatch(/no record of the platform table/);
  });
});

// --- the sync -------------------------------------------------------------------------------

describe("a sync with a platform database", () => {
  const build = async (platform: ReturnType<typeof fakePlatform>, extra: Partial<IndexOptions> = {}) => {
    writeSmallFixture(root);
    return indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local", ...extra });
  };

  it("applies one diff to both tables: a path-predicate delete plus an append wave on the platform, the same locally, then recounts both", async () => {
    const platform = fakePlatform();
    const stats = await build(platform);
    const beforeCalls = platform.calls.length;

    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    writeFileSync(join(root, "src", "added.txt"), textFile(9, SMALL_LINES, "addedmarker"));
    unlinkSync(join(root, "src", "small2.txt"));

    const outcome = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })) as SyncResult;
    expect(outcome.action).toBe("synced");
    expect(outcome.filesAdded).toBe(1);
    expect(outcome.filesChanged).toBe(1);
    expect(outcome.filesDeleted).toBe(1);

    const ops = chunkOps(platform.calls.slice(beforeCalls));
    expect(ops).toEqual(["list_tables", "delete", "append", "query_sql", "query_sql"]);
    // The stale rows of the changed, added and deleted paths go in one
    // predicate (a re-run of an interrupted sync stays idempotent).
    const del = platform.calls.slice(beforeCalls).find((c) => c.op === "delete")!;
    const url = new URL(del.url);
    expect(url.searchParams.get("table")).toBe(TABLE);
    expect(url.searchParams.get("predicate")).toBe("path IN ('src/added.txt','src/small0.txt','src/small2.txt')");
    // Two rows were live for those paths locally (added.txt had none).
    expect(outcome.chunksRemoved).toBe(2);
    // The fresh chunks ride one IPC wave, embedded once, at the table's width.
    const append = chunkAppends(platform.calls.slice(beforeCalls))[0];
    expect(append.headers["content-type"]).toBe("application/vnd.apache.arrow.stream");
    expect(append.ipc!.numRows).toBe(outcome.chunksAdded);
    expect(outcome.chunksAdded).toBe(2);
    expect((append.ipc!.schema.fields.at(-1)!.type as arrow.FixedSizeList).listSize).toBe(DIM);

    // Both tables hold the same paths afterwards.
    const expected = ["src/added.txt", "src/small0.txt", "src/small1.txt"];
    expect(localPaths(db)).toEqual(expected);
    expect(platform.rows().map((r) => r.path).sort()).toEqual(expected);
    expect(Object.keys(readFileState(dir)!.files).sort()).toEqual(expected);

    // Totals come from each side's own count and land in its manifest.
    expect(outcome.chunks).toBe(stats.chunks - 2 + 2);
    expect(outcome.files).toBe(3);
    expect(outcome.vectors).toBe("none"); // local; only the platform's copy embeds
    expect(outcome.hosted).toMatchObject({ appendCalls: 1 });
    expect(outcome.hosted!.writeTokens).toBeCloseTo(WRITE_TOKENS_PER_CALL * 2);
    expect(readManifest(dir)!.chunks).toBe(outcome.chunks);
    const remote = readPlatformManifest(dir)!;
    expect(remote.chunks).toBe(outcome.chunks);
    expect(remote.files).toBe(3);
    expect(remote.origin).toBe("hosted");
  });

  it("no-ops on an unchanged tree with reads only: the listing, the build row and what the table holds", async () => {
    const platform = fakePlatform();
    await build(platform);
    const beforeCalls = platform.calls.length;
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(outcome.action).toBe("noop");
    expect(chunkOps(platform.calls.slice(beforeCalls))).toEqual(["list_tables"]);
    expect(platform.calls.slice(beforeCalls).map((c) => c.op)).toEqual(["list_tables", "query_sql", "query_sql", "query_sql"]);
  });

  it("asks for a build when this machine has no record of the platform table", async () => {
    const platform = fakePlatform();
    await build(platform);
    unlinkSync(join(dir, "platform.json"));
    const beforeCalls = platform.calls.length;
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(outcome.action).toBe("rebuild-required");
    expect((outcome as { reason: string }).reason).toMatch(/no record of the platform table/);
    expect(platform.calls).toHaveLength(beforeCalls);
  });

  it("asks for a build when the platform table has gone", async () => {
    const platform = fakePlatform();
    await build(platform);
    // Dropped by someone else: the registry no longer lists it.
    const other = fakePlatform([]);
    const outcome = await syncRepo({ root, db, hosted: other.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(outcome.action).toBe("rebuild-required");
    expect((outcome as { reason: string }).reason).toMatch(/no chunks table on the platform database/);
  });

  it("asks for a build when the local index has no prior state, whatever the platform side says", async () => {
    const platform = fakePlatform();
    await build(platform);
    unlinkSync(join(dir, "codecontext.json"));
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(outcome.action).toBe("rebuild-required");
    expect((outcome as { reason: string }).reason).toBe("no prior index state");
  });

  it("syncs a platform-embedded table with JSON rows while embedding the local rows", async () => {
    const platform = fakePlatform();
    await build(platform, { embedProvider: "platform" });
    writeFileSync(join(root, "src", "small1.txt"), textFile(1, SMALL_LINES, "changedmarker"));
    const beforeCalls = platform.calls.length;
    const phases: string[] = [];
    const outcome = (await syncRepo({
      root,
      db,
      hosted: platform.db(),
      indexDirPath: dir,
      embedder: fakeEmbedder,
      embedProvider: "platform",
      onPhase: (p) => phases.push(p),
    })) as SyncResult;
    expect(outcome.action).toBe("synced");
    // The platform embeds server-side under this provider, so nothing here
    // ever needs a client-side embed: not for the local table (never has
    // vectors), and not for the platform's (its own model fills the column).
    expect(phases).not.toContain("embed");
    const append = chunkAppends(platform.calls.slice(beforeCalls))[0];
    expect(append.headers["content-type"]).toBe("application/json");
    const { data } = append.json as { data: Row[] };
    expect(data).toHaveLength(1);
    expect(data[0]).not.toHaveProperty("embedding");
    expect(outcome.vectors).toBe("none");
    expect(localRowCount(db)).toBe(3);
  });

  it("asks for a build when the platform table's vector provider changed since it was loaded", async () => {
    const platform = fakePlatform();
    await build(platform, { embedProvider: "platform" });
    const back = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(back.action).toBe("rebuild-required");
    expect((back as { reason: string }).reason).toMatch(/embedder changed \(platform table: platform, current: fake-16d\)/);

    const local = fakePlatform();
    await build(local);
    const forth = await syncRepo({ root, db, hosted: local.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "platform" });
    expect(forth.action).toBe("rebuild-required");
    expect((forth as { reason: string }).reason).toMatch(/embedder changed \(platform table: fake-16d, current: platform\)/);
  });

  it("asks for a build when the analyzer requested differs from the platform table's", async () => {
    const platform = fakePlatform();
    await build(platform);
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local", analyzer: "standard" });
    expect(outcome.action).toBe("rebuild-required");
    expect((outcome as { reason: string }).reason).toMatch(/analyzer changed \(platform table: ascii_lower, current: standard\)/);
  });

  it("a platform failure mid-apply throws, marks the touched paths unapplied, and the next sync re-applies the diff to both", async () => {
    const platform = fakePlatform();
    await build(platform);
    const before = readFileState(dir)!.files["src/small0.txt"];
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));

    // The same database, answering 500 to the append this time.
    platform.failWith("append");
    await expect(
      syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" }),
    ).rejects.toThrow(/append: server returned 500/);
    platform.failWith();
    // The local side did apply (the two run together); the record says the
    // touched path is not applied, neither the old fingerprint nor the new.
    expect(localRowCount(db)).toBe(3);
    const state = readFileState(dir)!;
    expect(state.files["src/small0.txt"]).toEqual(UNAPPLIED);
    expect(state.files["src/small0.txt"]).not.toEqual(before);
    expect(state.files["src/small1.txt"]).toEqual(readFileState(dir)!.files["src/small1.txt"]); // untouched paths keep their entries

    const beforeCalls = platform.calls.length;
    const retry = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })) as SyncResult;
    expect(retry.action).toBe("synced");
    expect(retry.filesChanged).toBe(1);
    expect(chunkOps(platform.calls.slice(beforeCalls))).toEqual(["list_tables", "delete", "append", "query_sql", "query_sql"]);
    expect(localRowCount(db)).toBe(3);
    expect(localPaths(db)).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
    expect(readFileState(dir)!.files["src/small0.txt"]).not.toEqual(UNAPPLIED);
  });

  it("re-applies a touched path even when the tree moved back before the retry", async () => {
    const platform = fakePlatform();
    await build(platform);
    const original = textFile(0, SMALL_LINES, "smallmarker0");
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    platform.failWith("append");
    await expect(syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })).rejects.toThrow(/500/);
    platform.failWith();
    // The local table now holds the changed rows; the platform holds none
    // for the path. Reverting the file to its original bytes would read as
    // "unchanged" against the old fingerprint - the unapplied mark prevents
    // that, and both tables end up with the original rows.
    writeFileSync(join(root, "src", "small0.txt"), original);
    const retry = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })) as SyncResult;
    expect(retry.action).toBe("synced");
    expect(retry.filesChanged).toBe(1);
    const rows = db.querySql(`SELECT content FROM ${TABLE} WHERE path = 'src/small0.txt'`) as Array<{ content: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toContain("smallmarker0");
    expect(rows[0].content).not.toContain("changedmarker");
  });

  it("a local failure while the platform apply is in flight lets it settle, throws, and marks the paths unapplied", async () => {
    const platform = fakePlatform();
    await build(platform);
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    // An engine that answers the prerequisites but fails to open the table.
    const broken = {
      listTables: () => db.listTables(),
      openTable: () => {
        throw new Error("engine down");
      },
      querySql: (sql: string) => db.querySql(sql),
    } as unknown as Connection;
    const beforeCalls = platform.calls.length;
    await expect(syncRepo({ root, db: broken, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })).rejects.toThrow(/engine down/);
    // The platform apply ran to the end (no rejection left dangling) and the
    // path is marked for the next sync, which re-applies it to both.
    expect(chunkOps(platform.calls.slice(beforeCalls))).toEqual(["list_tables", "delete", "append"]);
    expect(readFileState(dir)!.files["src/small0.txt"]).toEqual(UNAPPLIED);
    const retry = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })) as SyncResult;
    expect(retry.action).toBe("synced");
    expect(retry.filesChanged).toBe(1);
    expect(localPaths(db)).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
  });

  it("a recount failure after both applies leaves the sync unrecorded, and the next sync re-applies and recounts", async () => {
    const platform = fakePlatform();
    await build(platform);
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    const beforeFail = platform.calls.length;
    platform.failWith("query_sql");
    await expect(syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })).rejects.toThrow(/query_sql: server returned 500/);
    platform.failWith();
    expect(chunkOps(platform.calls.slice(beforeFail))).toEqual(["list_tables", "delete", "append", "query_sql", "query_sql"]);
    expect(readFileState(dir)!.files["src/small0.txt"]).toEqual(UNAPPLIED);
    const retry = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })) as SyncResult;
    expect(retry.action).toBe("synced");
    expect(readPlatformManifest(dir)!.indexedAt).toBe(readManifest(dir)!.indexedAt);
  });

  it("asks for a build when the local index was written without the database since the table was loaded", async () => {
    const platform = fakePlatform();
    await build(platform);
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    // A sync without --db: the local index moves, the platform table does not.
    const localOnly = await syncRepo({ root, db, indexDirPath: dir, embedder: fakeEmbedder });
    expect(localOnly.action).toBe("synced");
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(outcome.action).toBe("rebuild-required");
    expect((outcome as { reason: string }).reason).toMatch(/written without --db/);
    // The build brings the table back to the local index's rows.
    await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(platform.rows().map((r) => r.path).sort()).toEqual(localPaths(db));
    const again = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(again.action).toBe("noop");
  });

  it("waits, without a platform call, while another build's load is under way", async () => {
    const platform = fakePlatform();
    await build(platform);
    writePlatformManifest(dir, { ...readPlatformManifest(dir)!, vectors: "building" });
    const beforeCalls = platform.calls.length;
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(outcome).toEqual({ action: "rebuild-required", reason: SYNC_REASON_PLATFORM_LOADING });
    expect(syncInProgress(outcome)).toBe(true);
    expect(platform.calls).toHaveLength(beforeCalls);
  });

  it("loads a sync of at least the load-job threshold's chunks after its deletes, and appends a smaller one", async () => {
    const platform = fakePlatform();
    await build(platform, { embedProvider: "platform" });
    writeFileSync(join(root, "src", "small1.txt"), textFile(1, SMALL_LINES, "changedmarker"));
    process.env.CX_LOAD_JOB_MIN_CHUNKS = "1";
    const before = platform.calls.length;
    const outcome = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "platform" })) as SyncResult;
    expect(outcome.action).toBe("synced");
    const ops = platform.calls.slice(before).map((c) => c.op);
    expect(ops).not.toContain("append");
    expect(ops.indexOf("delete")).toBeLessThan(ops.indexOf("storage"));
    expect(platform.loads.at(-1)).toMatchObject({ table: TABLE, if_exists: "append" });

    delete process.env.CX_LOAD_JOB_MIN_CHUNKS;
    writeFileSync(join(root, "src", "small1.txt"), textFile(1, SMALL_LINES, "changedagain"));
    const loadsBefore = platform.loads.length;
    const mark = platform.calls.length;
    await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "platform" });
    expect(platform.calls.slice(mark).map((c) => c.op)).toContain("append");
    expect(platform.loads).toHaveLength(loadsBefore);
  });
});

describe("a sync without a platform database", () => {
  it("is the local sync alone, and a platform manifest lying around changes nothing", async () => {
    writeSmallFixture(root);
    await indexRepo({ root, db, indexDirPath: dir, embedder: fakeEmbedder });
    expect(readPlatformManifest(dir)).toBeUndefined();
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    const outcome = (await syncRepo({ root, db, indexDirPath: dir, embedder: fakeEmbedder })) as SyncResult;
    expect(outcome.action).toBe("synced");
    expect(outcome.hosted).toBeUndefined();
    expect(localRowCount(db)).toBe(3);
    const manifest: Manifest = readManifest(dir)!;
    expect(manifest.chunks).toBe(3);
  });
});

// --- what the platform table holds ------------------------------------------------------

describe("a build or sync against what the platform table holds", () => {
  /** Another machine's index of the same tree: its own index directory and engine catalog. */
  let other: string;
  beforeEach(() => {
    other = mkdtempSync(join(tmpdir(), "cx-other-index-"));
  });
  afterEach(() => {
    rmSync(other, { recursive: true, force: true });
  });
  const elsewhere = () => ({ indexDir: join(other, ".infino"), conn: connect(join(other, ".infino")) });
  const opts = (platform: ReturnType<typeof fakePlatform>, at: { indexDir: string; conn: Connection } = { indexDir: dir, conn: db }): IndexOptions => ({
    root,
    db: at.conn,
    hosted: platform.db(),
    indexDirPath: at.indexDir,
    embedProvider: "platform",
  });
  const platformPaths = (platform: ReturnType<typeof fakePlatform>): string[] => [...new Set(platform.rows().map((r) => String(r.path)))].sort();
  const rowsOf = (platform: ReturnType<typeof fakePlatform>, path: string) => platform.rows().filter((r) => r.path === path);

  it("every row carries its file's hash, its file's chunk count and the build's write", async () => {
    writeBigFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    const state = readFileState(dir)!;
    const writes = new Set(platform.rows().map((r) => r.write_id));
    expect(writes.size).toBe(1);
    for (const row of platform.rows()) {
      expect(row.file_hash).toBe(state.files[String(row.path)].hash);
      expect(row.file_chunks).toBe(CHUNKS_PER_BIG_FILE);
    }
    expect(JSON.parse(String(platform.build()[0].manifest))).toMatchObject({ table: TABLE, origin: "hosted", vectors: "ready" });
  });

  it("a build on a machine with no index of its own applies only the paths that differ from the table", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    writeFileSync(join(root, "src", "small1.txt"), textFile(1, SMALL_LINES, "changedmarker"));
    writeFileSync(join(root, "src", "small3.txt"), textFile(3, SMALL_LINES, "addedmarker"));
    rmSync(join(root, "src", "small2.txt"));
    const before = platform.calls.length;
    const b = elsewhere();
    const stats = await indexRepo(opts(platform, b));
    expect(stats.hostedError).toBeUndefined();
    const ops = chunkOps(platform.calls.slice(before));
    expect(ops).not.toContain("drop_table");
    expect(ops).not.toContain("create_table");
    expect(ops).toContain("delete");
    // small1 changed, small3 came, small2 went: three files, two chunks.
    expect(stats.hosted!.diffApplied).toEqual({ files: 3, chunks: 2 });
    expect(platformPaths(platform)).toEqual(["src/small0.txt", "src/small1.txt", "src/small3.txt"]);
    const state = readFileState(b.indexDir)!;
    for (const path of ["src/small1.txt", "src/small3.txt"]) {
      expect(rowsOf(platform, path).map((r) => r.file_hash)).toEqual([state.files[path].hash]);
    }
    const remote = readPlatformManifest(b.indexDir)!;
    expect(remote.vectors).toBe("ready");
    expect(remote.chunks).toBe(3);
    expect(remote.files).toBe(3);
  });

  it("a build elsewhere of an unchanged tree only reads, and a sync there after it has nothing to do", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    const before = platform.calls.length;
    const b = elsewhere();
    const stats = await indexRepo(opts(platform, b));
    expect(stats.hosted!.diffApplied).toEqual({ files: 0, chunks: 0 });
    expect(platform.calls.slice(before).every((c) => ["list_tables", "query_sql"].includes(c.op))).toBe(true);
    const synced = await syncRepo(opts(platform, b));
    expect(synced.action).toBe("noop");
  });

  it("cx index --full reloads the table even when it fits", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    const before = platform.calls.length;
    const b = elsewhere();
    const stats = await indexRepo({ ...opts(platform, b), reloadPlatform: true });
    expect(stats.hosted!.diffApplied).toBeUndefined();
    expect(platform.calls.slice(before).filter((c) => c.op === "drop_table").map(tableOf)).toEqual([BUILD_TABLE, TABLE]);
    expect(chunkOps(platform.calls.slice(before))).toContain("create_table");
    expect(platform.build()).toHaveLength(1);
  });

  it("a build that asks for another analyzer than the table's reloads it", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo({ ...opts(platform), analyzer: "standard" });
    const b = elsewhere();
    const stats = await indexRepo({ ...opts(platform, b), analyzer: "ascii_lower" });
    expect(stats.hosted!.diffApplied).toBeUndefined();
    const created = platform.calls.filter((c) => c.op === "create_table" && tableOf(c) === TABLE).map(createBody);
    expect(created.at(-1)!.indexes).toMatchObject({ fts: [{ column: "content", analyzer: "ascii_lower" }] });
  });

  it("a table loaded before rows carried per-file columns is not synced over, and a build reloads it", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    platform.olderTable();
    const synced = await syncRepo(opts(platform));
    expect(synced.action).toBe("rebuild-required");
    expect((synced as { reason: string }).reason).toMatch(/per-file columns/);
    const stats = await indexRepo(opts(platform, elsewhere()));
    expect(stats.hosted!.diffApplied).toBeUndefined();
    expect(platform.rows().every((r) => typeof r.file_hash === "string")).toBe(true);
  });

  it("a table with no build row is not synced over: its load stopped, or is under way", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    platform.forgetBuild();
    const before = platform.calls.length;
    const synced = await syncRepo(opts(platform));
    expect(synced.action).toBe("rebuild-required");
    expect((synced as { reason: string }).reason).toMatch(/no build row/);
    expect(platform.calls.slice(before).map((c) => c.op)).toEqual(["list_tables"]);
  });

  it("a path two runs wrote at once is re-applied by the next sync, though no file changed", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    platform.rows().push(...rowsOf(platform, "src/small0.txt").map((r) => ({ ...r, write_id: "another-run" })));
    const synced = (await syncRepo(opts(platform))) as SyncResult;
    expect(synced.action).toBe("synced");
    expect(synced.filesAdded + synced.filesChanged).toBe(1);
    const rows = rowsOf(platform, "src/small0.txt");
    expect(rows).toHaveLength(1);
    expect(rows[0].write_id).not.toBe("another-run");
    expect((await syncRepo(opts(platform))).action).toBe("noop");
  });

  it("a file a stopped run left part of is re-applied whole by the next sync", async () => {
    writeBigFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    const kept = platform.rows().filter((r) => !(r.path === "docs/big0.txt" && Number(r.start_line) > 1000));
    platform.rows().splice(0, platform.rows().length, ...kept);
    expect(rowsOf(platform, "docs/big0.txt").length).toBeLessThan(CHUNKS_PER_BIG_FILE);
    const synced = (await syncRepo(opts(platform))) as SyncResult;
    expect(synced.action).toBe("synced");
    expect(synced.chunksAdded).toBe(CHUNKS_PER_BIG_FILE);
    expect(rowsOf(platform, "docs/big0.txt")).toHaveLength(CHUNKS_PER_BIG_FILE);
    expect(localRowCount(db)).toBe(BIG_FILES * CHUNKS_PER_BIG_FILE);
  });

  it("rows the platform lost, and rows that carry no file hash, are re-applied by the next sync", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    const kept = platform.rows().filter((r) => r.path !== "src/small1.txt");
    platform.rows().splice(0, platform.rows().length, ...kept);
    for (const r of rowsOf(platform, "src/small2.txt")) r.file_hash = null;
    const synced = (await syncRepo(opts(platform))) as SyncResult;
    expect(synced.action).toBe("synced");
    expect(synced.filesAdded + synced.filesChanged).toBe(2);
    expect(platformPaths(platform)).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
    expect(platform.rows().every((r) => typeof r.file_hash === "string")).toBe(true);
    expect(localRowCount(db)).toBe(3);
  });

  it("a duplicated content whose carrier a stopped sync marked is re-applied under the copy that carries it now", async () => {
    // a.txt and z.txt hold X; a.txt (shallowest) carries it.
    mkdirSync(join(root, "deep"), { recursive: true });
    const x = textFile(7, SMALL_LINES, "duplicatedmarker");
    writeFileSync(join(root, "a.txt"), x);
    writeFileSync(join(root, "deep", "z.txt"), x);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    expect(platformPaths(platform)).toEqual(["a.txt"]);
    // a.txt changes to Y and the sync's append fails: a.txt's X rows are gone,
    // and this machine marks it unapplied.
    writeFileSync(join(root, "a.txt"), textFile(8, SMALL_LINES, "changedmarker"));
    const failing = fakePlatform([TABLE, BUILD_TABLE], "append");
    // The failing fake starts empty: give it the table as the build left it.
    failing.rows().push(...platform.rows());
    failing.build().push(...platform.build());
    await expect(syncRepo(opts(failing))).rejects.toThrow();
    // The next sync, against the table the failed one left: X must live on under deep/z.txt.
    failing.failWith();
    const synced = (await syncRepo(opts(failing))) as SyncResult;
    expect(synced.action).toBe("synced");
    expect(platformPaths(failing)).toEqual(["a.txt", "deep/z.txt"]);
    expect(rowsOf(failing, "deep/z.txt")[0].file_hash).toBe(readFileState(dir)!.files["deep/z.txt"].hash);
  });

  it("of two runs that write one path at once, the one that finishes second fails, and the next sync re-applies the path", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    // Run A, a sync here, stops between its delete and its append.
    const hold = platform.holdNext("append");
    const a = syncRepo(opts(platform));
    await hold.reached;
    // Run B, a build elsewhere, runs whole meanwhile: the path A deleted is not held.
    const stats = await indexRepo(opts(platform, elsewhere()));
    expect(stats.hostedError).toBeUndefined();
    expect(stats.hosted!.diffApplied).toEqual({ files: 1, chunks: 1 });
    hold.release();
    await expect(a).rejects.toThrow(/as written/);
    expect(new Set(rowsOf(platform, "src/small0.txt").map((r) => r.write_id)).size).toBe(2);
    const synced = (await syncRepo(opts(platform))) as SyncResult;
    expect(synced.action).toBe("synced");
    expect(synced.filesAdded + synced.filesChanged).toBe(1);
    expect(rowsOf(platform, "src/small0.txt")).toHaveLength(1);
    expect((await syncRepo(opts(platform))).action).toBe("noop");
  });

  it("a per-path read that answers fewer paths than the table holds stops a sync and a build before either writes", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo(opts(platform));
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    platform.shortRead();
    const before = platform.calls.length;
    await expect(syncRepo(opts(platform))).rejects.toThrow(/answered 2 of the 3 paths/);
    const stats = await indexRepo(opts(platform, elsewhere()));
    expect(stats.hostedError).toMatch(/answered 2 of the 3 paths/);
    const writes = ["delete", "append", "drop_table", "create_table", "hydrate", "storage"];
    expect(platform.calls.slice(before).filter((c) => writes.includes(c.op))).toEqual([]);
  });

  it("a table whose load cut its chunks into passages syncs a change, and then has nothing to do", async () => {
    process.env.CX_LOAD_JOB_MIN_CHUNKS = "1"; // every write by one load job, which cuts each chunk in two
    writeSmallFixture(root);
    const platform = fakePlatform([], undefined, "succeeded", true, 2);
    const stats = await indexRepo(opts(platform));
    expect(stats.hostedError).toBeUndefined();
    expect(platform.rows()).toHaveLength(6);
    expect((await syncRepo(opts(platform))).action).toBe("noop");
    writeFileSync(join(root, "src", "small1.txt"), textFile(1, SMALL_LINES, "changedmarker"));
    const synced = (await syncRepo(opts(platform))) as SyncResult;
    expect(synced.action).toBe("synced");
    expect(synced.filesChanged).toBe(1);
    expect(rowsOf(platform, "src/small1.txt")).toHaveLength(2);
    expect((await syncRepo(opts(platform))).action).toBe("noop");
  });

  it("a load that keeps the rows but not their per-file columns fails the build and every sync that loads, rather than re-applying them each time", async () => {
    process.env.CX_LOAD_JOB_MIN_CHUNKS = "1";
    writeSmallFixture(root);
    const lossy = fakePlatform();
    lossy.loadDropsFileColumns();
    const stats = await indexRepo(opts(lossy));
    expect(stats.hostedError).toMatch(/3 of the 3 paths it wrote are not/);
    // Left without a build row: no sync writes over the table, and the next build reloads it.
    expect(lossy.build()).toHaveLength(0);

    const platform = fakePlatform();
    expect((await indexRepo(opts(platform))).hostedError).toBeUndefined();
    platform.loadDropsFileColumns();
    writeFileSync(join(root, "src", "small1.txt"), textFile(1, SMALL_LINES, "changedmarker"));
    await expect(syncRepo(opts(platform))).rejects.toThrow(/1 of the 1 paths it wrote are not/);
    await expect(syncRepo(opts(platform))).rejects.toThrow(/1 of the 1 paths it wrote are not/);
  });
});
