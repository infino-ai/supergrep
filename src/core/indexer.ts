// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// Staged indexing. Stage 1 commits a keyword (FTS) index - search works
// seconds after indexing starts, before any embedding model even exists on
// the machine. Stage 2 embeds every chunk and rebuilds the same table with a
// vector index; hybrid/semantic search unlocks when it lands. The table name
// never changes, so SQL written against `chunks` keeps working across stages;
// the manifest records how far the index has progressed.
//
// Both stages STREAM (issue #9): peak memory scales with one batch, not the
// repo. Chunks spool to an on-disk NDJSON spill as files are walked (the
// live table is untouched during the walk), embeddings stream through the
// embedder into a packed-f32 spill, and every table (re)build replays the
// spills in bounded waves. Each build owns uniquely-named spills, deleted
// when its vector stage settles either way.
//
// Two invariants the streaming must not soften:
//   - Table swaps are ATOMIC to same-process readers: every drop → create →
//     append sequence runs in one synchronous block (no awaits), exactly like
//     the pre-streaming code. Spill reads inside those blocks are sync I/O.
//   - Failures leave the previous index standing. Chunk-spill errors abort
//     before any drop; embed errors surface before pass B's drop; sync embeds
//     before it deletes a single row.
//
// THE PLATFORM TABLE. When a platform database is configured (--db <url>) the
// same repository's chunks table also lives there, reached through HostedDb,
// and every build and sync writes both: the two are one index in two places.
// A build loads the platform table after the local stages, in one pass -
// drop, create with both indexes, append in APPEND_BATCH waves - from the same
// spill the local build replayed, so the two tables hold the same rows. While
// it loads, the platform manifest is provisional (`vectors: "building"`, the
// same word the local manifest uses for its vector stage) and a sync that
// reads it stops, so no diff or second build races the load; a failed load
// removes the manifest, so the next sync asks for a build. A sync applies the
// same diff to both, the platform's deletes and appends started first and the
// local ones run while they are in flight; the file state that says "this
// diff is applied" is written only when both sides have it and the recount is
// in, and a failure on either side marks the touched paths unapplied, so the
// next sync re-applies them whatever the tree has done since (a sync is
// idempotent: it deletes before it appends). Same-process atomicity does not
// apply to the platform table: other processes read it, and the platform
// makes each append one commit.
//
// THE PLATFORM'S RECORD. The platform database also keeps its own record of
// the chunks table (RECORD_FILES_TABLE, RECORD_BUILD_TABLE): every file of the
// tree the table was last brought up to, by path and hash, and the manifest of
// the build that loaded it. A build empties it before its load and writes it
// after; a sync marks its paths in it as being applied before the table sees
// the diff, and as applied after. So a machine with no index of its own - a
// fresh CI runner, a new checkout - builds its local index whole and applies
// only the tree's diff against the record to the platform table, instead of
// reloading it. `cx index --full` (reloadPlatform) still reloads it.

