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

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as arrow from "apache-arrow";
import { connect, type Connection } from "@infino-ai/infino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APPEND_BATCH, TABLE } from "../src/core/config.js";
import { HostedDb } from "../src/core/hosted.js";
import {
  RECORD_BUILD_TABLE,
  RECORD_FILES_TABLE,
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

const TEXT_FIELDS = TEXT_COLUMNS.map((c) => c.name);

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

const RECORD_TABLES = [RECORD_FILES_TABLE, RECORD_BUILD_TABLE];

/** The table a call is about: the `table` query parameter, the body's
 * `table_name`, or the table a statement reads. */
function tableOf(call: Call): string | undefined {
  const named = new URL(call.url).searchParams.get("table");
  if (named) return named;
  const json = call.json as { table_name?: string; query?: string } | undefined;
  return json?.table_name ?? json?.query?.match(/FROM (\w+)/)?.[1];
}

/** Whether a call reads or writes the platform's record of the chunks table. */
const isRecordCall = (call: Call): boolean => RECORD_TABLES.includes(tableOf(call) ?? "");

/** The ops of the calls about the chunks table (and the listings), in order. */
const chunkOps = (calls: Call[]): string[] => calls.filter((c) => !isRecordCall(c)).map((c) => c.op);

/** The append calls into the chunks table. */
const chunkAppends = (calls: Call[]): Call[] => calls.filter((c) => c.op === "append" && tableOf(c) === TABLE);
/** A platform database with one table registry and a row mirror of the chunks
 * table (path and lang only - enough to answer the sync's recount), driven by
 * op. Every write response carries a write-tokens header. `failOn` makes one
 * op answer 500, to see what a platform failure leaves behind. Loads from
 * this machine's disk are answered too: an upload opens one session per file on STORAGE, whose
 * `PUT` keeps the bytes; a submitted load takes the rows of the last upload
 * into the mirror (all of them for `replace`, added for `append`); and a
 * load's record reports `loadState`. The schema names the platform's
 * embedding `emb`. */
export function fakePlatform(tables: string[] = [], failOn?: string, loadState = "succeeded", databaseExists = true, passages = 1) {
  const calls: Call[] = [];
  let registered = databaseExists;
  const live = new Set(tables);
  let rows: Row[] = [];
  /** The record tables' rows, by table. */
  const record = new Map<string, Row[]>();
  /** The record tables' columns, by table, as created: a read, write or
   * delete naming another answers 400, as the platform's schema check does. */
  const recordColumns = new Map<string, string[]>();
  const missingColumn = (table: string, named: string[]): Response | undefined => {
    const columns = recordColumns.get(table);
    const missing = columns && named.find((n) => !columns.includes(n));
    return !columns || missing === undefined
      ? undefined
      : new Response(JSON.stringify({ error: `Schema error: No field named ${missing}. Valid fields are ${columns.map((c) => `${table}.${c}`).join(", ")}.` }), { status: 400 });
  };
  /** The record columns a statement or predicate names, outside its quoted values. */
  const namedColumns = (text: string): string[] => {
    const bare = text.replace(/'(?:[^']|'')*'/g, "''");
    return ["path", "hash", "writer", "manifest"].filter((c) => new RegExp(`\\b${c}\\b`).test(bare));
  };
  let uploaded = "";
  const loads: Row[] = [];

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
    if (op === failOn) return new Response("the platform declined", { status: 500 });
    if (!registered && op !== "databases") {
      return new Response(JSON.stringify({ error: `database '${TARGET.database}' does not exist` }), { status: 404 });
    }

    switch (op) {
      case "list_tables":
        return respond([...live]);
      case "drop_table": {
        const name = (call.json as { table_name: string }).table_name;
        live.delete(name);
        if (RECORD_TABLES.includes(name)) record.delete(name);
        else rows = [];
        return respond({}, true);
      }
      case "create_table": {
        const name = (call.json as { table_name: string }).table_name;
        live.add(name);
        if (RECORD_TABLES.includes(name)) {
          record.set(name, []);
          recordColumns.set(name, createBody(call).schema.map((c) => String(c.name)));
        } else rows = [];
        return respond({}, true);
      }
      case "append": {
        const into = tableOf(call)!;
        if (RECORD_TABLES.includes(into)) {
          const data = (call.json as { data: Row[] }).data;
          const refused = missingColumn(into, [...new Set(data.flatMap((r) => Object.keys(r)))]);
          if (refused) return refused;
          record.get(into)!.push(...data);
          return respond({}, true);
        }
        const appended: Row[] = call.ipc
          ? call.ipc.toArray().map((r) => ({ path: String(r.path), lang: String(r.lang), start_line: Number(r.start_line) }))
          : (call.json as { data: Row[] }).data;
        rows.push(...appended);
        return respond({}, true);
      }
      case "delete": {
        const predicate = new URL(url).searchParams.get("predicate") ?? "";
        const gone = new Set([...predicate.matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'")));
        const from = tableOf(call)!;
        if (RECORD_TABLES.includes(from)) {
          const refused = missingColumn(from, namedColumns(predicate));
          if (refused) return refused;
          // `(path IN (...)) AND hash <> ''`, or `... AND hash = ''`, which
          // `AND writer IN (...)` narrows to the marks of those writers.
          const unapplied = predicate.match(/AND hash = ''(?: AND writer IN \((.*)\))?$/);
          const writers = unapplied?.[1] ? new Set([...unapplied[1].matchAll(/'((?:[^']|'')*)'/g)].map((m) => m[1].replace(/''/g, "'"))) : undefined;
          const kept = record
            .get(from)!
            .filter((r) => !(gone.has(String(r.path)) && (unapplied ? r.hash === "" && (!writers || writers.has(String(r.writer ?? ""))) : r.hash !== "")));
          const n = record.get(from)!.length - kept.length;
          record.set(from, kept);
          return respond({ matched: n, n_tombstoned: n, n_not_found: 0 }, true);
        }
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
          for (let i = 0; i < passages; i++) rows.push({ path: r.path, lang: r.lang, start_line: r.start_line });
        }
        return respond({ job: `hydrate/${load.table}`, state: "pending" }, true);
      }
      case "schema": {
        const name = (call.json as { table_name?: string } | undefined)?.table_name ?? "";
        if (recordColumns.has(name)) return respond(recordColumns.get(name)!.map((c) => ({ name: c, type: "large_utf8" })));
        return respond([...TEXT_COLUMNS, { name: "emb", type: "embedding", source: ["content"] }]);
      }
      case "table_card":
        return new Response("no card yet", { status: 404 });
      case "vector_search":
        return respond([]);
      case "query_sql": {
        const sql = (call.json as { query: string }).query;
        const from = tableOf(call)!;
        if (RECORD_TABLES.includes(from)) {
          const refused = missingColumn(from, namedColumns(sql));
          if (refused) return refused;
          const held = record.get(from) ?? [];
          if (sql.includes("COUNT(*)")) return respond([{ n: held.length }]);
          const page = sql.match(/LIMIT (\d+) OFFSET (\d+)/);
          const sorted = [...held].sort((a, b) => `${a.path}\0${a.hash}`.localeCompare(`${b.path}\0${b.hash}`));
          return respond(page ? sorted.slice(Number(page[2]), Number(page[2]) + Number(page[1])) : sorted);
        }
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
    ops: () => calls.map((c) => c.op),
    rows: () => rows,
    /** The record tables' rows: `index_files` by default. */
    record: (table: string = RECORD_FILES_TABLE) => record.get(table),
    /** Drop the record, as a table loaded before the platform kept one has none. */
    forgetRecord: () => {
      for (const name of RECORD_TABLES) {
        live.delete(name);
        record.delete(name);
        recordColumns.delete(name);
      }
    },
    /** Turn the files table into the one an earlier version wrote: a path and
     * a hash a row, with no writer column. */
    olderRecord: () => {
      recordColumns.set(RECORD_FILES_TABLE, ["path", "hash"]);
      for (const row of record.get(RECORD_FILES_TABLE)!) delete row.writer;
    },
    /** The loads submitted, in order. */
    loads,
    /** The bytes of the last upload. */
    uploaded: () => uploaded,
    db: () => new HostedDb(TARGET, { fetch: fetchImpl }),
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

    // The platform lifecycle: the record's files table emptied first, so a
    // load that stops leaves its record unfinished; the existing table goes,
    // one create, one append per wave; then the record of what it holds.
    const waves = Math.ceil(stats.chunks / APPEND_BATCH);
    expect(chunkOps(platform.calls)).toEqual(["list_tables", "drop_table", "create_table", ...Array<string>(waves).fill("append")]);
    expect(platform.calls.filter(isRecordCall).map((c) => `${c.op} ${tableOf(c)}`)).toEqual([
      `create_table ${RECORD_FILES_TABLE}`,
      `append ${RECORD_FILES_TABLE}`,
      `create_table ${RECORD_BUILD_TABLE}`,
      `append ${RECORD_BUILD_TABLE}`,
    ]);
    const firstChunkCall = platform.calls.findIndex((c) => tableOf(c) === TABLE);
    expect(platform.calls.findIndex(isRecordCall)).toBeLessThan(firstChunkCall);
    expect(platform.calls.findIndex((c) => c.op === "append" && isRecordCall(c))).toBeGreaterThan(platform.calls.findLastIndex((c) => tableOf(c) === TABLE));
    for (const call of platform.calls) expect(call.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(platform.calls[firstChunkCall].json).toEqual({ table_name: TABLE, purge: true });

    const created = createBody(platform.calls[firstChunkCall + 1]);
    expect(created.table_name).toBe(TABLE);
    expect(created.schema).toEqual([...TEXT_COLUMNS, { name: "embedding", type: "vector", dim: DIM }]);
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
      expect(fields.map((f) => f.name)).toEqual([...TEXT_FIELDS, "embedding"]);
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

    // The platform-side cost: one meter per write, appends counted - the
    // chunks' waves and the record's two (its files, its build row).
    expect(stats.hosted).toBeDefined();
    expect(stats.hosted!.appendCalls).toBe(waves + 2);
    expect(stats.hosted!.writeTokens).toBeCloseTo(WRITE_TOKENS_PER_CALL * (2 + waves + 4));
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
    expect(chunkOps(platform.calls)).toEqual(["list_tables", "create_table", "append"]);
  });

  it("a first build into a database the account does not have yet registers it, then builds", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform([], undefined, "succeeded", false);
    const stats = await indexRepo({ root, db, hosted: platform.db(), registerDatabase: true, indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(stats.hostedError).toBeUndefined();
    expect(chunkOps(platform.calls)).toEqual(["list_tables", "databases", "list_tables", "create_table", "append"]);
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
    const created = createBody(platform.calls.find((c) => c.op === "create_table" && tableOf(c) === TABLE)!);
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
    expect(chunkAppends(platform.calls)).toHaveLength(0);
    // The record still lists the binary file, so a later build knows it was seen.
    expect(platform.record()).toEqual([{ path: "blob.txt", hash: readFileState(dir)!.files["blob.txt"].hash, writer: "" }]);
    expect(localRowCount(db)).toBe(0);
    const created = createBody(platform.calls.find((c) => c.op === "create_table" && tableOf(c) === TABLE)!);
    expect(created.schema[created.schema.length - 1]).toEqual({ name: "embedding", type: "vector", dim: DIM });
    expect(chunkOps(platform.calls)).toEqual(["list_tables", "create_table"]);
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
    expect(final.hosted!.appendCalls).toBe(1 + 2); // the chunks' one wave, the record's two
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
    const created = createBody(second.calls.find((c) => c.op === "create_table" && tableOf(c) === TABLE)!);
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

    const created = createBody(platform.calls.find((c) => c.op === "create_table" && tableOf(c) === TABLE)!);
    expect(created.schema).toEqual([...TEXT_COLUMNS, { name: "embedding", type: "embedding", source: ["content"] }]);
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
      expect(Object.keys(row).sort()).toEqual([...TEXT_FIELDS].sort());
      expect(row).not.toHaveProperty("embedding");
    }
    expect(stats.hosted!.appendCalls).toBe(2); // the record's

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
    expect(chunkOps(small.calls)).toContain("append");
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
    expect(chunkOps(big.calls)).not.toContain("append");
    expect(big.loads).toHaveLength(1);
    expect(big.rows()).toHaveLength(stats.chunks);
  });

  it("is the default provider", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder });
    const created = createBody(platform.calls.find((c) => c.op === "create_table" && tableOf(c) === TABLE)!);
    expect(created.schema.at(-1)).toEqual({ name: "embedding", type: "embedding", source: ["content"] });
  });
});