import {
  appendFileSync,
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  utimesSync,
  type WriteStream,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join, relative, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { IndexSpec, type Connection, type OptimizeOptions, type RowRecord } from "@infino-ai/infino";
import { APPEND_BATCH, EMBED_BATCH, TABLE, DEFAULT_CAPS, DEFAULT_HOSTED_EMBED_PROVIDER, loadJobMinChunks, type IndexCaps, type EmbedProvider } from "./config.js";
import { walkRepo } from "./walker.js";
import { shouldIndexFile, chunkFile, looksBinary, embedText, takeParseFailures, type Chunk } from "./chunker.js";
import {
  readManifest,
  writeManifest,
  readPlatformManifest,
  writePlatformManifest,
  removePlatformManifest,
  INDEX_FORMAT_VERSION,
  type Manifest,
  type VectorState,
} from "./manifest.js";
import {
  analyzerOf,
  ENGINE_DEFAULT_ANALYZER,
  HOSTED_DEFAULT_ANALYZER,
  isAnalyzer,
  type Analyzer,
} from "./analyzer.js";
import { EMBEDDING_COLUMN, PLATFORM_EMBEDDER_MODEL, PLATFORM_EMBEDDER_PROVIDER } from "./context.js";
import { HostedError, rowsToIpc, type HostedDb, type HostedIndexes, type JsonColumn } from "./hosted.js";
import { createDatabase } from "./account-api.js";
import { yellow } from "./output.js";
import { loadRows, writeRows, type TextRow } from "./platform-load.js";
import {
  diffFiles,
  emptyFileState,
  hashContent,
  readFileState,
  writeFileState,
  type FileEntry,
  type FileState,
} from "./filestate.js";
import type { Embedder } from "./embedder.js";

const COMPACTION_TARGET_MIB =
  parseInt(process.env.CX_COMPACTION_TARGET_MIB ?? "", 10) || 10;

/** Spill filename prefix; full names are `spill.<pid>-<token>.<seq>.{chunks
 * .ndjson,vectors.f32}` so concurrent builds (same process, or a CLI racing
 * the MCP server) never share files. The random token disambiguates equal
 * pids across PID namespaces (two containers bind-mounting one repo are both
 * pid 1) - a bare-pid "mine" test would let one instantly sweep the other's
 * live spills. */
const SPILL_PREFIX = "spill.";
const SPILL_OWNER = `${SPILL_PREFIX}${process.pid}-${randomBytes(3).toString("hex")}.`;

/** Another process's leftover spills are swept only past this age - young
 * ones may belong to its live backfill. Our own dead spills sweep instantly
 * (the in-process registry knows which are live). */
const STALE_SPILL_MS = 24 * 60 * 60 * 1000;

/** Read-buffer size for the synchronous spill readers. */
const SPILL_READ_BUF_BYTES = 1 << 20;

/** Bytes per f32 (vector-spill row stride is `dim * F32_BYTES`). */
const F32_BYTES = 4;

/** Paths named per DELETE predicate when a sync removes stale rows, so one
 * predicate (and, hosted, one query string) stays a bounded size. */
const DELETE_PATHS_PER_PREDICATE = 100;

/** The FTS-indexed column of the chunks table. */
const CONTENT_COLUMN = "content";

/** Distance metric of the vector index, in both places: the local model
 * L2-normalizes, and cosine is what the platform indexes an embedding column
 * with. */
const VECTOR_METRIC = "cosine";

/** A `FileEntry` no file can match (no size is negative), written for every
 * path a failed sync touched so the next sync re-applies them whatever the
 * tree has done since - a path restored to its old content would otherwise
 * read as unchanged while one table holds its rows and the other does not. */
const UNAPPLIED_ENTRY: FileEntry = { size: -1, mtimeMs: -1, hash: "" };

/** The `rebuild-required` reasons that mean "a build is in flight, wait"
 * rather than "rebuild": a caller that rebuilds on the other reasons must not
 * on these (see syncInProgress). */
export const SYNC_REASON_VECTORS_BUILDING = "vector backfill in progress";
export const SYNC_REASON_PLATFORM_LOADING = "platform load in progress";

export interface IndexOptions {
  root: string;
  /** The in-process engine connection: the local index every build and sync
   * writes. */
  db: Connection;
  /** The platform client, when a database is configured: its chunks table is
   * written beside the local index by the same build or sync. */
  hosted?: HostedDb;
  /** Where the manifests and the file state are written (the index directory). */
  indexDirPath: string;
  /** The local model that embeds the local index (and, under
   * `embedProvider: "local"`, the platform table). Omit or pass null for a
   * keyword-only index; vectors can be added by re-indexing. The caller owns
   * the embedder's lifecycle (dispose, when it has one). */
  embedder?: Embedder | null;
  /** Platform table only: who fills its `embedding` column. `platform`, the
   * default, declares an embedding column the platform fills from `content`
   * with its own model (the rows are appended without the column); `local`
   * sends the vectors `embedder` produces. With `local` and no embedder the
   * platform table is keyword-only. The local index always embeds locally. */
  embedProvider?: EmbedProvider;
  caps?: IndexCaps;
  /** Whether the walk honours `.gitignore` (default true). A workspace whose
   * sibling repos are gitignored, a generated docs tree, a vendored dependency
   * somebody greps: all are worth indexing, and `.gitignore` says "do not
   * version-control", not "do not search". Off indexes them too; the walker's
   * own skip list (`.git`, `node_modules`, build output) applies either way. */
  respectGitignore?: boolean;
  /** Patterns that re-admit paths `.gitignore` excluded (see `WalkOptions`).
   * The narrow form of `respectGitignore: false`: one gitignored sibling
   * repository or generated tree, rather than all of them. */
  include?: string[];
  /** Platform table only: the FTS analyzer its `content` index is created
   * with, when the caller asks for one (--analyzer). Absent, a build keeps
   * the analyzer the table already has, per the platform manifest, and a
   * first load takes HOSTED_DEFAULT_ANALYZER; the value settled on is sent to
   * the platform explicitly and recorded in the platform manifest. The local
   * index is built with the engine default through the binding's bare
   * `IndexSpec.fts(column)`. A sync whose value differs from the recorded one
   * reports rebuild-required: a table's analyzer is fixed at create time. */
  analyzer?: Analyzer;
  /** Platform table only: the database is the stored account's (not one
   * `--db` named), and a build registers it on the account when the platform
   * answers that it does not have it yet. A database `--db` named is
   * registered by whoever named it: a name it does not know fails the build
   * rather than creating a database. */
  registerDatabase?: boolean;
  /** Platform table only: a build reloads the whole table (`cx index --full`)
   * even when the platform's record of it (RECORD_FILES_TABLE) would let the
   * build apply only what changed. */
  reloadPlatform?: boolean;
  /** `load` is the platform pass (drop, create, append waves) after the local
   * stages; the other phases are the local build's. */
  onPhase?: (phase: "scan" | "chunk" | "commit-text" | "embed" | "commit-vectors" | "load") => void;
  /** Progress within the current phase. */
  onProgress?: (done: number, total: number) => void;
}

/** What a platform load or sync cost on the platform side, summed from the
 * client's per-call telemetry. Lives in the stats (and so in `cx index --json`
 * and the ledger), never in a tool result. */
export interface HostedLoadStats {
  /** Append requests made: one per APPEND_BATCH wave of chunks, and those
   * that write the platform's record (RECORD_FILES_TABLE). */
  appendCalls: number;
  /** Write tokens the platform metered across the drop, create, delete and
   * append calls, from its `x-infino-write-tokens` headers. Absent when no
   * response carried the header - a missing meter is not a zero bill. */
  writeTokens?: number;
  /** Wall clock of the table writes (drop through the last append), ms;
   * scanning, chunking and embedding are counted in indexMs / embedMs. */
  loadWallMs: number;
  /** Present when a build brought the table up to its tree from the
   * platform's record instead of reloading it: the files it applied (added,
   * changed or gone) and the chunks it appended. */
  fromRecord?: { files: number; chunks: number };
}

export interface IndexStats {
  files: number;
  chunks: number;
  /** Candidate files left out because the repo exceeded the file cap. */
  truncatedFiles?: number;
  /** Directories `.gitignore` kept out of this walk, outermost-only. Present
   * only when there were any: a coverage gap the caller cannot see is the
   * thing this reports, so the tools and `cx index` say so rather than
   * letting a whole subtree - a sibling repo, a generated tree - go missing
   * in silence. */
  ignoredDirs?: string[];
  /** Files not chunked because their content was byte-identical to another
   * file already chunked - the shallower path wins. A second checkout of the
   * same repository (an agent worktree) is almost entirely this. Present only
   * when there were any. */
  duplicateFiles?: number;
  /** Files whose parse failed and were chunked as fixed windows instead of at
   * syntactic boundaries: coarser spans, and no symbol on the chunk, so every
   * search over them is worse. Present only when there were any. */
  parseFailures?: number;
  /** Set when the parse breaker tripped, which takes every file after it down
   * the fixed-window path as well - so the degradation is not confined to the
   * files that failed. */
  parseBreakerTripped?: boolean;
  /** The file cap in effect for this build (context for `truncatedFiles`). */
  maxFiles: number;
  languages: Record<string, number>;
  vectors: VectorState;
  /** Wall clock to keyword-live (stage 1). */
  indexMs: number;
  embedMs?: number;
  /** Present when the vector stage failed; the keyword index is still live. */
  embedError?: string;
  /** Present when a platform database is configured: the platform-side cost
   * of loading its table. */
  hosted?: HostedLoadStats;
  /** Present when the platform load failed; the local index is complete and
   * the platform table is whatever it was. */
  hostedError?: string;
}

const TEXT_SCHEMA = {
  path: "large_utf8",
  start_line: "int32",
  end_line: "int32",
  lang: "large_utf8",
  symbol: "large_utf8",
  content: "large_utf8",
} as const;

/** A staged run: `text` resolves when keyword search is live; `completion`
 * resolves when the vector stage and, when a platform database is configured,
 * the platform load have landed (== `text` when there is neither). `completion`
 * never rejects - a vector-stage failure is recorded in the stats
 * (embedError) and the manifest with the keyword index still live, and a
 * platform-load failure in `hostedError` with the local index complete. */
export interface StagedIndexRun {
  text: IndexStats;
  completion: Promise<IndexStats>;
}

/** Index and wait for everything (CLI flow). */
export async function indexRepo(opts: IndexOptions): Promise<IndexStats> {
  const run = await indexRepoStaged(opts);
  return run.completion;
}

/** Index in stages (MCP flow: reply once keyword search is live, let vectors
 * backfill in-process), then load the platform table when one is configured. */
export async function indexRepoStaged(opts: IndexOptions): Promise<StagedIndexRun> {
  const { root, indexDirPath, embedder, onPhase, onProgress } = opts;
  const caps = opts.caps ?? DEFAULT_CAPS;
  const t0 = performance.now();

  // Keep the index out of the user's commits before we write a byte of it.
  ensureIndexIgnored(root, indexDirPath);

  // The platform table's analyzer is fixed when the table is created: a
  // rebuild keeps what the table has unless the caller asks for another, and
  // a first load takes the default. Read before the provisional manifest
  // below replaces the record.
  const platformAnalyzer = opts.hosted ? platformAnalyzerFor(opts, indexDirPath) : undefined;

  const scanned = await scanToSpill(opts, caps);
  const db = opts.db;
  const {
    spill,
    files,
    chunkCount,
    languages,
    fileState,
    truncatedFiles,
    ignoredDirs,
    duplicateFiles,
    parseFailures,
    parseBreakerTripped,
  } = scanned;

  // --- stage 1: swap in the keyword table -------------------------------------
  // One synchronous block (drop → create → append waves; sync spill reads, no
  // awaits) so same-process readers never observe a half-swapped table. From
  // here until the completion promise exists (whose finally owns the spill),
  // any throw must release it - a leaked name would pin the file in the
  // liveSpills registry for the life of the process.
  try {
    onPhase?.("commit-text");
    if (db.listTables().includes(TABLE)) db.dropTable(TABLE, true);
    const textTable = db.createTable(TABLE, { ...TEXT_SCHEMA }, new IndexSpec().fts(CONTENT_COLUMN, { analyzer: ENGINE_DEFAULT_ANALYZER }));
    appendSpillSync(textTable, spill, chunkCount, undefined, onProgress);
    // Always - this table is never recreated after this point, embedder or
    // not, since the local index never gains a vector column any more.
    compact(textTable);
    const indexMs = Math.round(performance.now() - t0);

    const stats: IndexStats = {
      files,
      chunks: chunkCount,
      ...(truncatedFiles > 0 ? { truncatedFiles } : {}),
      ...(ignoredDirs.length > 0 ? { ignoredDirs } : {}),
      ...(duplicateFiles > 0 ? { duplicateFiles } : {}),
      ...(parseFailures > 0 ? { parseFailures } : {}),
      ...(parseBreakerTripped ? { parseBreakerTripped } : {}),
      maxFiles: caps.maxFiles,
      languages,
      // Always: the local table never gains a vector column, embedder or
      // not - only the platform manifest (written separately, below) ever
      // reports "building"/"ready".
      vectors: "none",
      indexMs,
    };
    writeManifest(indexDirPath, toManifest(stats, ENGINE_DEFAULT_ANALYZER));
    // From here the file state describes this tree. With a platform database
    // the table does not yet: the provisional manifest says a load is under
    // way, so a sync in the meantime waits instead of diffing against a table
    // that is about to be replaced, and a record of an earlier load cannot
    // outlive a load that fails (the failure removes this file).
    if (opts.hosted && platformAnalyzer) {
      writePlatformManifest(indexDirPath, toManifest({ ...stats, vectors: "building" }, platformAnalyzer, undefined, "hosted"));
    }
    writeFileState(indexDirPath, fileState);
    if (!opts.hosted) {
      // Nothing past stage 1 is ever needed without an account: the local
      // table is always lexical (find, plain sql), and an `embedder` passed
      // in this case would only be a caller's mistake - there is nowhere for
      // its vectors to go. See the header note above `EMBEDDING_COLUMN`.
      spill.release();
      return { text: stats, completion: Promise.resolve(stats) };
    }

    // --- stage 2: embed for the platform's client-vector column, then load it ---
    // The LOCAL table never gains a vector column - it stays the stage-1
    // keyword table for the life of the index, so `find` and plain `sql` are
    // always lexical, fast, and account-free (the owner's decision,
    // 2026-09-09: "locally is always lexical ... all vector search happens on
    // the cloud"). `embedder` here exists for exactly one reason:
    // `--embed-provider local` asks THIS machine to compute the vectors the
    // PLATFORM table's embedding column carries, rather than the platform's
    // own model. Its failure only affects that column (the platform table
    // loads keyword-only instead); the local index is untouched either way.
    // `completion` must never reject; its finally owns the spill from here on.
    const completion = (async () => {
      let dim: number | undefined;
      try {
        if (embedder) {
          try {
            onPhase?.("embed");
            const tEmbed = performance.now();
            dim =
              chunkCount === 0
                ? await embedder.dim() // no chunks to embed - just size the schema
                : await embedSpill(spill, embedder, chunkCount, onProgress);
            stats.embedMs = Math.round(performance.now() - tEmbed);
          } catch (err) {
            dim = undefined;
            stats.embedError = (err as Error).message;
          }
        }
        if (opts.hosted && platformAnalyzer) {
          try {
            stats.hosted = await loadPlatform(opts, opts.hosted, platformAnalyzer, scanned, embedder && dim !== undefined ? { embedder, dim } : undefined, stats);
          } catch (err) {
            stats.hostedError = (err as Error).message;
            // No record of the table survives a failed load: the next sync
            // reports it missing and a build reloads it, instead of trusting
            // a manifest from before this attempt.
            try {
              removePlatformManifest(indexDirPath);
            } catch {
              /* the disk is the problem then; nothing to record on */
            }
          }
        }
      } finally {
        spill.release();
      }
      return stats;
    })();
    return { text: { ...stats }, completion };
  } catch (err) {
    spill.release();
    throw err;
  }
}

// --- scan + chunk ------------------------------------------------------------------

/** What the walk produced: the chunk spill and the counts the stats need. */
interface Scanned {
  spill: Spill;
  files: number;
  chunkCount: number;
  languages: Record<string, number>;
  fileState: FileState;
  truncatedFiles: number;
  /** Directories `.gitignore` kept out of the walk (see `WalkResult`). */
  ignoredDirs: string[];
  /** Candidate files whose content was byte-identical to one already chunked
   * in this walk, and so were not chunked again. */
  duplicateFiles: number;
  /** Files whose parse failed, and so were chunked as fixed windows. */
  parseFailures: number;
  /** Whether the parse breaker tripped, taking every later file in this run
   * down the fixed-window path too. */
  parseBreakerTripped: boolean;
}

/** Walk order, restated so a canonical choice does not depend on a map's key
 * order: shallowest first, then lexicographic - the same rule `walkRepo` sorts
 * by, so the path the build chunked is the path a later sync agrees on. */
function shallowFirst(a: string, b: string): number {
  const depth = a.split("/").length - b.split("/").length;
  return depth !== 0 ? depth : a.localeCompare(b);
}

/** The paths that actually carry chunks: one per distinct content, the
 * shallowest. Every other path holding that content was skipped at chunk time,
 * so it has no rows in either table.
 *
 * This is what makes an incremental sync correct in the presence of duplicate
 * content. The raw diff is per path, and a path is not the unit the index is
 * keyed on once duplicates collapse: deleting the shallowest copy of a file
 * that also exists in a worktree does not remove that content from the tree,
 * it PROMOTES the surviving copy - which has no rows yet, is byte-identical to
 * what it was, and would therefore look unchanged to a per-path diff. Diffing
 * canonical sets instead makes the promotion an addition and the demotion a
 * deletion, which is exactly what the tables need. */
function canonicalPaths(files: Record<string, FileEntry>): Set<string> {
  const seenHashes = new Set<string>();
  const canonical = new Set<string>();
  for (const path of Object.keys(files).sort(shallowFirst)) {
    const hash = files[path].hash;
    if (!hash || seenHashes.has(hash)) continue;
    seenHashes.add(hash);
    canonical.add(path);
  }
  return canonical;
}

/** Paths that may hold rows: the canonical ones, plus any a failed sync marked
 * unapplied. An unapplied path's row state is by definition unknown - that is
 * what the marker means - and the apply deletes before it appends, so treating
 * it as possibly-present is both safe and what makes a retry re-apply it.
 *
 * They need naming separately because `canonicalPaths` cannot include them:
 * every unapplied entry carries the same empty hash, so they would all collide
 * on it and only the first would come back. */
function pathsThatMayHoldRows(files: Record<string, FileEntry>): Set<string> {
  const paths = canonicalPaths(files);
  for (const [path, entry] of Object.entries(files)) {
    if (entry.hash === UNAPPLIED_ENTRY.hash) paths.add(path);
  }
  return paths;
}

/** The per-path diff re-expressed over the paths that carry chunks.
 *
 * Three ways a canonical path needs work, and they need different signals, so
 * neither one alone is enough:
 *
 *   - it is new to the tree, or a failed sync left it unapplied → its content
 *     is not in the tables, or may not be;
 *   - its content changed → the hash moved, which is the ordinary case;
 *   - its content did NOT change but it was not canonical before → a shallower
 *     copy went away and this one was PROMOTED. The hash is identical, so a
 *     hash comparison cannot see it; only canonical membership can. Miss this
 *     and deleting one of two identical files removes that content from the
 *     index while a copy of the file is still sitting in the tree.
 *
 * `beforeCanonical` names the paths whose chunks the tables already hold,
 * when that is not `prev`'s canonical set: a `prev` with paths marked
 * unapplied makes a copy of theirs look canonical though no table holds its
 * chunks. */
function effectiveDiff(
  prev: FileState,
  next: FileState,
  beforeCanonical: Set<string> = canonicalPaths(prev.files),
): { added: string[]; changed: string[]; deleted: string[] } {
  const beforeRows = pathsThatMayHoldRows(prev.files);
  const after = canonicalPaths(next.files);
  const added: string[] = [];
  const changed: string[] = [];
  const deleted: string[] = [];
  for (const path of after) {
    const before = prev.files[path];
    if (!before) added.push(path);
    else if (before.hash !== next.files[path].hash) changed.push(path);
    else if (!beforeCanonical.has(path)) added.push(path);
  }
  for (const path of beforeRows) if (!after.has(path)) deleted.push(path);
  return { added, changed, deleted };
}

/** The paths whose row in the platform's record (RECORD_FILES_TABLE) moves
 * from `prev` to `next`: the paths whose chunks move (`touched`, first), and
 * every other path that came, went or changed hash. The record holds every
 * file of the tree, duplicates included, so a copy that carries no chunks
 * still has to reach it: a record left naming a deleted copy would read as
 * holding that content when the copy comes back, and nothing would apply it. */
function recordPaths(prev: FileState, next: FileState, touched: string[]): string[] {
  const paths = new Set(touched);
  for (const [path, entry] of Object.entries(next.files)) if (prev.files[path]?.hash !== entry.hash) paths.add(path);
  for (const path of Object.keys(prev.files)) if (next.files[path] === undefined) paths.add(path);
  return [...paths];
}

/** Walk the tree and spool every chunk to the spill. The whole tree spools
 * before any table is touched, in both places, so the previous index serves
 * queries all through the walk, and a failure here (full disk, racing
 * deletes) costs nothing - the spill is released and the error surfaces. */
async function scanToSpill(opts: IndexOptions, caps: IndexCaps): Promise<Scanned> {
  const { root, indexDirPath, onPhase, onProgress } = opts;

  onPhase?.("scan");
  const scan = walkRepo(root, { respectGitignore: opts.respectGitignore, include: opts.include });
  const walked = scan.files.filter(
    (f) => shouldIndexFile(f.path) && f.size <= caps.maxFileBytes,
  );
  const taken = walked.slice(0, caps.maxFiles);
  const truncatedFiles = walked.length - taken.length;
  const ignoredDirs = scan.ignoredDirs;

  onPhase?.("chunk");
  mkdirSync(indexDirPath, { recursive: true });
  sweepStaleSpills(indexDirPath);
  const spill = newSpill(indexDirPath);
  const languages: Record<string, number> = {};
  const fileState = emptyFileState();
  let files = 0;
  let chunkCount = 0;
  // Content already chunked in this walk, hash → the path it was chunked
  // under. `taken` is shallow-first, so the first path to carry a hash is the
  // shallowest one and becomes canonical: a file shared with an agent worktree
  // or a second checkout is indexed under the main tree's path, and the copy
  // costs nothing. Only files a branch actually changed differ in content, and
  // those are chunked normally under their own path.
  const canonical = new Map<string, string>();
  let duplicateFiles = 0;
  try {
    const chunkWriter = guardedWriter(spill.chunksPath);
    try {
      for (let i = 0; i < taken.length; i++) {
        let buf: Buffer;
        try {
          buf = readFileSync(join(root, taken[i].path));
        } catch {
          continue; // racing deletes are fine - index what's readable
        }
        // Every readable candidate is fingerprinted (binary ones too, so a later
        // sync's stat walk doesn't keep rediscovering them as "added"). A
        // duplicate is fingerprinted for the same reason: the sync has to know
        // it was seen and decided about, not treat it as new every time.
        const hash = hashContent(buf);
        fileState.files[taken[i].path] = {
          size: taken[i].size,
          mtimeMs: taken[i].mtimeMs,
          hash,
        };
        if (looksBinary(buf)) continue;
        if (canonical.has(hash)) {
          duplicateFiles++;
          continue;
        }
        canonical.set(hash, taken[i].path);
        const fileChunks = await chunkFile(taken[i].path, buf.toString("utf8"));
        if (fileChunks.length === 0) continue;
        files++;
        chunkCount += fileChunks.length;
        for (const c of fileChunks) {
          languages[c.lang || "other"] = (languages[c.lang || "other"] ?? 0) + 1;
          await chunkWriter.write(JSON.stringify(c) + "\n");
        }
        if (i % 50 === 0) onProgress?.(i, taken.length);
      }
      await chunkWriter.close();
    } catch (err) {
      chunkWriter.destroy();
      throw err;
    }
  } catch (err) {
    spill.release(); // previous index untouched - just clean up and surface
    throw err;
  }
  const parse = takeParseFailures();
  return {
    spill,
    files,
    chunkCount,
    languages,
    fileState,
    truncatedFiles,
    ignoredDirs,
    duplicateFiles,
    parseFailures: parse.failures,
    parseBreakerTripped: parse.breakerTripped,
  };
}

// --- the platform load -------------------------------------------------------------------

/** The analyzer a build creates the platform table with: the one asked for,
 * else the one the table already has (its manifest, provisional or final),
 * else the default for a first load. */
function platformAnalyzerFor(opts: IndexOptions, indexDirPath: string): Analyzer {
  if (opts.analyzer !== undefined) return opts.analyzer;
  const recorded = readPlatformManifest(indexDirPath);
  return recorded ? analyzerOf(recorded) : HOSTED_DEFAULT_ANALYZER;
}

/** Load the spilled chunks into the platform's chunks table in one pass after
 * the local stages: drop → create → append waves, from the spill the local
 * build replayed, so both tables hold the same rows. The table gets the FTS
 * index with `analyzer` and, when there are vectors, either a client-vector
 * column carrying the local embedder's vectors (`embedProvider: "local"`, the
 * vector spill already written by the local stage) with a cosine index, or a
 * platform-filled embedding column (which the platform indexes by itself - a
 * vector entry naming it is a 400). Replaces the provisional platform
 * manifest with the final one so a later sync can apply its diff to this
 * table too. Throws on a platform failure; the caller records it, removes the
 * manifest, and the local index stands. */
async function loadPlatform(
  opts: IndexOptions,
  hosted: HostedDb,
  analyzer: Analyzer,
  scanned: Scanned,
  vectors: { embedder: Embedder; dim: number } | undefined,
  stats: IndexStats,
): Promise<HostedLoadStats> {
  const { indexDirPath, onPhase, onProgress } = opts;
  const provider: EmbedProvider = opts.embedProvider ?? DEFAULT_HOSTED_EMBED_PROVIDER;
  const { spill, chunkCount } = scanned;

  const platform = provider === "platform";
  const dim = platform ? undefined : vectors?.dim;
  // Zero chunks ⇒ no vector spill was ever written and nothing is appended.
  if (dim !== undefined && chunkCount > 0) verifyVectorSpill(spill, chunkCount, dim);
  const columns = hostedColumns(platform ? { platform: true } : { dim });
  const indexes = hostedIndexes(analyzer, dim !== undefined);

  onPhase?.("load");
  const tLoad = performance.now();
  const meter = newHostedMeter();
  const tables = opts.registerDatabase ? await listTablesRegistering(hosted) : await hosted.listTables();

  // A table the platform keeps a record of is brought up to this tree by its
  // diff, whichever machine loaded it: a build here then costs the platform
  // only what changed. Not with client vectors (they were embedded here for
  // the whole tree already), and not when the table no longer fits what this
  // build asks for, or when the caller asked for a reload.
  if (!opts.reloadPlatform && dim === undefined && tables.includes(TABLE)) {
    const record = await readRecord(hosted, tables);
    if (record && recordFits(record.manifest, platform, opts.analyzer)) {
      const loadStats = await applyRecordDiff(indexDirPath, hosted, record.files, scanned, platform, meter, tLoad, onProgress);
      const counts = await Promise.all([hosted.querySql(PLATFORM_COUNTS_SQL), hosted.querySql(PLATFORM_LANGUAGES_SQL)]);
      // The recorded build's table, with this tree's counts and cap.
      const { truncatedFiles: _truncated, maxFiles: _cap, ...table } = record.manifest;
      writePlatformManifest(indexDirPath, {
        ...table,
        ...tableCounts(counts[0], counts[1]),
        ...truncationOf(stats),
        indexedAt: new Date().toISOString(),
        indexMs: stats.indexMs,
      });
      return loadStats;
    }
  }

  // A build replaces the platform table the way it replaces the local one:
  // the two are the same index, and a build is a full rebuild of both. The
  // record is opened first, so no record outlives the table it describes, and
  // a load that stops leaves a files table with no build row: a record no
  // sync or build trusts, never a table that reads as one loaded before the
  // platform kept a record.
  await openRecord(hosted, tables, meter, recordWriter(indexDirPath));
  if (tables.includes(TABLE)) {
    await hosted.dropTable(TABLE, true);
    meterHostedCall(meter, hosted);
  }
  await hosted.createTable(TABLE, columns, indexes);
  meterHostedCall(meter, hosted);
  // Where the platform embeds, a build of many chunks goes in one load job
  // (loadSpill) and a small one in appends (loadJobMinChunks); with client
  // vectors, always in append waves that carry them.
  if (chunkCount > 0 && platform && chunkCount >= loadJobMinChunks()) await loadSpill(hosted, spill);
  else if (chunkCount > 0) await appendSpillHosted(hosted, spill, chunkCount, columns, dim, platform, meter, onProgress);

  const embedderInfo = platform
    ? { provider: PLATFORM_EMBEDDER_PROVIDER, model: PLATFORM_EMBEDDER_MODEL }
    : vectors && dim !== undefined
      ? localEmbedderInfo(vectors.embedder, dim)
      : undefined;
  const vectorState: VectorState = platform || dim !== undefined ? "ready" : "none";
  // The record of what the table now holds, written after the load so that a
  // load that fails leaves it unfinished.
  await closeRecord(hosted, scanned.fileState, toManifest({ ...stats, vectors: vectorState }, analyzer, embedderInfo, "hosted"), meter);
  const loadStats: HostedLoadStats = { ...meter, loadWallMs: Math.round(performance.now() - tLoad) };
  writePlatformManifest(indexDirPath, toManifest({ ...stats, vectors: vectorState, hosted: loadStats }, analyzer, embedderInfo, "hosted"));
  return loadStats;
}

// --- the platform's record of its table ---------------------------------------------

/** The platform database's own record of what its chunks table holds: every
 * file of the tree the table was last brought up to, by path and content
 * hash, one row a path. With it, a machine that has no index directory of its
 * own (a fresh CI runner, a new checkout) diffs its tree against the record
 * and applies only that diff to the table, instead of reloading the table.
 * A hash of "" marks a path a sync was applying when it stopped: its rows are
 * unknown, so the next build or sync re-applies it (UNAPPLIED_ENTRY). Such a
 * mark names its `writer` (recordWriter), so a sync clears its own marks and
 * not those of another checkout's sync still under way. */
export const RECORD_FILES_TABLE = "index_files";
/** The record's other half: the platform manifest of the build that loaded
 * the chunks table (its analyzer and who fills its vectors), as one JSON row.
 * Written last by a build and dropped first by the next, so its presence says
 * RECORD_FILES_TABLE describes the chunks table, and a files table without it
 * says the record was left unfinished. */
export const RECORD_BUILD_TABLE = "index_build";
const RECORD_FILES_COLUMNS: JsonColumn[] = [
  { name: "path", type: "large_utf8" },
  { name: "hash", type: "large_utf8" },
  { name: "writer", type: "large_utf8" },
];
const RECORD_BUILD_COLUMNS: JsonColumn[] = [{ name: "manifest", type: "large_utf8" }];
/** The record tables are read whole, by path: no index is declared. */
const NO_INDEXES: HostedIndexes = { fts: [] };
/** Record rows per append request and per page read back. A row is a path and
 * a hash, so a page is a few hundred kilobytes. */
const RECORD_PAGE_ROWS = 5000;
/** A mark another checkout left is cleared by a later writer of its path only
 * past this age: a younger one may be that checkout's sync still under way,
 * which would delete the path's rows after the later writer appended them. */
const STALE_MARK_MS = 24 * 60 * 60 * 1000;

/** Who writes a record mark, as its `writer` column says: this checkout, by
 * its host and index directory, and when the run began. A checkout's runs are
 * already kept from overlapping by its index lock, which is per host and index
 * directory, so a mark of its own from an earlier run is one that ended; any
 * other checkout's may still be in flight. */
function recordWriter(indexDirPath: string): string {
  const checkout = createHash("sha1").update(`${hostname()}\0${resolve(indexDirPath)}`).digest("hex").slice(0, 16);
  return `${checkout}@${Date.now()}`;
}

/** The marks a writer clears beside its own once it has re-applied the
 * marked paths: those its checkout left in an earlier run, those older than
 * STALE_MARK_MS, and any whose writer this version does not read. Another
 * checkout's young mark stays, so its path reads as unapplied until that
 * checkout clears it or it ages out. */
function clearableMarks(marks: Map<string, string[]>, writer: string): string[] {
  const [checkout] = writer.split("@");
  const clear = new Set([writer]);
  for (const writers of marks.values()) {
    for (const w of writers) {
      const [other, at] = w.split("@");
      const since = at === undefined || at === "" ? NaN : Number(at);
      if (other === checkout || !Number.isFinite(since) || Date.now() - since > STALE_MARK_MS) clear.add(w);
    }
  }
  return [...clear];
}

/** The record's files table, read back: the file state it records, `held`,
 * the paths it vouches carry their content's chunks in the table, and
 * `marks`, the writers of each marked path's marks. */
interface RecordFiles {
  state: FileState;
  held: Set<string>;
  marks: Map<string, string[]>;
}

/** The platform's record, when both of its tables are there and it reads back
 * whole: the build's manifest and the file state it records. `undefined` when
 * there is none, or none this version can use. */
async function readRecord(hosted: HostedDb, tables: string[]): Promise<{ manifest: Manifest; files: RecordFiles } | undefined> {
  if (!tables.includes(RECORD_BUILD_TABLE) || !tables.includes(RECORD_FILES_TABLE)) return undefined;
  const manifest = await readRecordManifest(hosted);
  if (!manifest) return undefined;
  const total = Number((await hosted.querySql(`SELECT COUNT(*) AS n FROM ${RECORD_FILES_TABLE}`))[0]?.n ?? 0);
  const state = emptyFileState();
  const hashes = new Map<string, Set<string>>();
  const marks = new Map<string, string[]>();
  let read = 0;
  // The first page is read even when the record holds no files, so an empty
  // files table an earlier version wrote is told apart too: a build from it
  // would append rows its schema refuses.
  for (let offset = 0; offset === 0 || offset < total; offset += RECORD_PAGE_ROWS) {
    const rows = await readRecordPage(hosted, offset);
    if (!rows) return undefined;
    foldRecordRows(state, hashes, marks, rows);
    read += rows.length;
  }
  return read === total ? { manifest, files: { state, held: recordHeld(state, hashes), marks } } : undefined;
}

/** The record's build row: the manifest of the build that loaded the chunks
 * table, or `undefined` when there is not exactly one this version can use. */
async function readRecordManifest(hosted: HostedDb): Promise<Manifest | undefined> {
  const build = await hosted.querySql(`SELECT manifest FROM ${RECORD_BUILD_TABLE}`);
  if (build.length !== 1) return undefined;
  let manifest: Manifest;
  try {
    manifest = JSON.parse(String(build[0].manifest)) as Manifest;
  } catch {
    return undefined;
  }
  // JSON that parses to null, a number or a list is no manifest either.
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return undefined;
  if (manifest.version !== INDEX_FORMAT_VERSION || manifest.table !== TABLE || manifest.origin !== "hosted") return undefined;
  // An analyzer no version writes would be copied into this machine's
  // platform manifest by a build from the record, and never compare equal.
  if (manifest.analyzer !== undefined && !isAnalyzer(manifest.analyzer)) return undefined;
  return manifest;
}

/** How the chunks table the record describes differs from the one `local`
 * (this machine's platform manifest) says it loaded: its vectors, who fills
 * them and at what width, or its analyzer. `undefined` when it does not. A
 * build elsewhere that recreated the table with other settings leaves the two
 * apart, and rows encoded for the old table do not fit the new one. */
function recordedTableMoved(recorded: Manifest, local: Manifest): string | undefined {
  const vectorsOf = (m: Manifest) =>
    m.vectors === "ready" ? `${m.embedder?.provider ?? "?"}/${m.embedder?.model ?? "?"}${m.embedder?.dim !== undefined ? ` (${m.embedder.dim}d)` : ""}` : `vectors ${m.vectors}`;
  if (vectorsOf(recorded) !== vectorsOf(local)) return `vectors: recorded ${vectorsOf(recorded)}, here ${vectorsOf(local)}`;
  if (analyzerOf(recorded) !== analyzerOf(local)) return `analyzer: recorded ${analyzerOf(recorded)}, here ${analyzerOf(local)}`;
  return undefined;
}

/** The files the record holds, read page by page to its end: a sync reads it
 * whole to diff the platform's table against it, and a tree of up to
 * RECORD_PAGE_ROWS files costs one read. `undefined` for a files table an
 * earlier version wrote (see readRecordPage). */
async function readRecordFiles(hosted: HostedDb): Promise<RecordFiles | undefined> {
  const state = emptyFileState();
  const hashes = new Map<string, Set<string>>();
  const marks = new Map<string, string[]>();
  for (let offset = 0; ; offset += RECORD_PAGE_ROWS) {
    const rows = await readRecordPage(hosted, offset);
    if (!rows) return undefined;
    foldRecordRows(state, hashes, marks, rows);
    if (rows.length < RECORD_PAGE_ROWS) return { state, held: recordHeld(state, hashes), marks };
  }
}

/** One page of the record's files, or `undefined` when its files table is one
 * written before marks named their writer: it has no `writer` column, so this
 * version can neither read its marks nor add its own, and a build replaces it.
 * The table's schema is asked only when the read fails, so a current record
 * costs no more; any other failure is thrown. */
async function readRecordPage(hosted: HostedDb, offset: number): Promise<RowRecord[] | undefined> {
  try {
    return await hosted.querySql(`SELECT path, hash, writer FROM ${RECORD_FILES_TABLE} ORDER BY path, hash, writer LIMIT ${RECORD_PAGE_ROWS} OFFSET ${offset}`);
  } catch (err) {
    if (await filesTableHasNoWriter(hosted)) return undefined;
    throw err;
  }
}

/** Whether the record's files table is one an earlier version wrote, with no
 * `writer` column: asked after a read of it fails, to tell that schema apart
 * from a failure that leaves the record's marks unknown. */
async function filesTableHasNoWriter(hosted: HostedDb): Promise<boolean> {
  const fields = (await hosted.schema(RECORD_FILES_TABLE).catch(() => undefined)) as unknown;
  return Array.isArray(fields) && !fields.some((f) => (f as { name?: unknown } | null)?.name === "writer");
}

/** Record rows into `state`. A path can have two rows while a sync rewrites
 * it (see recordApplied): one marked unapplied wins, and two hashes that
 * disagree read as unapplied. `hashes` keeps every content hash a path's rows
 * name, those a mark hides from `state` included, and `marks` the writer of
 * every mark. */
function foldRecordRows(state: FileState, hashes: Map<string, Set<string>>, marks: Map<string, string[]>, rows: RowRecord[]): void {
  for (const row of rows) {
    const path = String(row.path);
    const hash = String(row.hash ?? "");
    const seen = state.files[path];
    state.files[path] = seen && seen.hash !== hash ? UNAPPLIED_ENTRY : { size: UNAPPLIED_ENTRY.size, mtimeMs: UNAPPLIED_ENTRY.mtimeMs, hash };
    if (hash === UNAPPLIED_ENTRY.hash) {
      const writers = marks.get(path);
      const writer = String(row.writer ?? "");
      if (writers) writers.push(writer);
      else marks.set(path, [writer]);
      continue;
    }
    const known = hashes.get(path);
    if (known) known.add(hash);
    else hashes.set(path, new Set([hash]));
  }
}

/** The paths the record vouches carry their content's chunks: canonical
 * among every hash its rows name, and not marked unapplied. A marked path
 * keeps the hash it had beside its mark, and may have carried that content
 * when its sync stopped, so a later copy of it is not vouched for: canonical
 * in `state` alone, that copy would read as holding chunks no table has. */
function recordHeld(state: FileState, hashes: Map<string, Set<string>>): Set<string> {
  const seenHashes = new Set<string>();
  const held = new Set<string>();
  for (const path of [...hashes.keys()].sort(shallowFirst)) {
    let carries = false;
    for (const hash of hashes.get(path)!) {
      if (seenHashes.has(hash)) continue;
      seenHashes.add(hash);
      carries = true;
    }
    if (carries && state.files[path].hash !== UNAPPLIED_ENTRY.hash) held.add(path);
  }
  return held;
}

/** The paths whose rows in the platform's table this machine's `local` state
 * cannot vouch for, because the record says otherwise: a hash the record
 * holds differently (an unapplied mark included), a path only one of the two
 * has, or a content the two carry under different copies. Another checkout's
 * build or sync moves the record, and with it the table, without this
 * machine's state seeing it; diffed as unapplied, each of these paths is
 * re-applied from this tree. */
function recordDrift(local: FileState, recorded: FileState): string[] {
  const localCanonical = canonicalPaths(local.files);
  const recordedCanonical = canonicalPaths(recorded.files);
  const drift: string[] = [];
  for (const path of new Set([...Object.keys(local.files), ...Object.keys(recorded.files)])) {
    if (local.files[path]?.hash !== recorded.files[path]?.hash || localCanonical.has(path) !== recordedCanonical.has(path)) drift.push(path);
  }
  return drift;
}

/** Whether the recorded table is the one this build would create: the same
 * vectors (the platform's own, or none) and, when the caller names one, the
 * same analyzer. A table that is not is reloaded. */
function recordFits(manifest: Manifest, platform: boolean, analyzer: Analyzer | undefined): boolean {
  const platformVectors = manifest.vectors === "ready" && manifest.embedder?.provider === PLATFORM_EMBEDDER_PROVIDER;
  if (platform ? !platformVectors : manifest.vectors !== "none") return false;
  return analyzer === undefined || analyzer === analyzerOf(manifest);
}

/** Write the whole record: the build row dropped, the files table replaced,
 * then the build row written last. `tables` lists the database as it is. */
async function writeRecord(hosted: HostedDb, tables: string[], state: FileState, manifest: Manifest, meter: HostedMeter): Promise<void> {
  await openRecord(hosted, tables, meter);
  await closeRecord(hosted, state, manifest, meter);
}

/** The record's first half: the build row dropped and the files table
 * replaced by one holding only the marks another checkout's sync may still
 * be applying (see clearableMarks), which would otherwise outlive the reload
 * and delete rows it loaded. Until closeRecord, the database holds a files
 * table with no build row, which says the record is unfinished. A table under
 * either name that does not read as this index's record is replaced all the
 * same, with a warning naming it: the names are this index's. `writer` is
 * the reload's own (recordWriter); without one, nothing is carried. */
async function openRecord(hosted: HostedDb, tables: string[], meter: HostedMeter, writer?: string): Promise<void> {
  const strange = await strangeRecordTables(hosted, tables);
  for (const { table, why } of strange) {
    console.error(yellow(`! the platform database's ${table} table does not read as this index's record (${why}) - it is replaced by this index's record`));
  }
  let inFlight: Array<{ path: string; hash: string; writer: string }> = [];
  if (writer && tables.includes(RECORD_FILES_TABLE) && !strange.some((s) => s.table === RECORD_FILES_TABLE)) {
    // A files table with no writer column (an earlier version's) has no mark
    // this version could tell is in flight, and carries none. Any other
    // failure is thrown before anything is dropped: the marks it could not
    // read may be another checkout's sync still under way.
    let read: RowRecord[];
    try {
      read = await hosted.querySql(`SELECT path, hash, writer FROM ${RECORD_FILES_TABLE} WHERE hash = ''`);
    } catch (err) {
      if (!(await filesTableHasNoWriter(hosted))) throw err;
      read = [];
    }
    const rows = read.filter((row) => String(row.hash ?? "") === UNAPPLIED_ENTRY.hash);
    const marks = new Map<string, string[]>();
    for (const row of rows) marks.set(String(row.path), [...(marks.get(String(row.path)) ?? []), String(row.writer ?? "")]);
    const cleared = new Set(clearableMarks(marks, writer));
    inFlight = rows.filter((row) => !cleared.has(String(row.writer ?? ""))).map((row) => ({ path: String(row.path), hash: UNAPPLIED_ENTRY.hash, writer: String(row.writer) }));
  }
  if (tables.includes(RECORD_BUILD_TABLE)) {
    await hosted.dropTable(RECORD_BUILD_TABLE, true);
    meterHostedCall(meter, hosted);
  }
  if (tables.includes(RECORD_FILES_TABLE)) {
    await hosted.dropTable(RECORD_FILES_TABLE, true);
    meterHostedCall(meter, hosted);
  }
  await hosted.createTable(RECORD_FILES_TABLE, RECORD_FILES_COLUMNS, NO_INDEXES);
  meterHostedCall(meter, hosted);
  await appendRecordRows(hosted, inFlight, meter);
}

/** The tables under the record's names, of those `tables` lists, whose rows
 * do not read as this index's record, each with why: a build row that is not
 * a manifest of this index's table, or a files row that is not a path and a
 * content hash. A build row of this index's vouches for the files table
 * beside it, which only this index writes before it; an empty table loses
 * nothing when it is replaced and is not named. One read of a few rows each. */
async function strangeRecordTables(hosted: HostedDb, tables: string[]): Promise<Array<{ table: string; why: string }>> {
  const strange: Array<{ table: string; why: string }> = [];
  // A table read only fails as a stranger's when its schema lacks a column
  // the read names; any other failure is thrown, as the record it may be
  // still holds marks a reload must carry.
  const sample = async (table: string, columns: string[]): Promise<RowRecord[] | string> => {
    try {
      return await hosted.querySql(`SELECT ${columns.join(", ")} FROM ${table} LIMIT 2`);
    } catch (err) {
      const fields = (await hosted.schema(table).catch(() => undefined)) as unknown;
      const names = Array.isArray(fields) ? fields.map((f) => (f as { name?: unknown } | null)?.name) : undefined;
      if (names && columns.some((c) => !names.includes(c))) return `unreadable as one: ${(err as Error).message}`;
      throw err;
    }
  };
  let buildVouches = false;
  if (tables.includes(RECORD_BUILD_TABLE)) {
    const rows = await sample(RECORD_BUILD_TABLE, ["manifest"]);
    if (typeof rows === "string") strange.push({ table: RECORD_BUILD_TABLE, why: rows });
    else if (rows.some((row) => !isRecordManifest(row.manifest))) strange.push({ table: RECORD_BUILD_TABLE, why: `a row is not a manifest of the ${TABLE} table` });
    else buildVouches = rows.length > 0;
  }
  if (tables.includes(RECORD_FILES_TABLE) && !buildVouches) {
    const rows = await sample(RECORD_FILES_TABLE, ["path", "hash"]);
    if (typeof rows === "string") strange.push({ table: RECORD_FILES_TABLE, why: rows });
    else if (rows.some((row) => typeof row.path !== "string" || row.path === "" || typeof row.hash !== "string" || !RECORD_HASH.test(row.hash))) {
      strange.push({ table: RECORD_FILES_TABLE, why: "a row is not a path and a content hash" });
    }
  }
  return strange;
}

/** A record row's hash: a file's content hash, or "" for a path being applied. */
const RECORD_HASH = /^(?:[0-9a-f]{40})?$/;

/** Whether a build row's `manifest` is one this index wrote, of any version:
 * JSON of an object naming the chunks table, from a platform build. */
function isRecordManifest(value: unknown): boolean {
  try {
    const manifest = JSON.parse(String(value)) as Partial<Manifest> | null;
    return typeof manifest === "object" && manifest !== null && manifest.table === TABLE && manifest.origin === "hosted";
  } catch {
    return false;
  }
}

/** The record's second half: every file's row, then the build row last. */
async function closeRecord(hosted: HostedDb, state: FileState, manifest: Manifest, meter: HostedMeter): Promise<void> {
  await appendRecordRows(hosted, Object.entries(state.files).map(([path, entry]) => ({ path, hash: entry.hash, writer: "" })), meter);
  await hosted.createTable(RECORD_BUILD_TABLE, RECORD_BUILD_COLUMNS, NO_INDEXES);
  meterHostedCall(meter, hosted);
  await hosted.appendRows(RECORD_BUILD_TABLE, [{ manifest: JSON.stringify({ ...manifest, origin: "hosted" }) }]);
  meterHostedCall(meter, hosted);
}

async function appendRecordRows(hosted: HostedDb, rows: Array<{ path: string; hash: string; writer: string }>, meter: HostedMeter): Promise<void> {
  for (let i = 0; i < rows.length; i += RECORD_PAGE_ROWS) {
    await hosted.appendRows(RECORD_FILES_TABLE, rows.slice(i, i + RECORD_PAGE_ROWS));
    meterHostedCall(meter, hosted);
  }
}

/** Before a diff reaches the chunks table: its paths are recorded as being
 * applied by `writer`, beside their current rows, so a diff that stops
 * partway is re-applied by the next build or sync on any machine. */
async function recordApplying(hosted: HostedDb, touched: string[], writer: string, meter: HostedMeter): Promise<void> {
  await appendRecordRows(hosted, touched.map((path) => ({ path, hash: UNAPPLIED_ENTRY.hash, writer })), meter);
}

/** After a diff reached the chunks table: each touched path's earlier row
 * goes, its new one (none for a path that left the tree) is added, and only
 * then the marks of the writers in `clear` go (see clearableMarks). Another
 * checkout's mark, still in flight, stays: its sync may yet delete the rows
 * this one appended. At every step in between, a path that still has a mark
 * reads as unapplied. */
async function recordApplied(hosted: HostedDb, touched: string[], next: FileState, clear: string[], meter: HostedMeter): Promise<void> {
  const predicates = stalePredicates(touched);
  for (const predicate of predicates) {
    await hosted.deleteWhere(RECORD_FILES_TABLE, `(${predicate}) AND hash <> ''`);
    meterHostedCall(meter, hosted);
  }
  const present = touched.filter((path) => next.files[path] !== undefined);
  await appendRecordRows(hosted, present.map((path) => ({ path, hash: next.files[path].hash, writer: "" })), meter);
  if (clear.length === 0) return;
  const writers = clear.map((w) => `'${w.replace(/'/g, "''")}'`).join(",");
  for (const predicate of predicates) {
    await hosted.deleteWhere(RECORD_FILES_TABLE, `(${predicate}) AND hash = '' AND writer IN (${writers})`);
    meterHostedCall(meter, hosted);
  }
}

/** A build on a machine with no index of its own, into a table the platform
 * keeps a record of: the tree's diff against the record, applied to the table
 * alone (the local index was just built whole), and recorded. The changed
 * files' chunks are taken from the build's spill. */
async function applyRecordDiff(
  indexDirPath: string,
  hosted: HostedDb,
  recorded: RecordFiles,
  scanned: Scanned,
  platform: boolean,
  meter: HostedMeter,
  tLoad: number,
  onProgress?: (done: number, total: number) => void,
): Promise<HostedLoadStats> {
  const effective = effectiveDiff(recorded.state, scanned.fileState, recorded.held);
  const touched = [...effective.added, ...effective.changed, ...effective.deleted];
  const reconciled = recordPaths(recorded.state, scanned.fileState, touched);
  const writer = recordWriter(indexDirPath);
  let chunksAdded = 0;
  if (touched.length > 0) {
    await recordApplying(hosted, touched, writer, meter);
    const fresh = new Set([...effective.added, ...effective.changed]);
    const subset = newSpill(indexDirPath);
    try {
      const writer = guardedWriter(subset.chunksPath);
      try {
        for (const wave of spillWaves(scanned.spill, scanned.chunkCount)) {
          for (const chunk of wave.rows) {
            if (!fresh.has(chunk.path)) continue;
            chunksAdded++;
            await writer.write(JSON.stringify(chunk) + "\n");
          }
        }
        await writer.close();
      } catch (err) {
        writer.destroy();
        throw err;
      }
      const applied = await applyPlatformDiff(hosted, stalePredicates(touched), subset, chunksAdded, platform ? { platform: true } : {}, onProgress);
      meter.appendCalls += applied.appendCalls;
      if (applied.writeTokens !== undefined) meter.writeTokens = (meter.writeTokens ?? 0) + applied.writeTokens;
    } finally {
      subset.release();
    }
  }
  // Every file's row, duplicates' too, though only `touched` moved chunks.
  const clear = touched.length > 0 ? clearableMarks(recorded.marks, writer) : [];
  if (reconciled.length > 0) await recordApplied(hosted, reconciled, scanned.fileState, clear, meter);
  return { ...meter, loadWallMs: Math.round(performance.now() - tLoad), fromRecord: { files: touched.length, chunks: chunksAdded } };
}

/** `stats` with a second meter's calls added, timed from `tStart`, when the
 * first of the platform writes they count began. */
function withMeter(stats: HostedLoadStats, meter: HostedMeter, tStart: number): HostedLoadStats {
  const writeTokens = stats.writeTokens === undefined && meter.writeTokens === undefined ? undefined : (stats.writeTokens ?? 0) + (meter.writeTokens ?? 0);
  return {
    ...stats,
    appendCalls: stats.appendCalls + meter.appendCalls,
    ...(writeTokens === undefined ? {} : { writeTokens }),
    loadWallMs: Math.round(performance.now() - tStart),
  };
}

/** The truncation fields of a build's stats, as a manifest carries them. */
function truncationOf(stats: IndexStats): Pick<Manifest, "truncatedFiles" | "maxFiles"> {
  return stats.truncatedFiles ? { truncatedFiles: stats.truncatedFiles, maxFiles: stats.maxFiles } : {};
}

/** Load spilled chunks into the existing table (a build's, just created, or
 * a large sync's) by one load job from this machine's disk
 * (platform-load.ts), and wait for it; the rows file is removed either way. */
async function loadSpill(hosted: HostedDb, spill: Spill): Promise<void> {
  const rowsPath = spill.chunksPath.replace(/\.chunks\.ndjson$/, ".rows.ndjson");
  try {
    await writeRows(spill.chunksPath, rowsPath, toTextRow as (chunk: never) => TextRow);
    await loadRows(hosted, { table: TABLE, rowsPath, ifExists: "append" });
  } finally {
    rmSync(rowsPath, { force: true });
  }
}

/** The platform database's tables, on the stored account
 * (`registerDatabase`). A first build may name a database the account does
 * not have yet (`CX_DATABASE` naming a repository's shared index before
 * anything was loaded into it), whose tables cannot be listed (404): it is
 * registered on the account, and listed again. */
async function listTablesRegistering(hosted: HostedDb): Promise<string[]> {
  try {
    return await hosted.listTables();
  } catch (err) {
    if (!(err instanceof HostedError && err.status === HTTP_NOT_FOUND)) throw err;
    const { baseUrl, apiKey, database } = hosted.target;
    await createDatabase({ baseUrl, apiKey }, database, { fetch: hosted.fetchFn() });
    return hosted.listTables();
  }
}

/** The status the platform answers a database the account does not have. */
const HTTP_NOT_FOUND = 404;

/** Running totals of a hosted load's platform calls; `loadWallMs` is added
 * when the load ends. */
type HostedMeter = Omit<HostedLoadStats, "loadWallMs">;

const newHostedMeter = (): HostedMeter => ({ appendCalls: 0 });

/** Fold the client's telemetry of the call that just completed into the
 * meter: appends are counted, write tokens summed when the response carried
 * the header. Called right after each write, while `lastCall()` is that call. */
function meterHostedCall(meter: HostedMeter, hosted: HostedDb): void {
  const info = hosted.lastCall();
  if (!info) return;
  if (info.op === "append") meter.appendCalls++;
  if (info.writeTokens !== undefined) meter.writeTokens = (meter.writeTokens ?? 0) + info.writeTokens;
}

/** The chunks table's columns as the platform's `create_table` takes them:
 * the text schema (the same spellings the local table uses), plus the vector
 * column when there is one - client vectors of a known width, or an
 * embedding column the platform fills from `content`. */
function hostedColumns(vectors: { platform: true } | { dim?: number }): JsonColumn[] {
  const columns: JsonColumn[] = Object.entries(TEXT_SCHEMA).map(([name, type]) => ({ name, type }));
  if ("platform" in vectors) {
    columns.push({ name: EMBEDDING_COLUMN, type: { type: "embedding", source: [CONTENT_COLUMN] } });
  } else if (vectors.dim !== undefined) {
    columns.push({ name: EMBEDDING_COLUMN, type: { type: "vector", dim: vectors.dim } });
  }
  return columns;
}

/** The index declarations of a hosted chunks table. The analyzer is always
 * named, never left to the platform default, so the manifest records exactly
 * what the table has. A vector index is declared only for a client-vector
 * column: the platform indexes an embedding column by itself and rejects a
 * caller's declaration for it. */
function hostedIndexes(analyzer: Analyzer, clientVectors: boolean): HostedIndexes {
  return {
    fts: [{ column: CONTENT_COLUMN, analyzer }],
    ...(clientVectors ? { vector: [{ column: EMBEDDING_COLUMN, metric: VECTOR_METRIC }] } : {}),
  };
}

/** Replay a spill into the hosted table in APPEND_BATCH waves, each one
 * append request (one platform commit). Client vectors ride an Arrow IPC
 * stream, the only append encoding that carries a vector column; a
 * platform-embedded table takes the JSON envelope with the rows minus the
 * embedding column, which the platform fills. Async on purpose - there is no
 * same-process atomicity to keep over the network. */
async function appendSpillHosted(
  hosted: HostedDb,
  spill: Spill,
  expectedRows: number,
  columns: JsonColumn[],
  dim: number | undefined,
  platform: boolean,
  meter: HostedMeter,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  let appended = 0;
  for (const wave of spillWaves(spill, expectedRows, dim)) {
    if (platform) {
      await hosted.appendRows(TABLE, wave.rows.map(toTextRow));
    } else {
      // rowsToIpc takes the Float32Array views as they are - no boxing.
      await hosted.appendIpc(TABLE, rowsToIpc(columns, waveRows(wave, dim, (v) => v)));
    }
    meterHostedCall(meter, hosted);
    appended += wave.rows.length;
    onProgress?.(appended, expectedRows);
  }
}

// --- spill plumbing ------------------------------------------------------------

interface Spill {
  chunksPath: string;
  vectorsPath: string;
  /** Delete both files and drop them from the in-process live registry. */
  release(): void;
}

/** Basenames of spills owned by in-flight builds in this process; the stale
 * sweep never touches these. */
const liveSpills = new Set<string>();
let spillSeq = 0;

function newSpill(indexDirPath: string): Spill {
  const base = `${SPILL_OWNER}${++spillSeq}`;
  const names = [`${base}.chunks.ndjson`, `${base}.vectors.f32`];
  for (const n of names) liveSpills.add(n);
  const [chunksPath, vectorsPath] = names.map((n) => join(indexDirPath, n));
  return {
    chunksPath,
    vectorsPath,
    release() {
      for (const n of names) {
        liveSpills.delete(n);
        try {
          rmSync(join(indexDirPath, n), { force: true });
        } catch {
          /* best-effort - the stale sweep on the next build gets another try */
        }
      }
    },
  };
}

/** Remove leftover spills from crashed builds: this process's own dead files
 * immediately (anything not in the live registry), other processes' only
 * once older than STALE_SPILL_MS - a young foreign spill may be a live
 * backfill in another process. Best-effort. */
function sweepStaleSpills(indexDirPath: string): void {
  let names: string[];
  try {
    names = readdirSync(indexDirPath);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(SPILL_PREFIX) || liveSpills.has(name)) continue;
    try {
      if (!name.startsWith(SPILL_OWNER) && Date.now() - statSync(join(indexDirPath, name)).mtimeMs < STALE_SPILL_MS) {
        continue;
      }
      rmSync(join(indexDirPath, name), { force: true });
    } catch {
      /* raced another cleanup - fine */
    }
  }
}

/** A WriteStream wrapper that records async 'error' events and surfaces them
 * at the next write/close instead of crashing the process (an fs.WriteStream
 * 'error' with no listener is FATAL to Node, and most of a spill's lifetime
 * is spent awaiting the embedder, not awaiting stream events). */
function guardedWriter(path: string) {
  const stream: WriteStream = createWriteStream(path);
  let failure: Error | null = null;
  stream.on("error", (err) => {
    failure = err as Error;
  });
  return {
    async write(data: string | Buffer): Promise<void> {
      if (failure) throw failure;
      if (!stream.write(data)) {
        await once(stream, "drain"); // rejects if 'error' fires while waiting
      }
    },
    async close(): Promise<void> {
      if (failure) throw failure;
      stream.end();
      await once(stream, "close");
      if (failure) throw failure;
    },
    destroy(): void {
      stream.destroy();
    },
  };
}

/** Fully synchronous line iterator over an NDJSON spill (StringDecoder keeps
 * multi-byte UTF-8 intact across buffer boundaries). Sync on purpose: it runs
 * inside the atomic drop→create→append blocks, which must not await. */
function* readLinesSync(path: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(SPILL_READ_BUF_BYTES);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      carry += decoder.write(buf.subarray(0, n));
      let nl: number;
      while ((nl = carry.indexOf("\n")) >= 0) {
        yield carry.slice(0, nl);
        carry = carry.slice(nl + 1);
      }
    }
    carry += decoder.end();
    if (carry.length > 0) yield carry;
  } finally {
    closeSync(fd);
  }
}