describe("a build with a platform database (keyword only)", () => {
  it("creates a text-only table with the FTS index and appends IPC when there is no embedder and the provider is local", async () => {
    writeSmallFixture(root);
    const platform = fakePlatform();
    const stats = await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "local" });
    expect(stats.vectors).toBe("none");
    const created = createBody(platform.calls.find((c) => c.op === "create_table" && tableOf(c) === TABLE)!);
    expect(created.schema).toEqual(TEXT_COLUMNS);
    expect(created.indexes).toEqual({ fts: [{ column: "content", analyzer: "ascii_lower" }] });
    const append = platform.calls.find((c) => c.op === "append")!;
    expect(append.headers["content-type"]).toBe("application/vnd.apache.arrow.stream");
    expect(append.ipc!.schema.fields.map((f) => f.name)).toEqual(TEXT_FIELDS);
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
    const created = createBody(platform.calls.find((c) => c.op === "create_table" && tableOf(c) === TABLE)!);
    expect(created.schema).toEqual(TEXT_COLUMNS);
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

    expect(chunkOps(platform.calls.slice(beforeCalls))).toEqual(["list_tables", "delete", "append", "query_sql", "query_sql"]);
    // The stale rows of the changed, added and deleted paths go in one
    // predicate (a re-run of an interrupted sync stays idempotent).
    const del = platform.calls.slice(beforeCalls).find((c) => c.op === "delete" && tableOf(c) === TABLE)!;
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
    // The chunks' delete and append, and the record's four writes: the
    // paths marked as applying, their old rows gone, the new ones added, the
    // marks gone.
    expect(outcome.hosted).toMatchObject({ appendCalls: 1 + 2 });
    expect(outcome.hosted!.writeTokens).toBeCloseTo(WRITE_TOKENS_PER_CALL * (2 + 4));
    expect(readManifest(dir)!.chunks).toBe(outcome.chunks);
    const remote = readPlatformManifest(dir)!;
    expect(remote.chunks).toBe(outcome.chunks);
    expect(remote.files).toBe(3);
    expect(remote.origin).toBe("hosted");
  });

  it("no-ops on an unchanged tree with the listing, one read of each half of the record, and no write", async () => {
    const platform = fakePlatform();
    await build(platform);
    const beforeCalls = platform.calls.length;
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" });
    expect(outcome.action).toBe("noop");
    // Nothing written, so no platform cost is reported.
    expect((outcome as SyncResult).hosted).toBeUndefined();
    const calls = platform.calls.slice(beforeCalls);
    expect(calls.map((c) => c.op)).toEqual(["list_tables", "query_sql", "query_sql"]);
    expect(calls.slice(1).map(tableOf).sort()).toEqual([RECORD_BUILD_TABLE, RECORD_FILES_TABLE].sort());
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
    const failing = fakePlatform([TABLE], "append");
    await expect(
      syncRepo({ root, db, hosted: failing.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" }),
    ).rejects.toThrow(/append: server returned 500/);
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
    const failing = fakePlatform([TABLE], "append");
    await expect(syncRepo({ root, db, hosted: failing.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })).rejects.toThrow(/500/);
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
    // The platform's record still marks the path as being applied.
    expect(platform.record()!.filter((r) => r.path === "src/small0.txt").map((r) => r.hash)).toContain("");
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
    const failing = fakePlatform([TABLE], "query_sql");
    await expect(syncRepo({ root, db, hosted: failing.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "local" })).rejects.toThrow(/query_sql: server returned 500/);
    // A table with no record is given one, and the path's mark, before the
    // chunks' delete.
    expect(failing.ops()).toEqual(["list_tables", "create_table", "append", "create_table", "append", "append", "delete", "append", "query_sql", "query_sql"]);
    expect(chunkOps(failing.calls)).toEqual(["list_tables", "delete", "append", "query_sql", "query_sql"]);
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
    const ops = chunkOps(platform.calls.slice(before));
    expect(ops).not.toContain("append");
    expect(ops.indexOf("delete")).toBeLessThan(ops.indexOf("storage"));
    expect(platform.loads.at(-1)).toMatchObject({ table: TABLE, if_exists: "append" });

    delete process.env.CX_LOAD_JOB_MIN_CHUNKS;
    writeFileSync(join(root, "src", "small1.txt"), textFile(1, SMALL_LINES, "changedagain"));
    const loadsBefore = platform.loads.length;
    const mark = platform.calls.length;
    await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedder: fakeEmbedder, embedProvider: "platform" });
    expect(chunkOps(platform.calls.slice(mark))).toContain("append");
    expect(platform.loads).toHaveLength(loadsBefore);
  });
});