/** Refuse a vector spill whose size is not exactly `expectedRows` rows of
 * `dim` floats: a silently short table is the one unrecoverable outcome, so
 * the check runs before any table is touched. */
function verifyVectorSpill(spill: Spill, expectedRows: number, dim: number): void {
  const size = statSync(spill.vectorsPath).size;
  if (size !== expectedRows * dim * F32_BYTES) {
    throw new Error(
      `vector spill holds ${size} bytes, expected ${expectedRows * dim * F32_BYTES} (${expectedRows} rows × ${dim}d)`,
    );
  }
}

/** One replay wave: up to APPEND_BATCH chunks and, when the build has
 * vectors, their packed f32 rows in the same order (row j at
 * `f32[j*dim .. (j+1)*dim)`). */
interface SpillWave {
  rows: Chunk[];
  f32?: Float32Array;
}

/** Replay a spill in APPEND_BATCH waves. With `dim` set, each wave is joined
 * with its packed f32 vectors from the vector spill (same order, same count -
 * verified). The generator body is synchronous between yields, so the local
 * consumer's drop→create→append block stays atomic to same-process readers,
 * while the hosted consumer awaits a network round trip per wave. Only the
 * in-flight wave is ever resident. */
function* spillWaves(spill: Spill, expectedRows: number, dim?: number): Generator<SpillWave> {
  let fd = -1;
  if (dim !== undefined) {
    verifyVectorSpill(spill, expectedRows, dim);
    fd = openSync(spill.vectorsPath, "r");
  }
  try {
    let replayed = 0;
    let rows: Chunk[] = [];
    const wave = (): SpillWave => {
      const out: SpillWave = { rows };
      if (dim !== undefined) {
        const want = rows.length * dim * F32_BYTES;
        // Own ArrayBuffer (not the pooled Buffer.alloc) so the f32 view is
        // 4-byte aligned regardless of wave size.
        const ab = new ArrayBuffer(want);
        const buf = Buffer.from(ab);
        let got = 0;
        while (got < want) {
          const n = readSync(fd, buf, got, want - got, null);
          if (n === 0) throw new Error(`vector spill truncated (wanted ${want} more bytes)`);
          got += n;
        }
        out.f32 = new Float32Array(ab);
      }
      replayed += rows.length;
      rows = [];
      return out;
    };
    for (const line of readLinesSync(spill.chunksPath)) {
      rows.push(JSON.parse(line) as Chunk);
      if (rows.length >= APPEND_BATCH) yield wave();
    }
    if (rows.length > 0) yield wave();
    if (replayed !== expectedRows) {
      throw new Error(`chunk spill replayed ${replayed} rows, expected ${expectedRows}`);
    }
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

/** A wave's rows as table rows: the text columns, plus the `embedding`
 * column when the wave carries vectors. `vector` shapes each row's f32 view
 * for the consumer - boxed to number[] for the engine binding, kept as the
 * view for the Arrow IPC encoder. */
function waveRows(wave: SpillWave, dim: number | undefined, vector: (v: Float32Array) => unknown): RowRecord[] {
  const f32 = wave.f32;
  if (dim === undefined || !f32) return wave.rows.map(toTextRow);
  return wave.rows.map((c, j) => ({ ...toTextRow(c), [EMBEDDING_COLUMN]: vector(f32.subarray(j * dim, (j + 1) * dim)) }));
}

/** Replay a spill into a local table in APPEND_BATCH waves - synchronously,
 * so the caller's drop→create→append block stays atomic to same-process
 * readers. The engine binding takes number[] rows, so one wave is boxed
 * transiently - bounded, unlike the whole-corpus number[][] this replaced. */
function appendSpillSync(
  table: { append(rows: RowRecord[]): void },
  spill: Spill,
  expectedRows: number,
  dim?: number,
  onProgress?: (done: number, total: number) => void,
): void {
  let appended = 0;
  for (const wave of spillWaves(spill, expectedRows, dim)) {
    table.append(waveRows(wave, dim, (v) => Array.from(v)));
    appended += wave.rows.length;
    onProgress?.(appended, expectedRows);
  }
}

/** Stream the chunk spill through the embedder in EMBED_BATCH waves, packing
 * f32 rows into the vector spill. Async is fine here: the previous table is
 * still serving queries. Returns the vector dimension; throws on a dim change
 * or count mismatch (before anything is dropped). */
async function embedSpill(
  spill: Spill,
  embedder: Embedder,
  total: number,
  onProgress?: (done: number, total: number) => void,
): Promise<number> {
  const out = guardedWriter(spill.vectorsPath);
  try {
    let dim: number | undefined;
    let done = 0;
    const batch: Chunk[] = [];

    const embedBatch = async () => {
      if (batch.length === 0) return;
      const texts = batch.map(embedText);
      let vectors: Float32Array;
      let d: number;
      if (embedder.embedToFloat32) {
        ({ vectors, dim: d } = await embedder.embedToFloat32(texts));
      } else {
        const rows = await embedder.embed(texts);
        d = rows[0]?.length ?? 0;
        vectors = Float32Array.from(rows.flat());
      }
      if (d <= 0 || vectors.length !== batch.length * d) {
        throw new Error(`embedder returned ${vectors.length} floats for ${batch.length} texts (dim ${d})`);
      }
      if (dim === undefined) dim = d;
      else if (dim !== d) throw new Error(`embedding dim changed mid-run: ${dim} → ${d}`);
      await out.write(Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength));
      done += batch.length;
      batch.length = 0;
      onProgress?.(Math.min(done, total), total);
      // Keep the chunk spill's mtime fresh: another process's stale sweep
      // judges foreign spills by age, and the chunk file goes cold the moment
      // the walk ends while this embed phase can run for hours.
      try {
        const now = new Date();
        utimesSync(spill.chunksPath, now, now);
      } catch {
        /* best-effort */
      }
    };

    const lines = createInterface({ input: createReadStream(spill.chunksPath) });
    for await (const line of lines) {
      batch.push(JSON.parse(line) as Chunk);
      if (batch.length >= EMBED_BATCH) await embedBatch();
    }
    await embedBatch();
    await out.close();
    if (done !== total || dim === undefined) {
      throw new Error(`embedding count mismatch: ${done} vectors for ${total} chunks`);
    }
    return dim;
  } catch (err) {
    out.destroy();
    throw err;
  }
}

// --- incremental sync --------------------------------------------------------

export interface SyncResult {
  action: "noop" | "synced";
  filesAdded: number;
  filesChanged: number;
  filesDeleted: number;
  chunksAdded: number;
  chunksRemoved: number;
  /** Post-sync totals. */
  files: number;
  chunks: number;
  /** Files still left un-indexed because the tree exceeds the file cap (0 when
   * the whole tree fits). Recomputed each sync so it tracks a growing repo. */
  truncatedFiles: number;
  /** Directories `.gitignore` kept out of this sync's walk, outermost-only.
   * Recomputed each sync, like `truncatedFiles`, so a `.gitignore` edit that
   * newly hides a subtree is reported the next time round. */
  ignoredDirs?: string[];
  vectors: VectorState;
  tookMs: number;
  /** Present when a platform database is configured: the platform-side cost
   * of its deletes and appends. */
  hosted?: HostedLoadStats;
}

export type SyncOutcome = SyncResult | { action: "rebuild-required"; reason: string };

const rebuildRequired = (reason: string): SyncOutcome => ({ action: "rebuild-required", reason });

/** Whether a `rebuild-required` outcome means a build is already in flight
 * (the local vector stage, or the platform load) rather than that the index
 * needs one: a caller that rebuilds on rebuild-required must wait on these,
 * unless it holds the index's lock (core/index-lock.ts) and no build of its
 * own is running, when the marker was left by a build that stopped before it
 * finished and a rebuild is the way out. */
export function syncInProgress(outcome: SyncOutcome): boolean {
  return outcome.action === "rebuild-required" && (outcome.reason === SYNC_REASON_VECTORS_BUILDING || outcome.reason === SYNC_REASON_PLATFORM_LOADING);
}

/** Bring the index up to date with the working tree by re-chunking (and
 * re-embedding) only the files that changed since the last index or sync.
 * Reports `rebuild-required` instead of guessing when incremental can't be
 * correct (no prior state, an in-flight vector backfill, or an embedder that
 * no longer matches the index). Fresh chunks spool through spills and are
 * embedded BEFORE any stale row is deleted, so an embed failure (which throws)
 * leaves the index exactly as it was.
 *
 * When a platform database is configured the same diff goes to its table too,
 * as delete-by-path-predicate plus append waves, started before the local
 * apply so both are in flight together. The platform table needs the record
 * this machine's build wrote (the platform manifest and the file state); a
 * table loaded elsewhere has no diff base here, and the outcome says so
 * rather than guessing; a table whose load is still running (provisional
 * manifest) or that was left behind by a build without the database (the
 * local manifest newer than the platform's) is reported for a build too. The
 * file state is written only once both sides have the diff and the recount is
 * in; a failure anywhere after the first table write marks the touched paths
 * unapplied so the next sync re-applies them to both. */
export async function syncRepo(opts: IndexOptions): Promise<SyncOutcome> {
  const { root, indexDirPath, embedder, onPhase, db } = opts;
  const hosted = opts.hosted;
  const provider: EmbedProvider = opts.embedProvider ?? DEFAULT_HOSTED_EMBED_PROVIDER;
  const caps = opts.caps ?? DEFAULT_CAPS;
  const t0 = performance.now();

  const manifest = readManifest(indexDirPath);
  const prev = readFileState(indexDirPath);
  if (!manifest || !prev || !db.listTables().includes(TABLE)) return rebuildRequired("no prior index state");
  if (manifest.vectors === "building") return rebuildRequired(SYNC_REASON_VECTORS_BUILDING);

  // The local index's analyzer: one built under another than the engine's
  // own is a rebuild - an index from before the engine bump is `ascii_lower`,
  // which the pinned engine no longer opens, and a build recreates it under
  // the engine's analyzer.
  const localAnalyzer = analyzerOf(manifest);
  if (localAnalyzer !== ENGINE_DEFAULT_ANALYZER) {
    return rebuildRequired(`analyzer changed (index: ${localAnalyzer}, this engine builds: ${ENGINE_DEFAULT_ANALYZER})`);
  }

  // The local index's vectors: a model switch is a rebuild.
  const hasVectors = manifest.vectors === "ready";
  if (hasVectors) {
    if (!embedder) return rebuildRequired("index has vectors but no embedder is configured");
    if (manifest.embedder && manifest.embedder.model !== embedder.model) {
      return rebuildRequired(`embedder changed (index: ${manifest.embedder.model}, current: ${embedder.model})`);
    }
  }

  // The platform table: it must be one this machine loaded, still exist, and
  // take the vectors the current settings produce. Who fills its vectors is
  // fixed by the table - a platform-embedded column takes no client vectors
  // and a client-vector column takes no platform text - so a provider switch
  // is a rebuild, and so is its analyzer: rows appended by a sync are
  // tokenized with the table's, whatever the caller now wants.
  let platformManifest: Manifest | undefined;
  let platformClientVectors = false;
  let platformTables: string[] = [];
  // Whether the platform keeps its record of the table, and the files it
  // records when it does.
  let platformRecorded = false;
  let recordedFiles: RecordFiles | undefined;
  if (hosted) {
    platformManifest = readPlatformManifest(indexDirPath);
    if (!platformManifest) {
      return rebuildRequired(
        `no record of the platform table in ${indexDirPath} (it was loaded from another machine, never loaded, or its last load failed) - a build syncs it from the platform's record, or loads it`,
      );
    }
    if (platformManifest.vectors === "building") return rebuildRequired(SYNC_REASON_PLATFORM_LOADING);
    // Every writer of both places leaves the platform manifest at least as
    // new as the local one (a build writes it last, a sync stamps both with
    // one time). A local manifest that is newer was written by a build or
    // sync without the database: that diff never reached the table and is
    // gone from the file state, so only a build can bring the table back.
    if (platformManifest.indexedAt < manifest.indexedAt) {
      return rebuildRequired(
        `the local index was written without --db after the platform table was loaded (local ${manifest.indexedAt}, platform ${platformManifest.indexedAt}) - a build reloads it`,
      );
    }
    platformTables = await hosted.listTables();
    if (!platformTables.includes(TABLE)) return rebuildRequired(`no ${TABLE} table on the platform database`);
    // A files table with no build row is a record a build or sync left
    // unfinished: a reload elsewhere may have stopped with the table empty or
    // partial. Nothing vouches for the table, so no sync writes over it.
    if (platformTables.includes(RECORD_FILES_TABLE) && !platformTables.includes(RECORD_BUILD_TABLE)) {
      return rebuildRequired(`the platform's record of the ${TABLE} table is unfinished (a build or sync of it stopped, or is still under way) - a build reloads it`);
    }
    const indexedPlatform = platformManifest.embedder?.provider === PLATFORM_EMBEDDER_PROVIDER;
    if (platformManifest.vectors === "ready") {
      if (indexedPlatform && provider !== "platform") {
        return rebuildRequired(`embedder changed (platform table: ${PLATFORM_EMBEDDER_PROVIDER}, current: ${embedder?.model ?? "none"})`);
      }
      if (!indexedPlatform && provider === "platform") {
        return rebuildRequired(`embedder changed (platform table: ${platformManifest.embedder?.model ?? "client vectors"}, current: ${PLATFORM_EMBEDDER_PROVIDER})`);
      }
      if (!indexedPlatform && !embedder) return rebuildRequired("platform table has client vectors but no embedder is configured");
      if (!indexedPlatform && embedder && platformManifest.embedder && platformManifest.embedder.model !== embedder.model) {
        return rebuildRequired(`embedder changed (platform table: ${platformManifest.embedder.model}, current: ${embedder.model})`);
      }
      platformClientVectors = !indexedPlatform;
    }
    const recordedAnalyzer = analyzerOf(platformManifest);
    if (opts.analyzer !== undefined && opts.analyzer !== recordedAnalyzer) {
      return rebuildRequired(`analyzer changed (platform table: ${recordedAnalyzer}, current: ${opts.analyzer})`);
    }
    // The checks above read this machine's manifest of the table; the
    // record's build row says how the table was built last, by whichever
    // checkout. One recreated elsewhere with other vectors or another
    // analyzer takes no rows encoded for the old one, so only a build can
    // bring this machine to it. Read beside the record's files, in one round.
    platformRecorded = platformTables.includes(RECORD_BUILD_TABLE) && platformTables.includes(RECORD_FILES_TABLE);
    if (platformRecorded) {
      const [recordedBuild, files] = await Promise.all([readRecordManifest(hosted), readRecordFiles(hosted)]);
      if (!recordedBuild) return rebuildRequired(`the platform's record of the ${TABLE} table has no build this version reads - a build reloads it`);
      if (!files) return rebuildRequired(`the platform's record of the ${TABLE} table was written by an earlier version (its files table has no writer column) - a build reloads it`);
      const moved = recordedTableMoved(recordedBuild, platformManifest);
      if (moved) return rebuildRequired(`the platform table was rebuilt elsewhere with other settings (${moved}) - a build brings this index to it`);
      recordedFiles = files;
    }
  }

  // The platform's table is diffed against its record, not against this
  // machine's state: another checkout's build or sync, finished or stopped
  // partway, may have moved it since. A path the two disagree on is diffed
  // as unapplied, and re-applied to both tables. A table with no record yet
  // (one loaded before the platform kept one) is given the whole record by
  // this sync.
  const drift = recordedFiles ? recordDrift(prev, recordedFiles.state) : [];
  const base = drift.length > 0 ? markUnapplied(prev, drift) : prev;
  // The copies whose chunks both tables hold: canonical in this machine's
  // state and vouched for by the record. Taken before the marks, which would
  // promote an unchanged copy of a marked path that neither table holds.
  const held = canonicalPaths(prev.files);
  if (recordedFiles) {
    for (const path of held) if (!recordedFiles.held.has(path)) held.delete(path);
  }

  // Sweep crash leftovers on every sync, INCLUDING ones about to no-op: on an
  // unchanging repo the no-op path is the only code that ever runs again, and
  // a crashed build's spill would otherwise sit in the index dir forever.
  // One readdir, throttled upstream by the auto-sync interval.
  sweepStaleSpills(indexDirPath);

  // --- diff -------------------------------------------------------------------
  onPhase?.("scan");
  const scan = walkRepo(root, { respectGitignore: opts.respectGitignore, include: opts.include });
  const walked = scan.files.filter((f) => shouldIndexFile(f.path) && f.size <= caps.maxFileBytes);
  const candidates = walked.slice(0, caps.maxFiles);
  const truncatedFiles = walked.length - candidates.length;
  const ignoredDirs = scan.ignoredDirs.length > 0 ? { ignoredDirs: scan.ignoredDirs } : {};
  // Content is re-read at chunk time rather than cached here: a branch switch
  // can change thousands of files, and holding every changed buffer is
  // exactly the whole-repo materialization this module avoids.
  const diff = diffFiles(candidates, base, (path) => {
    try {
      return readFileSync(join(root, path));
    } catch {
      return undefined;
    }
  });
  // The per-path diff tells us which FILES moved; the tables are keyed on the
  // paths that carry chunks, which is one path per distinct content. Re-express
  // it over those, so a duplicate never costs a chunk and a promoted copy is
  // not mistaken for an unchanged one.
  const effective = effectiveDiff(base, diff.next, held);
  const touched = [...effective.added, ...effective.changed, ...effective.deleted];
  // The record's rows follow every file, duplicates included; only `touched`
  // moves chunks.
  const reconciled = recordPaths(base, diff.next, touched);

  if (touched.length === 0) {
    // No chunk moves, but the record may still be written: its cost is the
    // sync's, reported like any other platform write.
    let recordStats: HostedLoadStats | undefined;
    if (hosted && platformManifest && (!platformRecorded || reconciled.length > 0)) {
      const tRecord = performance.now();
      const meter = newHostedMeter();
      if (!platformRecorded) await writeRecord(hosted, platformTables, diff.next, platformManifest, meter);
      else await recordApplied(hosted, reconciled, diff.next, [], meter);
      recordStats = { ...meter, loadWallMs: Math.round(performance.now() - tRecord) };
    }
    writeFileState(indexDirPath, diff.next); // refresh stat fingerprints
    // Files added or removed *beyond* the cap never show up in the diff (the
    // candidate list is already capped), so the truncation count can change
    // while the indexed content doesn't. Reconcile the manifests when it
    // drifts, otherwise the "index is partial" marker goes stale.
    if (truncatedFiles !== (manifest.truncatedFiles ?? 0)) {
      writeManifest(indexDirPath, withTruncation(manifest, truncatedFiles, caps));
    }
    if (platformManifest && truncatedFiles !== (platformManifest.truncatedFiles ?? 0)) {
      writePlatformManifest(indexDirPath, withTruncation(platformManifest, truncatedFiles, caps));
    }
    return {
      action: "noop",
      filesAdded: 0,
      filesChanged: 0,
      filesDeleted: 0,
      chunksAdded: 0,
      chunksRemoved: 0,
      files: manifest.files,
      chunks: manifest.chunks,
      truncatedFiles,
      ...ignoredDirs,
      vectors: manifest.vectors,
      tookMs: Math.round(performance.now() - t0),
      ...(recordStats ? { hosted: recordStats } : {}),
    };
  }

  // --- chunk the touched files into a spill --------------------------------------
  onPhase?.("chunk");
  const spill = newSpill(indexDirPath);
  try {
    let chunksAdded = 0;
    const chunkWriter = guardedWriter(spill.chunksPath);
    try {
      for (const path of [...effective.added, ...effective.changed]) {
        let buf: Buffer;
        try {
          buf = readFileSync(join(root, path));
        } catch {
          // Readable at diff time, gone now. Drop it from the recorded state so
          // the next sync re-examines it instead of treating it as indexed -
          // its stale rows are deleted below either way.
          delete diff.next.files[path];
          continue;
        }
        if (looksBinary(buf)) continue;
        for (const c of await chunkFile(path, buf.toString("utf8"))) {
          chunksAdded++;
          await chunkWriter.write(JSON.stringify(c) + "\n");
        }
      }
      await chunkWriter.close();
    } catch (err) {
      chunkWriter.destroy();
      throw err;
    }

    // --- embed them (before ANY delete - a throw here must cost nothing) --------
    // One pass serves both tables. A platform-embedded column needs no vectors
    // from here: the platform fills it as the rows land.
    let dim: number | undefined;
    if ((hasVectors || platformClientVectors) && embedder && chunksAdded > 0) {
      onPhase?.("embed");
      dim = await embedSpill(spill, embedder, chunksAdded, opts.onProgress);
    }

    // --- apply: deletes + appends, to both tables at once ----------------------------
    // `added` paths are deleted too: it makes a re-run of an interrupted sync
    // idempotent instead of duplicating rows. The platform apply is started
    // first, so its first round trip is on the wire while the local block
    // runs; the local block is one synchronous stretch, so same-process
    // readers never see the deletes without the appends.
    onPhase?.("commit-text");
    const predicates = stalePredicates(touched);
    // The platform's record says these paths are being applied before the
    // table sees any of it, so a sync that stops partway is re-applied from
    // any machine, not only this one. A table with no record yet is given
    // one first, of the state it holds before this diff.
    const recordMeter = newHostedMeter();
    const recordManifest = platformManifest;
    const writer = recordWriter(indexDirPath);
    // The platform's time runs from its first write (the record, then its
    // marker) through the record's last.
    const tPlatform = performance.now();
    const platformApply = hosted
      ? (async () => {
          if (!platformRecorded && recordManifest) await writeRecord(hosted, platformTables, base, recordManifest, recordMeter);
          await recordApplying(hosted, touched, writer, recordMeter);
          return applyPlatformDiff(
            hosted,
            predicates,
            spill,
            chunksAdded,
            platformManifest?.embedder?.provider === PLATFORM_EMBEDDER_PROVIDER ? { platform: true } : { dim: platformClientVectors ? dim : undefined },
            opts.onProgress,
          );
        })()
      : undefined;
    let chunksRemoved = 0;
    let hostedStats: HostedLoadStats | undefined;
    let platformCounts: [RowRecord[], RowRecord[]] | undefined;
    try {
      try {
        const table = db.openTable(TABLE);
        for (const predicate of predicates) chunksRemoved += table.delete(predicate).nTombstoned;
        if (chunksAdded > 0) appendSpillSync(table, spill, chunksAdded, hasVectors ? dim : undefined);
        // Compact after deletes/appends to keep tombstones clean. The platform
        // table's compaction is the platform's job.
        compact(table);
      } catch (err) {
        // The platform apply is in flight; let it settle before the local
        // failure is reported, so no rejection goes unobserved.
        await platformApply?.catch(() => undefined);
        throw err;
      }
      hostedStats = platformApply ? await platformApply : undefined;
      // The platform's recount belongs before the commit below: a recount that
      // fails leaves the sync unrecorded and re-applied, never a table that is
      // current with a manifest that is not.
      if (hosted && platformManifest) {
        platformCounts = await Promise.all([hosted.querySql(PLATFORM_COUNTS_SQL), hosted.querySql(PLATFORM_LANGUAGES_SQL)]);
        // The record last: until it says the paths are applied, the next
        // build or sync anywhere re-applies them.
        await recordApplied(hosted, reconciled, diff.next, clearableMarks(recordedFiles?.marks ?? new Map(), writer), recordMeter);
        if (hostedStats) hostedStats = withMeter(hostedStats, recordMeter, tPlatform);
      }
    } catch (err) {
      // One or both tables may hold part of this diff. Mark every touched
      // path unapplied so the next sync re-applies it to both, however the
      // tree has moved meanwhile (a revert would otherwise read as
      // unchanged). The deletes make the re-apply idempotent.
      try {
        writeFileState(indexDirPath, markUnapplied(base, touched));
      } catch {
        /* the disk is the problem then; the error below says what failed */
      }
      throw err;
    }

    // --- persist state + recount ----------------------------------------------------
    // Only now is the diff applied everywhere it must be.
    writeFileState(indexDirPath, diff.next);
    const nextManifest = withTruncation(
      { ...manifest, ...tableCounts(db.querySql(TABLE_COUNTS_SQL), db.querySql(TABLE_LANGUAGES_SQL)), indexedAt: new Date().toISOString() },
      truncatedFiles,
      caps,
    );
    writeManifest(indexDirPath, nextManifest);
    if (platformManifest && platformCounts) {
      // Stamped with the local manifest's time: the two manifests move
      // together, which is what the freshness check above relies on.
      writePlatformManifest(
        indexDirPath,
        withTruncation({ ...platformManifest, ...tableCounts(platformCounts[0], platformCounts[1]), indexedAt: nextManifest.indexedAt }, truncatedFiles, caps),
      );
    }

    return {
      action: "synced",
      filesAdded: effective.added.length,
      filesChanged: effective.changed.length,
      filesDeleted: effective.deleted.length,
      chunksAdded,
      chunksRemoved,
      files: nextManifest.files,
      chunks: nextManifest.chunks,
      truncatedFiles,
      ...ignoredDirs,
      vectors: nextManifest.vectors,
      tookMs: Math.round(performance.now() - t0),
      ...(hostedStats ? { hosted: hostedStats } : {}),
    };
  } finally {
    spill.release();
  }
}

/** Apply a sync's diff to the platform table: the stale paths deleted, then
 * the fresh rows appended in waves. `vectors` says what rides with the rows -
 * nothing for a platform-embedded column, the local vectors of width `dim`
 * for a client-vector column, none when the table is keyword-only. */
async function applyPlatformDiff(
  hosted: HostedDb,
  predicates: string[],
  spill: Spill,
  chunksAdded: number,
  vectors: { platform: true } | { dim?: number },
  onProgress?: (done: number, total: number) => void,
): Promise<HostedLoadStats> {
  const tLoad = performance.now();
  const meter = newHostedMeter();
  for (const predicate of predicates) {
    await hosted.deleteWhere(TABLE, predicate);
    meterHostedCall(meter, hosted);
  }
  if (chunksAdded > 0) {
    const platform = "platform" in vectors;
    const dim = platform ? undefined : vectors.dim;
    // A sync as large as a build's worth of chunks loads them as a build does,
    // after its deletes; a usual sync's few are appended.
    if (platform && chunksAdded >= loadJobMinChunks()) await loadSpill(hosted, spill);
    else await appendSpillHosted(hosted, spill, chunksAdded, hostedColumns(vectors), dim, platform, meter, onProgress);
  }
  return { ...meter, loadWallMs: Math.round(performance.now() - tLoad) };
}

/** The recount a sync writes back to a manifest. */
const TABLE_COUNTS_SQL = `SELECT COUNT(*) AS n, COUNT(DISTINCT path) AS f FROM ${TABLE}`;
const TABLE_LANGUAGES_SQL = `SELECT lang, COUNT(*) AS n FROM ${TABLE} GROUP BY lang`;
/** The platform table's recount: a build's load may cut a chunk into
 * passages, each a row with the chunk's path and first line, so chunks are
 * counted by those, not by rows. */
const CHUNK_KEY = `path || ':' || CAST(start_line AS VARCHAR)`;
const PLATFORM_COUNTS_SQL = `SELECT COUNT(DISTINCT ${CHUNK_KEY}) AS n, COUNT(DISTINCT path) AS f FROM ${TABLE}`;
const PLATFORM_LANGUAGES_SQL = `SELECT lang, COUNT(DISTINCT ${CHUNK_KEY}) AS n FROM ${TABLE} GROUP BY lang`;

/** The manifest fields a recount refreshes, from the two queries' rows. An
 * empty counts result (a table with no rows can answer with none) is zero. */
function tableCounts(counts: RowRecord[], langs: RowRecord[]): Pick<Manifest, "files" | "chunks" | "languages"> {
  const first = (counts[0] ?? { n: 0, f: 0 }) as { n: unknown; f: unknown };
  const languages: Record<string, number> = {};
  for (const r of langs as Array<{ lang: string; n: unknown }>) languages[r.lang || "other"] = Number(r.n);
  return { files: Number(first.f ?? 0), chunks: Number(first.n ?? 0), languages };
}

/** `prev` with every path in `touched` marked as never applied, so the next
 * sync's diff lists each one as changed (present) or deleted (absent) and
 * re-applies it to both tables. */
function markUnapplied(prev: FileState, touched: string[]): FileState {
  const files = { ...prev.files };
  for (const path of touched) files[path] = UNAPPLIED_ENTRY;
  return { version: prev.version, files };
}

/** `manifest` with its truncation fields tracking the tree as it grows or
 * shrinks: set when files are now over the cap, cleared when the tree has
 * dropped back under it. */
function withTruncation(manifest: Manifest, truncatedFiles: number, caps: IndexCaps): Manifest {
  const next: Manifest = { ...manifest };
  if (truncatedFiles > 0) {
    next.truncatedFiles = truncatedFiles;
    next.maxFiles = caps.maxFiles;
  } else {
    delete next.truncatedFiles;
    delete next.maxFiles;
  }
  return next;
}

/** `path IN (...)` predicates over the stale paths, DELETE_PATHS_PER_PREDICATE
 * per predicate, single quotes doubled for SQL. */
function stalePredicates(paths: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < paths.length; i += DELETE_PATHS_PER_PREDICATE) {
    const batch = paths.slice(i, i + DELETE_PATHS_PER_PREDICATE).map((p) => `'${p.replace(/'/g, "''")}'`);
    out.push(`path IN (${batch.join(",")})`);
  }
  return out;
}

/** Post-build/sync compaction: batched appends leave many small superfiles behind
 * (measured 3-4x index-size bloat on large repos); merge them and sweep the
 * orphans. The 60s gc grace protects any reader mid-query in another
 * process. Tuned for small-file workloads via CX_COMPACTION_TARGET_MIB env var
 * (default 10 MiB, triggers compaction at ~8 MiB with 80% fill).
 * Best-effort - a failed compaction never fails the operation. */
function compact(table: { optimize(opts?: OptimizeOptions): void; gc(graceSecs: number): unknown }): void {
  try {
    const opts: OptimizeOptions = { targetSuperfileSizeMb: COMPACTION_TARGET_MIB };
    table.optimize(opts);
    table.gc(60);
  } catch {
    /* e.g. non-durable storage - the index still works, just bigger */
  }
}

/** Keep the on-disk index out of version control. On a build, add the index
 * directory to the repo-root `.gitignore` when the repo is a git checkout and
 * the dir isn't already ignored. Best-effort and idempotent: it never fails a
 * build, and does nothing when the index lives outside the repo (a custom
 * CX_INDEX_DIR) since there's nothing in the tree to ignore. */
function ensureIndexIgnored(root: string, indexDirPath: string): void {
  try {
    const rel = relative(root, indexDirPath);
    // Index lives outside the repo tree (custom CX_INDEX_DIR) - nothing to ignore.
    if (!rel || rel === "" || rel.startsWith("..")) return;
    // Only manage a .gitignore inside an actual git checkout (dir or worktree file).
    if (!existsSync(join(root, ".git"))) return;

    const entry = rel.split(sep).join("/").replace(/\/+$/, "");
    const gitignorePath = join(root, ".gitignore");
    let current = "";
    try {
      current = readFileSync(gitignorePath, "utf8");
    } catch {
      /* no .gitignore yet - we'll create one */
    }
    const already = current
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^\/+/, "").replace(/\/+$/, ""))
      .some((l) => l === entry);
    if (already) return;

    const prefix = current.length === 0 || current.endsWith("\n") ? "" : "\n";
    appendFileSync(gitignorePath, `${prefix}${entry}/\n`);
  } catch {
    /* read-only tree, permissions, etc. - never fail indexing over .gitignore */
  }
}