describe("the platform's record of its table", () => {
  /** A build of the small fixture into `platform`, the platform embedding. */
  const build = async (platform: ReturnType<typeof fakePlatform>, extra: Partial<IndexOptions> = {}) => {
    writeSmallFixture(root);
    return indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform", ...extra });
  };

  /** The same tree indexed on another machine: an index directory of its own,
   * empty, outside the tree. */
  const elsewhere = async <T>(run: (other: { dir: string; db: Connection }) => Promise<T>): Promise<T> => {
    const otherDir = mkdtempSync(join(tmpdir(), "cx-other-machine-"));
    try {
      return await run({ dir: otherDir, db: connect(otherDir) });
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  };

  const recorded = (platform: ReturnType<typeof fakePlatform>): Record<string, string> =>
    Object.fromEntries(platform.record()!.map((r) => [String(r.path), String(r.hash)]));

  it("is written after a build's load: every file by path and hash, and the build's manifest", async () => {
    const platform = fakePlatform();
    await build(platform);
    const state = readFileState(dir)!;
    expect(recorded(platform)).toEqual(Object.fromEntries(Object.entries(state.files).map(([path, e]) => [path, e.hash])));
    const created = platform.calls.filter((c) => c.op === "create_table" && isRecordCall(c)).map(createBody);
    expect(created.map((c) => c.table_name)).toEqual([RECORD_FILES_TABLE, RECORD_BUILD_TABLE]);
    expect(created[0].indexes).toEqual({ fts: [] });
    const [row] = platform.record(RECORD_BUILD_TABLE)!;
    const manifest = JSON.parse(String(row.manifest)) as Manifest;
    expect(manifest).toMatchObject({ origin: "hosted", table: TABLE, vectors: "ready", analyzer: "ascii_lower", embedder: { provider: "platform" } });
  });

  it("lets a machine with no index of its own apply only the tree's diff to the table, not reload it", async () => {
    const platform = fakePlatform();
    await build(platform);
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    unlinkSync(join(root, "src", "small2.txt"));
    const before = platform.calls.length;

    const stats = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
    expect(stats.hostedError).toBeUndefined();
    const calls = platform.calls.slice(before);
    // The chunks table is neither dropped nor created: the changed and the
    // deleted paths' rows go, the changed file's chunk is appended.
    expect(chunkOps(calls)).toEqual(["list_tables", "delete", "append", "query_sql", "query_sql"]);
    const del = calls.find((c) => c.op === "delete" && tableOf(c) === TABLE)!;
    expect(new URL(del.url).searchParams.get("predicate")).toBe("path IN ('src/small0.txt','src/small2.txt')");
    expect((chunkAppends(calls)[0].json as { data: Row[] }).data.map((r) => r.path)).toEqual(["src/small0.txt"]);
    expect(stats.hosted!.fromRecord).toEqual({ files: 2, chunks: 1 });
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["src/small0.txt", "src/small1.txt"]);
    // The paths were marked as applying before the table saw the diff, and
    // the record now holds the new tree, with no marks left.
    const firstRecordWrite = calls.findIndex((c) => isRecordCall(c) && c.op === "append");
    expect(firstRecordWrite).toBeLessThan(calls.indexOf(del));
    const writer = expect.stringMatching(/^[0-9a-f]{16}@\d+$/);
    expect((calls[firstRecordWrite].json as { data: Row[] }).data).toEqual([
      { path: "src/small0.txt", hash: "", writer },
      { path: "src/small2.txt", hash: "", writer },
    ]);
    const tree = await elsewhere(async (other) => {
      // The record and a build's own file state agree.
      await indexRepo({ root, db: other.db, indexDirPath: other.dir });
      return readFileState(other.dir)!;
    });
    expect(recorded(platform)).toEqual(Object.fromEntries(Object.entries(tree.files).map(([path, e]) => [path, e.hash])));
  });

  it("leaves the table alone when the tree matches the record, and the next sync is a no-op", async () => {
    const platform = fakePlatform();
    await build(platform);
    await elsewhere(async (other) => {
      const before = platform.calls.length;
      const stats = await indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" });
      expect(stats.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
      // Reads only: the listing, the record, the recount.
      expect(platform.calls.slice(before).every((c) => c.op === "list_tables" || c.op === "query_sql")).toBe(true);
      const remote = readPlatformManifest(other.dir)!;
      expect(remote).toMatchObject({ vectors: "ready", embedder: { provider: "platform" }, chunks: 3, files: 3 });
      const again = await syncRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" });
      expect(again.action).toBe("noop");
    });
  });

  it("is not used by --full (reloadPlatform), nor for a table that does not fit the build", async () => {
    const platform = fakePlatform();
    await build(platform);
    const reload = async (extra: Partial<IndexOptions>) =>
      elsewhere(async (other) => {
        const before = platform.calls.length;
        const stats = await indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform", ...extra });
        expect(stats.hosted!.fromRecord).toBeUndefined();
        return chunkOps(platform.calls.slice(before));
      });
    expect(await reload({ reloadPlatform: true })).toContain("drop_table");
    // Another analyzer than the table's, or keyword-only for a table the platform embeds.
    expect(await reload({ analyzer: "standard" })).toContain("drop_table");
    expect(await reload({ embedProvider: "local" })).toContain("drop_table");
    // Each reload rewrote the record, the last one describing a keyword-only table.
    const [row] = platform.record(RECORD_BUILD_TABLE)!;
    expect((JSON.parse(String(row.manifest)) as Manifest).vectors).toBe("none");
  });

  it("is reloaded, not trusted, when its build row is null, not an object, or not JSON", async () => {
    for (const stored of ["null", "42", "{not json"]) {
      const platform = fakePlatform();
      await build(platform);
      platform.record(RECORD_BUILD_TABLE)![0].manifest = stored;

      // This machine's sync cannot vouch for the table, and writes nothing.
      const before = platform.calls.length;
      const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
      expect(outcome.action).toBe("rebuild-required");
      expect((outcome as { reason: string }).reason).toMatch(/no build this version reads/);
      expect(platform.calls.slice(before).some((c) => c.op !== "list_tables" && c.op !== "query_sql")).toBe(false);

      // A build elsewhere reloads the table and writes a record it reads.
      const reloaded = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
      expect(reloaded.hostedError).toBeUndefined();
      expect(reloaded.hosted!.fromRecord).toBeUndefined();
      expect(platform.rows().map((r) => r.path).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
      expect((JSON.parse(String(platform.record(RECORD_BUILD_TABLE)![0].manifest)) as Manifest).origin).toBe("hosted");
    }
  });

  it("is reloaded, not trusted, when its build row names an analyzer no version writes", async () => {
    for (const analyzer of [{}, "whitespace", null]) {
      const platform = fakePlatform();
      await build(platform);
      const [row] = platform.record(RECORD_BUILD_TABLE)!;
      row.manifest = JSON.stringify({ ...(JSON.parse(String(row.manifest)) as Manifest), analyzer });

      const before = platform.calls.length;
      const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
      expect(outcome.action).toBe("rebuild-required");
      expect((outcome as { reason: string }).reason).toMatch(/no build this version reads/);
      expect(platform.calls.slice(before).some((c) => c.op !== "list_tables" && c.op !== "query_sql")).toBe(false);

      // A build elsewhere reloads the table rather than copying the analyzer,
      // and that machine's next sync, and this one's, find nothing to do.
      await elsewhere(async (other) => {
        const reloaded = await indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" });
        expect(reloaded.hostedError).toBeUndefined();
        expect(reloaded.hosted!.fromRecord).toBeUndefined();
        expect((await syncRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" })).action).toBe("noop");
      });
      expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("noop");
      expect(platform.rows().map((r) => r.path).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
    }
  });

  it("is replaced by an ordinary build, without a warning, when an earlier version wrote its files table with no writer column", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const platform = fakePlatform();
      await build(platform);
      platform.olderRecord();

      // A sync cannot read the record's marks, nor add its own: it asks for a build and writes nothing.
      const before = platform.calls.length;
      const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
      expect(outcome.action).toBe("rebuild-required");
      expect((outcome as { reason: string }).reason).toMatch(/written by an earlier version/);
      expect(platform.calls.slice(before).every((c) => ["list_tables", "query_sql", "schema"].includes(c.op))).toBe(true);

      // An ordinary build reloads the table and writes the record this version reads.
      const reloaded = await build(platform);
      expect(reloaded.hostedError).toBeUndefined();
      expect(reloaded.hosted!.fromRecord).toBeUndefined();
      const files = platform.calls.filter((c) => c.op === "create_table" && tableOf(c) === RECORD_FILES_TABLE).map(createBody).at(-1)!;
      expect(files.schema.map((c) => c.name)).toEqual(["path", "hash", "writer"]);
      expect(platform.record()!.every((r) => r.writer === "")).toBe(true);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("does not read as this index's record"))).toEqual([]);
      expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("noop");
      const elsewhereStats = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
      expect(elsewhereStats.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
    } finally {
      warn.mockRestore();
    }
  });

  it("is replaced by an ordinary build when an earlier version's files table with no writer column holds no files", async () => {
    const platform = fakePlatform();
    await build(platform);
    platform.olderRecord();
    // An earlier version's record of a tree that had no files.
    platform.record()!.splice(0);

    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
    expect(outcome.action).toBe("rebuild-required");
    expect((outcome as { reason: string }).reason).toMatch(/written by an earlier version/);

    // A build elsewhere, of a tree with files in it, reloads rather than appending to that table.
    const reloaded = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
    expect(reloaded.hostedError).toBeUndefined();
    expect(reloaded.hosted!.fromRecord).toBeUndefined();
    const files = platform.calls.filter((c) => c.op === "create_table" && tableOf(c) === RECORD_FILES_TABLE).map(createBody).at(-1)!;
    expect(files.schema.map((c) => c.name)).toEqual(["path", "hash", "writer"]);
    expect(recorded(platform)).toEqual(Object.fromEntries(Object.entries(readFileState(dir)!.files).map(([path, e]) => [path, e.hash])));
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
    expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("noop");
  });

  it("fails, and is not taken for an earlier version's, when a record with a writer column cannot be read", async () => {
    const platform = fakePlatform();
    await build(platform);
    // The record's page read fails for another reason than its schema.
    const flaky = new HostedDb(TARGET, {
      fetch: async (input, init) => {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { query?: string }) : undefined;
        if (String(input).includes("/query_sql/") && body?.query?.includes(`FROM ${RECORD_FILES_TABLE} ORDER BY`)) return new Response("the platform declined", { status: 500 });
        return platform.fetch(input, init);
      },
    });
    const before = platform.calls.length;
    await expect(syncRepo({ root, db, hosted: flaky, indexDirPath: dir, embedProvider: "platform" })).rejects.toThrow(/500/);
    const rebuilt = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: flaky, indexDirPath: other.dir, embedProvider: "platform" }));
    expect(rebuilt.hostedError).toMatch(/500/);
    // Neither replaced the record nor touched the table.
    expect(platform.calls.slice(before).some((c) => c.op === "drop_table" || c.op === "create_table" || c.op === "delete")).toBe(false);
  });

  it("replaces a table under its names that is not its record, with a warning naming it, and its own record without one", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const warned = (): string[] => warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("does not read as this index's record"));
    try {
      // Both names already hold someone else's rows: a build replaces them, and says which.
      const platform = fakePlatform();
      const theirs = platform.db();
      await theirs.createTable(RECORD_BUILD_TABLE, [{ name: "manifest", type: "large_utf8" }], { fts: [] });
      await theirs.appendRows(RECORD_BUILD_TABLE, [{ manifest: '{"release":"2026.11"}' }]);
      await theirs.createTable(RECORD_FILES_TABLE, [{ name: "path", type: "large_utf8" }, { name: "hash", type: "large_utf8" }], { fts: [] });
      await theirs.appendRows(RECORD_FILES_TABLE, [{ path: "invoices/7", hash: "paid" }]);
      const stats = await build(platform);
      expect(stats.hostedError).toBeUndefined();
      expect(warned()).toHaveLength(2);
      expect(warned()[0]).toContain(RECORD_BUILD_TABLE);
      expect(warned()[1]).toContain(RECORD_FILES_TABLE);
      expect(recorded(platform)).toEqual(Object.fromEntries(Object.entries(readFileState(dir)!.files).map(([path, e]) => [path, e.hash])));

      // A reload over its own record, whole or left unfinished, warns of nothing.
      warn.mockClear();
      await build(platform, { reloadPlatform: true });
      await platform.db().dropTable(RECORD_BUILD_TABLE);
      await build(platform, { reloadPlatform: true });
      expect(warned()).toEqual([]);

      // A sync that gives a table its record replaces a stranger's build table the same way.
      platform.forgetRecord();
      await theirs.createTable(RECORD_BUILD_TABLE, [{ name: "manifest", type: "large_utf8" }], { fts: [] });
      await theirs.appendRows(RECORD_BUILD_TABLE, [{ manifest: "not ours" }]);
      const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
      expect(outcome.action).toBe("noop");
      expect(warned()).toHaveLength(1);
      expect(warned()[0]).toContain(RECORD_BUILD_TABLE);
      expect((JSON.parse(String(platform.record(RECORD_BUILD_TABLE)![0].manifest)) as Manifest).origin).toBe("hosted");
    } finally {
      warn.mockRestore();
    }
  });

  it("replaces, with a warning, a table under its names whose columns are not its record's", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const platform = fakePlatform();
      const theirs = platform.db();
      await theirs.createTable(RECORD_FILES_TABLE, [{ name: "invoice", type: "large_utf8" }], { fts: [] });
      await theirs.appendRows(RECORD_FILES_TABLE, [{ invoice: "7" }]);
      const stats = await build(platform);
      expect(stats.hostedError).toBeUndefined();
      const warned = warn.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("does not read as this index's record"));
      expect(warned).toHaveLength(1);
      expect(warned[0]).toContain(RECORD_FILES_TABLE);
      expect(recorded(platform)).toEqual(Object.fromEntries(Object.entries(readFileState(dir)!.files).map(([path, e]) => [path, e.hash])));
    } finally {
      warn.mockRestore();
    }
  });

  it("is given to a table loaded before the platform kept one, by its next sync", async () => {
    const platform = fakePlatform();
    await build(platform);
    platform.forgetRecord();
    const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
    expect(outcome.action).toBe("noop");
    expect(Object.keys(recorded(platform)).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
    expect(platform.record(RECORD_BUILD_TABLE)).toHaveLength(1);
    // Its writes are the sync's cost: two creates, the files' append, the
    // build row's append.
    expect((outcome as SyncResult).hosted).toMatchObject({ appendCalls: 2 });
    expect((outcome as SyncResult).hosted!.writeTokens).toBeCloseTo(WRITE_TOKENS_PER_CALL * 4);
    expect((outcome as SyncResult).hosted!.loadWallMs).toBeGreaterThanOrEqual(0);
  });

  it("asks for a build, and records nothing, when a reload elsewhere stopped before its record", async () => {
    // With and without a record before the reload: either way the table is
    // left empty, and only the unfinished record says so.
    for (const legacy of [false, true]) {
      const platform = fakePlatform();
      await build(platform);
      if (legacy) platform.forgetRecord();
      const failing = new HostedDb(TARGET, {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname.includes("/append") && url.searchParams.get("table") === TABLE) return new Response("the platform declined", { status: 500 });
          return platform.fetch(input, init);
        },
      });
      const failed = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: failing, indexDirPath: other.dir, embedProvider: "platform", reloadPlatform: true }));
      expect(failed.hostedError).toMatch(/500/);
      expect(platform.rows()).toEqual([]);
      expect(platform.record(RECORD_BUILD_TABLE)).toBeUndefined();

      // This machine's state matches its tree: it must not vouch for the table.
      const before = platform.calls.length;
      const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
      expect(outcome.action).toBe("rebuild-required");
      expect((outcome as { reason: string }).reason).toMatch(/record of the chunks table is unfinished/);
      expect(platform.calls.slice(before).map((c) => c.op)).toEqual(["list_tables"]);

      // The build it asks for reloads the table, and the record with it.
      const rebuilt = await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
      expect(rebuilt.hosted!.fromRecord).toBeUndefined();
      expect(platform.rows().map((r) => r.path).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
      expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("noop");
      const fresh = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
      expect(fresh.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
      expect(platform.rows()).toHaveLength(3);
    }
  });

  it("keeps a path a sync did not finish marked, so a build elsewhere re-applies it", async () => {
    const platform = fakePlatform();
    await build(platform);
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
    // An engine that fails after the platform apply has started.
    const broken = {
      listTables: () => db.listTables(),
      openTable: () => {
        throw new Error("engine down");
      },
      querySql: (sql: string) => db.querySql(sql),
    } as unknown as Connection;
    await expect(syncRepo({ root, db: broken, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).rejects.toThrow(/engine down/);
    expect(platform.record()!.filter((r) => r.path === "src/small0.txt").map((r) => r.hash)).toContain("");

    // Back to the original bytes: against the old hash it would read as
    // unchanged; the mark makes the build elsewhere apply it again.
    writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "smallmarker0"));
    const stats = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
    expect(stats.hosted!.fromRecord).toEqual({ files: 1, chunks: 1 });
    expect(platform.rows().filter((r) => r.path === "src/small0.txt")).toHaveLength(1);
    // The mark is this checkout's, which the build elsewhere cannot tell from
    // a sync still under way: it stays until this checkout's next sync.
    expect(platform.record()!.filter((r) => r.path === "src/small0.txt").map((r) => r.hash)).toContain("");
    expect(((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })) as SyncResult).filesChanged).toBe(1);
    expect(platform.record()!.filter((r) => r.path === "src/small0.txt").map((r) => r.hash)).not.toContain("");
    expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("noop");
  });

  it("lets an unchanged sync re-apply a path another machine's sync left marked", async () => {
    const platform = fakePlatform();
    await build(platform);
    const original = textFile(0, SMALL_LINES, "smallmarker0");
    // Another machine, with an index of its own, changes the file and its
    // sync stops after the platform dropped the path's rows.
    await elsewhere(async (other) => {
      await indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" });
      writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
      const failing = new HostedDb(TARGET, {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname.includes("/append") && url.searchParams.get("table") === TABLE) return new Response("the platform declined", { status: 500 });
          return platform.fetch(input, init);
        },
      });
      await expect(syncRepo({ root, db: other.db, hosted: failing, indexDirPath: other.dir, embedProvider: "platform" })).rejects.toThrow(/500/);
    });
    expect(platform.rows().filter((r) => r.path === "src/small0.txt")).toHaveLength(0);
    expect(platform.record()!.filter((r) => r.path === "src/small0.txt").map((r) => r.hash)).toContain("");

    // This machine's tree and state match each other: only the record says
    // the path is unapplied.
    writeFileSync(join(root, "src", "small0.txt"), original);
    const outcome = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })) as SyncResult;
    expect(outcome.action).toBe("synced");
    expect(outcome.filesChanged).toBe(1);
    expect(platform.rows().filter((r) => r.path === "src/small0.txt")).toHaveLength(1);
    // The other checkout's mark is young, and may be a sync still under way:
    // it stays beside the applied hash, and the path is re-applied until it
    // is cleared.
    const applied = readFileState(dir)!.files["src/small0.txt"].hash;
    const small0 = () =>
      platform
        .record()!
        .filter((r) => r.path === "src/small0.txt")
        .map((r) => r.hash)
        .sort();
    expect(small0()).toEqual(["", applied]);
    expect(localPaths(db)).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
    expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("synced");
    expect(small0()).toEqual(["", applied]);
    // Past STALE_MARK_MS it is a sync that stopped: the next sync here clears it.
    for (const row of platform.record()!) if (row.hash === "") row.writer = `${String(row.writer).split("@")[0]}@${Date.now() - 25 * 60 * 60 * 1000}`;
    expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("synced");
    expect(small0()).toEqual([applied]);
    expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("noop");
  });

  it("keeps another checkout's mark while its sync is under way, so that sync stopping after this one finished is re-applied", async () => {
    const platform = fakePlatform();
    writeFileSync(join(root, "x.txt"), "original\n");
    await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
    const otherRoot = mkdtempSync(join(tmpdir(), "cx-other-tree-"));
    try {
      writeFileSync(join(otherRoot, "x.txt"), "original\n");
      await elsewhere(async (other) => {
        const otherOpts = { root: otherRoot, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" as const };
        await indexRepo(otherOpts);
        writeFileSync(join(root, "x.txt"), "this checkout\n");
        writeFileSync(join(otherRoot, "x.txt"), "the other checkout\n");
        // This checkout's sync marks x.txt and is held before it deletes the
        // path's rows; its append then fails.
        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        let reached!: () => void;
        const atDelete = new Promise<void>((resolve) => (reached = resolve));
        const paused = new HostedDb(TARGET, {
          fetch: async (input, init) => {
            const url = new URL(String(input));
            if (url.pathname.includes("/delete") && url.searchParams.get("table") === TABLE) {
              reached();
              await held;
            }
            if (url.pathname.includes("/append") && url.searchParams.get("table") === TABLE) return new Response("the platform declined", { status: 500 });
            return platform.fetch(input, init);
          },
        });
        const stopped = syncRepo({ root, db, hosted: paused, indexDirPath: dir, embedProvider: "platform" }).then(
          () => undefined,
          (err: Error) => err,
        );
        await atDelete;
        // The other checkout's sync runs whole meanwhile, and leaves this
        // checkout's mark in place.
        expect((await syncRepo(otherOpts)).action).toBe("synced");
        expect(platform.rows().map((r) => r.path)).toEqual(["x.txt"]);
        expect(platform.record()!.filter((r) => r.path === "x.txt").map((r) => r.hash)).toContain("");
        release();
        expect(String(await stopped)).toMatch(/500/);
        expect(platform.rows()).toEqual([]);
      });
      // A build of the other checkout's tree on a machine of its own sees the
      // mark and re-applies x.txt.
      const fresh = await elsewhere((third) => indexRepo({ root: otherRoot, db: third.db, hosted: platform.db(), indexDirPath: third.dir, embedProvider: "platform" }));
      expect(fresh.hosted!.fromRecord).toEqual({ files: 1, chunks: 1 });
      expect(platform.rows().map((r) => r.path)).toEqual(["x.txt"]);
    } finally {
      rmSync(otherRoot, { recursive: true, force: true });
    }
  });

  it("carries through a reload only the marks another checkout may still be applying", async () => {
    const platform = fakePlatform();
    await build(platform);
    const DAY_AND_MORE = 25 * 60 * 60 * 1000;
    // Another checkout's young mark, one it left long ago, and one this
    // checkout left in a run that ended.
    platform.record()!.push(
      { path: "src/small0.txt", hash: "", writer: `0123456789abcdef@${Date.now()}` },
      { path: "src/small1.txt", hash: "", writer: `0123456789abcdef@${Date.now() - DAY_AND_MORE}` },
    );
    writeFileSync(join(root, "src", "small2.txt"), textFile(2, SMALL_LINES, "changedmarker"));
    const failing = new HostedDb(TARGET, {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.includes("/append") && url.searchParams.get("table") === TABLE) return new Response("the platform declined", { status: 500 });
        return platform.fetch(input, init);
      },
    });
    await expect(syncRepo({ root, db, hosted: failing, indexDirPath: dir, embedProvider: "platform" })).rejects.toThrow(/500/);
    const marked = () => [
      ...new Set(
        platform
          .record()!
          .filter((r) => r.hash === "")
          .map((r) => String(r.path)),
      ),
    ].sort();
    expect(marked()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);

    await build(platform, { reloadPlatform: true });
    // The reload loaded every path, and keeps the young one's mark alone: its
    // sync may yet delete the rows the reload loaded.
    expect(marked()).toEqual(["src/small0.txt"]);
    const fresh = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
    expect(fresh.hosted!.fromRecord).toEqual({ files: 1, chunks: 1 });
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
  });

  it("stops a reload before it drops the record when the marks it would carry cannot be read", async () => {
    // The marks' own read fails, or every read of either record table does,
    // the one that checks the tables are this index's included.
    for (const declines of [`FROM ${RECORD_FILES_TABLE} WHERE hash = ''`, `FROM index_`]) {
      const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const platform = fakePlatform();
        await build(platform);
        // Another checkout's sync is under way: it marked a path and may yet delete its rows.
        const mark = { path: "src/small0.txt", hash: "", writer: `0123456789abcdef@${Date.now()}` };
        platform.record()!.push(mark);
        const flaky = new HostedDb(TARGET, {
          fetch: async (input, init) => {
            const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { query?: string }) : undefined;
            if (String(input).includes("/query_sql/") && body?.query?.includes(declines)) return new Response("the platform declined", { status: 500 });
            return platform.fetch(input, init);
          },
        });
        const before = platform.calls.length;
        const stats = await build(platform, { hosted: flaky, reloadPlatform: true });
        expect(stats.hostedError).toMatch(/500/);
        // Neither the record, its mark, nor the table was touched, and no table was called a stranger's.
        expect(platform.calls.slice(before).some((c) => c.op === "drop_table" || c.op === "create_table" || c.op === "delete" || c.op === "append")).toBe(false);
        expect(platform.record()).toContainEqual(mark);
        expect(platform.record(RECORD_BUILD_TABLE)).toHaveLength(1);
        expect(warn.mock.calls.filter((c) => String(c[0]).includes("does not read as this index's record"))).toEqual([]);
      } finally {
        warn.mockRestore();
      }
    }
  });

  it("gives a table with no record its record and marks before a sync's first write, so another machine re-applies a sync that stopped", async () => {
    const platform = fakePlatform();
    await build(platform);
    const original = textFile(0, SMALL_LINES, "smallmarker0");
    await elsewhere(async (other) => {
      await indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" });
      // The table was loaded before the platform kept a record of it.
      platform.forgetRecord();
      writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, "changedmarker"));
      const failing = new HostedDb(TARGET, {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname.includes("/append") && url.searchParams.get("table") === TABLE) return new Response("the platform declined", { status: 500 });
          return platform.fetch(input, init);
        },
      });
      await expect(syncRepo({ root, db: other.db, hosted: failing, indexDirPath: other.dir, embedProvider: "platform" })).rejects.toThrow(/500/);
    });
    expect(platform.rows().filter((r) => r.path === "src/small0.txt")).toHaveLength(0);
    // The record was there before the delete, and marks the path.
    expect(platform.record(RECORD_BUILD_TABLE)).toHaveLength(1);
    expect(platform.record()!.filter((r) => r.path === "src/small0.txt").map((r) => r.hash)).toContain("");

    // This machine, unchanged, re-applies the path instead of recording it
    // as applied over a table that lacks it.
    writeFileSync(join(root, "src", "small0.txt"), original);
    const outcome = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })) as SyncResult;
    expect(outcome.action).toBe("synced");
    expect(outcome.filesChanged).toBe(1);
    expect(platform.rows().filter((r) => r.path === "src/small0.txt")).toHaveLength(1);
    // The other machine's mark stays beside the applied hash (it may be a
    // sync still under way), so a build elsewhere re-applies the path, and
    // leaves the table whole.
    expect(
      platform
        .record()!
        .filter((r) => r.path === "src/small0.txt")
        .map((r) => r.hash)
        .sort(),
    ).toEqual(["", readFileState(dir)!.files["src/small0.txt"].hash]);
    const stats = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
    expect(stats.hosted!.fromRecord).toEqual({ files: 1, chunks: 1 });
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt"]);
  });

  it("times a sync's platform writes through its record's, the marker and the last row", async () => {
    const platform = fakePlatform();
    await build(platform);
    // Each write to the record takes RECORD_WRITE_MS, so the record alone
    // takes longer than everything else the fake does.
    const RECORD_WRITE_MS = 50;
    let recordWrites = 0;
    const slowRecord = new HostedDb(TARGET, {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const op = url.pathname.split("/v1/")[1]?.split("/")[0];
        const table = url.searchParams.get("table") ?? (typeof init?.body === "string" ? (JSON.parse(init.body) as { table_name?: string }).table_name : undefined);
        if (["append", "delete", "create_table", "drop_table"].includes(op ?? "") && RECORD_TABLES.includes(table ?? "")) {
          recordWrites++;
          await new Promise((resolve) => setTimeout(resolve, RECORD_WRITE_MS));
        }
        return platform.fetch(input, init);
      },
    });
    const sync = async (marker: string) => {
      writeFileSync(join(root, "src", "small0.txt"), textFile(0, SMALL_LINES, marker));
      recordWrites = 0;
      const outcome = (await syncRepo({ root, db, hosted: slowRecord, indexDirPath: dir, embedProvider: "platform" })) as SyncResult;
      expect(outcome.action).toBe("synced");
      expect(recordWrites).toBeGreaterThan(1);
      expect(outcome.hosted!.loadWallMs).toBeGreaterThanOrEqual(recordWrites * RECORD_WRITE_MS - recordWrites);
    };
    // The marker before the apply, the applied rows after it.
    await sync("changedmarker");
    // A table with no record yet: the record and its marker written before
    // the apply, the applied rows after it.
    platform.forgetRecord();
    await sync("changedagain");
  });

  it("follows a duplicate's own changes, so a copy that comes back is applied from the record", async () => {
    const platform = fakePlatform();
    const opts = () => ({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" as const });
    writeFileSync(join(root, "a.txt"), "identical content\n");
    writeFileSync(join(root, "z.txt"), "identical content\n");
    await indexRepo(opts());
    expect(Object.keys(recorded(platform)).sort()).toEqual(["a.txt", "z.txt"]);

    // The copy that carries no chunks goes: no chunk moves, its record row does.
    unlinkSync(join(root, "z.txt"));
    const dropped = (await syncRepo(opts())) as SyncResult;
    expect(dropped.action).toBe("noop");
    // The record's delete is billed, with no append, and no mark to clear.
    expect(dropped.hosted).toMatchObject({ appendCalls: 0 });
    expect(dropped.hosted!.writeTokens).toBeCloseTo(WRITE_TOKENS_PER_CALL);
    expect(Object.keys(recorded(platform))).toEqual(["a.txt"]);
    expect(platform.rows().map((r) => r.path)).toEqual(["a.txt"]);

    unlinkSync(join(root, "a.txt"));
    expect((await syncRepo(opts())).action).toBe("synced");
    expect(recorded(platform)).toEqual({});
    expect(platform.rows()).toEqual([]);

    // Against a record still naming z.txt, the copy would read as applied.
    writeFileSync(join(root, "z.txt"), "identical content\n");
    const stats = await elsewhere((other) => indexRepo({ ...opts(), db: other.db, indexDirPath: other.dir }));
    expect(stats.hosted!.fromRecord).toEqual({ files: 1, chunks: 1 });
    expect(platform.rows().map((r) => r.path)).toEqual(["z.txt"]);
  });

  it("diffs a sync against the record another checkout's finished build left, not this machine's state", async () => {
    const platform = fakePlatform();
    const opts = () => ({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" as const });
    writeFileSync(join(root, "a.txt"), "content X\n");
    writeFileSync(join(root, "z.txt"), "content Y\n");
    await indexRepo(opts());

    // Another checkout, a.txt holding z.txt's content: its build moves that
    // content to a.txt and drops z.txt's rows. Nothing is left marked.
    writeFileSync(join(root, "a.txt"), "content Y\n");
    const other = await elsewhere((o) => indexRepo({ ...opts(), db: o.db, indexDirPath: o.dir }));
    expect(other.hosted!.fromRecord).toEqual({ files: 2, chunks: 1 });
    expect(platform.rows().map((r) => r.path)).toEqual(["a.txt"]);
    expect(platform.record()!.some((r) => r.hash === "")).toBe(false);

    // This checkout changes only a.txt; its own state still has z.txt
    // carrying Y, the record has a.txt carrying it.
    writeFileSync(join(root, "a.txt"), "content Z\n");
    const outcome = (await syncRepo(opts())) as SyncResult;
    expect(outcome.action).toBe("synced");
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "z.txt"]);
    expect(localPaths(db)).toEqual(["a.txt", "z.txt"]);
    const state = readFileState(dir)!;
    expect(recorded(platform)).toEqual({ "a.txt": state.files["a.txt"].hash, "z.txt": state.files["z.txt"].hash });

    // Record and state agree again: the next sync and a build elsewhere find nothing to do.
    expect((await syncRepo(opts())).action).toBe("noop");
    const fresh = await elsewhere((o) => indexRepo({ ...opts(), db: o.db, indexDirPath: o.dir }));
    expect(fresh.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "z.txt"]);
  });

  it("promotes a copy that carries its content in neither table when a sync re-applies the drifted ones", async () => {
    const platform = fakePlatform();
    const opts = () => ({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" as const });
    for (const name of ["a.txt", "b.txt", "z.txt"]) writeFileSync(join(root, name), "content X\n");
    await indexRepo(opts());

    // Another checkout moves a.txt to Y: X is carried by b.txt there, by
    // a.txt here, and by z.txt in neither.
    writeFileSync(join(root, "a.txt"), "content Y\n");
    await elsewhere((o) => indexRepo({ ...opts(), db: o.db, indexDirPath: o.dir }));
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "b.txt"]);

    // This checkout moves both carriers of X away: z.txt is the copy left.
    writeFileSync(join(root, "a.txt"), "content Z\n");
    writeFileSync(join(root, "b.txt"), "content Z\n");
    const outcome = (await syncRepo(opts())) as SyncResult;
    expect(outcome.action).toBe("synced");
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "z.txt"]);
    expect(localPaths(db)).toEqual(["a.txt", "z.txt"]);
    const state = readFileState(dir)!;
    expect(recorded(platform)).toEqual({ "a.txt": state.files["a.txt"].hash, "b.txt": state.files["b.txt"].hash, "z.txt": state.files["z.txt"].hash });

    expect((await syncRepo(opts())).action).toBe("noop");
    const fresh = await elsewhere((o) => indexRepo({ ...opts(), db: o.db, indexDirPath: o.dir }));
    expect(fresh.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
    expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "z.txt"]);
  });

  describe("asks for a build, and writes nothing, when a build elsewhere recreated the table with other settings", () => {
    /** The fake embedder's vectors, twice as wide, under another model. */
    const widerEmbedder: Embedder = {
      embed: async (texts) => texts.map((t) => [...vectorFor(t), ...vectorFor(t)]),
      embedToFloat32: async (texts) => {
        const vectors = new Float32Array(texts.length * 2 * DIM);
        texts.forEach((t, i) => vectors.set([...vectorFor(t), ...vectorFor(t)], i * 2 * DIM));
        return { vectors, dim: 2 * DIM };
      },
      dim: async () => 2 * DIM,
      provider: "fake",
      model: "fake-32d",
    };

    /** Build x.txt=X here, x.txt=Y elsewhere with `other`, then sync this
     * checkout with x.txt back at X: unchanged here, drifted on the record. */
    const syncAfterBuildElsewhere = async (here: Partial<IndexOptions>, other: Partial<IndexOptions>) => {
      const platform = fakePlatform();
      writeFileSync(join(root, "x.txt"), "content X\n");
      expect((await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, ...here })).hostedError).toBeUndefined();
      writeFileSync(join(root, "x.txt"), "content Y\n");
      expect((await elsewhere((o) => indexRepo({ root, db: o.db, hosted: platform.db(), indexDirPath: o.dir, ...other }))).hostedError).toBeUndefined();
      writeFileSync(join(root, "x.txt"), "content X\n");
      const before = platform.calls.length;
      const outcome = await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, ...here });
      return { outcome, platform, calls: platform.calls.slice(before) };
    };
    const reads = ["list_tables", "query_sql"];

    it("vectors of another model and width", async () => {
      const { outcome, platform, calls } = await syncAfterBuildElsewhere(
        { embedProvider: "local", embedder: fakeEmbedder },
        { embedProvider: "local", embedder: widerEmbedder },
      );
      expect(outcome.action).toBe("rebuild-required");
      expect((outcome as { reason: string }).reason).toMatch(/rebuilt elsewhere .*fake-32d \(32d\).*fake-16d \(16d\)/);
      // The other checkout's x.txt stays; no delete, no append of 16-wide vectors.
      expect(calls.every((c) => reads.includes(c.op))).toBe(true);
      expect(platform.rows().map((r) => r.path)).toEqual(["x.txt"]);
      expect(chunkAppends(platform.calls).at(-1)!.ipc!.schema.fields.find((f) => f.name === "embedding")!.type.listSize).toBe(2 * DIM);
    });

    it("another analyzer", async () => {
      const { outcome, calls } = await syncAfterBuildElsewhere({ embedProvider: "platform" }, { embedProvider: "platform", analyzer: "standard" });
      expect(outcome.action).toBe("rebuild-required");
      expect((outcome as { reason: string }).reason).toMatch(/analyzer: recorded standard, here ascii_lower/);
      expect(calls.every((c) => reads.includes(c.op))).toBe(true);
    });

    it("but not when it kept the same ones: the sync re-applies the drift", async () => {
      const { outcome, platform } = await syncAfterBuildElsewhere(
        { embedProvider: "local", embedder: fakeEmbedder },
        { embedProvider: "local", embedder: fakeEmbedder },
      );
      expect(outcome.action).toBe("synced");
      expect(platform.rows().map((r) => r.path)).toEqual(["x.txt"]);
      expect(chunkAppends(platform.calls).at(-1)!.ipc!.schema.fields.find((f) => f.name === "embedding")!.type.listSize).toBe(DIM);
    });
  });

  describe("after a sync that stopped while moving the carrier of a duplicated content", () => {
    // a.txt carries X, b.txt and z.txt are copies; c.txt carries W, y.txt is
    // its copy. The sync moves a.txt to Y and promotes b.txt, and stops after
    // the platform dropped X's chunks: a.txt and b.txt are marked, and the
    // record's rows for them still name X.
    const failedSync = async (platform: ReturnType<typeof fakePlatform>) => {
      for (const name of ["a.txt", "b.txt", "z.txt"]) writeFileSync(join(root, name), "content X\n");
      for (const name of ["c.txt", "y.txt"]) writeFileSync(join(root, name), "content W\n");
      await indexRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" });
      writeFileSync(join(root, "a.txt"), "content Y\n");
      const failing = new HostedDb(TARGET, {
        fetch: async (input, init) => {
          const url = new URL(String(input));
          if (url.pathname.includes("/append") && url.searchParams.get("table") === TABLE) return new Response("the platform declined", { status: 500 });
          return platform.fetch(input, init);
        },
      });
      await expect(syncRepo({ root, db, hosted: failing, indexDirPath: dir, embedProvider: "platform" })).rejects.toThrow(/500/);
      expect(platform.rows().map((r) => r.path)).toEqual(["c.txt"]);
      expect(
        platform
          .record()!
          .filter((r) => r.hash === "")
          .map((r) => r.path)
          .sort(),
      ).toEqual(["a.txt", "b.txt"]);
      // The promoted copy goes too: z.txt, which no table ever gave X's
      // chunks, is the copy left.
      unlinkSync(join(root, "b.txt"));
    };

    it("a build elsewhere gives the copy left the content", async () => {
      const platform = fakePlatform();
      await failedSync(platform);
      const stats = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
      // a.txt and z.txt applied, b.txt deleted; W's copy is left alone.
      expect(stats.hosted!.fromRecord).toEqual({ files: 3, chunks: 2 });
      expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "c.txt", "z.txt"]);
      // The stopped sync's marks are this checkout's, and stay until its next
      // sync, which re-applies their paths and clears them.
      expect(
        platform
          .record()!
          .filter((r) => r.hash === "")
          .map((r) => r.path)
          .sort(),
      ).toEqual(["a.txt", "b.txt"]);
      expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("synced");
      expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "c.txt", "z.txt"]);
      expect(platform.record()!.some((r) => r.hash === "")).toBe(false);
      const again = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
      expect(again.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
    });

    it("the next sync here gives the copy left the content, in both tables", async () => {
      const platform = fakePlatform();
      await failedSync(platform);
      const outcome = (await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })) as SyncResult;
      expect(outcome.action).toBe("synced");
      expect(platform.rows().map((r) => r.path).sort()).toEqual(["a.txt", "c.txt", "z.txt"]);
      expect(localPaths(db)).toEqual(["a.txt", "c.txt", "z.txt"]);
      expect(platform.record()!.some((r) => r.hash === "")).toBe(false);
      expect((await syncRepo({ root, db, hosted: platform.db(), indexDirPath: dir, embedProvider: "platform" })).action).toBe("noop");
      const fresh = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
      expect(fresh.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
    });
  });

  it("records a duplicate a build elsewhere finds, without touching the chunks table", async () => {
    const platform = fakePlatform();
    await build(platform);
    copyFileSync(join(root, "src", "small0.txt"), join(root, "src", "zz-copy.txt"));
    const before = platform.calls.length;
    const stats = await elsewhere((other) => indexRepo({ root, db: other.db, hosted: platform.db(), indexDirPath: other.dir, embedProvider: "platform" }));
    expect(stats.hosted!.fromRecord).toEqual({ files: 0, chunks: 0 });
    expect(platform.calls.slice(before).filter((c) => !isRecordCall(c) && c.op !== "list_tables" && c.op !== "query_sql")).toEqual([]);
    expect(Object.keys(recorded(platform)).sort()).toEqual(["src/small0.txt", "src/small1.txt", "src/small2.txt", "src/zz-copy.txt"]);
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