function toTextRow(c: Chunk) {
  return {
    path: c.path,
    start_line: c.startLine,
    end_line: c.endLine,
    lang: c.lang,
    symbol: c.symbol ?? "",
    content: c.content,
  };
}

/** The manifest's record of a local embedder, with the width it produced. */
function localEmbedderInfo(embedder: Embedder, dim: number): Manifest["embedder"] {
  return {
    provider: embedder.provider,
    model: embedder.model,
    dim,
    ...(embedder.dtype ? { dtype: embedder.dtype } : {}),
  };
}

function toManifest(
  stats: IndexStats,
  analyzer: Analyzer,
  embedder?: Manifest["embedder"],
  origin?: Manifest["origin"],
): Manifest {
  return {
    version: INDEX_FORMAT_VERSION,
    table: TABLE,
    ...(origin ? { origin } : {}),
    vectors: stats.vectors,
    analyzer,
    ...(embedder ? { embedder } : {}),
    files: stats.files,
    chunks: stats.chunks,
    ...(stats.truncatedFiles ? { truncatedFiles: stats.truncatedFiles, maxFiles: stats.maxFiles } : {}),
    languages: stats.languages,
    indexedAt: new Date().toISOString(),
    indexMs: stats.indexMs,
    ...(stats.embedMs !== undefined ? { embedMs: stats.embedMs } : {}),
  };
}
