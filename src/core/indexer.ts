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
// THE PLATFORM TABLE SAYS WHAT IT HOLDS. Every platform row carries its file's
// content hash (`file_hash`), how many chunks the file has (`file_chunks`) and
// the write that put it there (`write_id`, one per build or sync). One query
// (PLATFORM_FILES_SQL) reads them back per path, so the table, not a copy of
// its state kept beside it, is what a build or sync diffs against. A machine
// with no index of its own (a fresh CI runner, a new checkout) builds its
// local index whole and applies only the paths whose rows differ from its
// tree; `cx index --full` (reloadPlatform) reloads instead. A sync diffs the
// table the same way, so rows another machine left - a sync that stopped
// partway, two writers that interleaved on one path, a client that wrote no
// hash - read as not held and are re-applied. Each run reads back the paths
// it wrote (verifyWritten) and fails when the table does not hold them as it
// wrote them, rather than leaving every later sync to re-apply them.
// BUILD_TABLE keeps the manifest of the build that created the table (its
// analyzer and vectors): dropped first by a reload and written last, so a
// table with no build row is one being loaded, or one whose load stopped.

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
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { join, relative, sep } from "node:path";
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
   * even when the table it finds fits this build, and applying only the paths
   * whose rows differ from this tree would do. */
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
  /** Append requests made: one per APPEND_BATCH wave, and the build row's. */
  appendCalls: number;
  /** Write tokens the platform metered across the drop, create, delete and
   * append calls, from its `x-infino-write-tokens` headers. Absent when no
   * response carried the header - a missing meter is not a zero bill. */
  writeTokens?: number;
  /** Wall clock of the table writes (drop through the last append), ms;
   * scanning, chunking and embedding are counted in indexMs / embedMs. */
  loadWallMs: number;
  /** Present when a build brought a table that fits it up to its tree instead
   * of reloading it: the files whose rows it replaced or removed, and the
   * chunks it appended. */
  diffApplied?: { files: number; chunks: number };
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
 *     index while a copy of the file is still sitting in the tree. */
function effectiveDiff(
  prev: FileState,
  next: FileState,
): { added: string[]; changed: string[]; deleted: string[] } {
  const beforeCanonical = canonicalPaths(prev.files);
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
        for (const c of withFile(fileChunks, hash)) {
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
  const writeId = newWriteId();
  const tables = opts.registerDatabase ? await listTablesRegistering(hosted) : await hosted.listTables();

  // A table that fits this build is brought up to this tree by the paths
  // whose rows differ from it, whichever machine loaded it: a build here then
  // costs the platform only what changed. Not with client vectors (this build
  // embedded the whole tree already), and not when the caller asked for a
  // reload.
  if (!opts.reloadPlatform && dim === undefined && tables.includes(TABLE) && tables.includes(BUILD_TABLE)) {
    const built = await readBuildManifest(hosted);
    const held = built && buildFits(built, platform, opts.analyzer) ? await readPlatformFiles(hosted) : undefined;
    if (built && held) {
      const applied = await applyTreeDiff(indexDirPath, hosted, held, scanned, platform, writeId, meter, onProgress);
      const counts = await Promise.all([hosted.querySql(PLATFORM_COUNTS_SQL), hosted.querySql(PLATFORM_LANGUAGES_SQL)]);
      // The table's build, with this tree's counts and cap.
      const { truncatedFiles: _truncated, maxFiles: _cap, ...table } = built;
      writePlatformManifest(indexDirPath, {
        ...table,
        ...tableCounts(counts[0], counts[1]),
        ...(stats.truncatedFiles ? { truncatedFiles: stats.truncatedFiles, maxFiles: stats.maxFiles } : {}),
        indexedAt: new Date().toISOString(),
        indexMs: stats.indexMs,
      });
      return { ...meter, loadWallMs: Math.round(performance.now() - tLoad), diffApplied: applied };
    }
  }

  // A build replaces the platform table the way it replaces the local one:
  // the two are the same index, and a build is a full rebuild of both. The
  // build row goes first and comes back last, so a load that stops leaves a
  // table no sync writes over and no build diffs against.
  if (tables.includes(BUILD_TABLE)) {
    await hosted.dropTable(BUILD_TABLE, true);
    meterHostedCall(meter, hosted);
  }
  if (tables.includes(TABLE)) {
    await hosted.dropTable(TABLE, true);
    meterHostedCall(meter, hosted);
  }
  await hosted.createTable(TABLE, columns, indexes);
  meterHostedCall(meter, hosted);
  // Where the platform embeds, a build of many chunks goes in one load job
  // (loadSpill) and a small one in appends (loadJobMinChunks); with client
  // vectors, always in append waves that carry them.
  if (chunkCount > 0 && platform && chunkCount >= loadJobMinChunks()) await loadSpill(hosted, spill, writeId);
  else if (chunkCount > 0) await appendSpillHosted(hosted, spill, chunkCount, columns, dim, platform, writeId, meter, onProgress);
  // Before the build row: a table that does not hold what was just loaded is
  // left without one, so no sync writes over it and the next build reloads.
  await verifyWritten(hosted, spillFiles(spill, chunkCount), writeId);

  const embedderInfo = platform
    ? { provider: PLATFORM_EMBEDDER_PROVIDER, model: PLATFORM_EMBEDDER_MODEL }
    : vectors && dim !== undefined
      ? localEmbedderInfo(vectors.embedder, dim)
      : undefined;
  const vectorState: VectorState = platform || dim !== undefined ? "ready" : "none";
  await writeBuildRow(hosted, toManifest({ ...stats, vectors: vectorState }, analyzer, embedderInfo, "hosted"), meter);
  const loadStats: HostedLoadStats = { ...meter, loadWallMs: Math.round(performance.now() - tLoad) };
  writePlatformManifest(indexDirPath, toManifest({ ...stats, vectors: vectorState, hosted: loadStats }, analyzer, embedderInfo, "hosted"));
  return loadStats;
}

// --- what the platform table holds ---------------------------------------------------

/** The table that keeps the manifest of the build that created the chunks
 * table (its analyzer and who fills its vectors), as one JSON row. A reload
 * drops it first and writes it last, so a chunks table without it is one
 * being loaded, or one whose load stopped: no sync writes over it, and no
 * build diffs against it. */
export const BUILD_TABLE = "index_build";
const BUILD_COLUMNS: JsonColumn[] = [{ name: "manifest", type: "large_utf8" }];

/** The per-file columns every platform row carries beside the text: its
 * file's content hash, how many chunks the file has, and the write (one build
 * or sync) that appended it. PLATFORM_FILES_SQL reads them back per path. */
const FILE_COLUMNS: JsonColumn[] = [
  { name: "file_hash", type: "large_utf8" },
  { name: "file_chunks", type: "int32" },
  { name: "write_id", type: "large_utf8" },
];

/** A spilled chunk: the chunk, its file's content hash, and how many chunks
 * its file has (counted as the table counts them, by first line). */
type SpilledChunk = Chunk & { fileHash: string; fileChunks: number };

/** A file's chunks as the spill keeps them. */
function withFile(chunks: Chunk[], fileHash: string): SpilledChunk[] {
  const fileChunks = new Set(chunks.map((c) => c.startLine)).size;
  return chunks.map((c) => ({ ...c, fileHash, fileChunks }));
}

/** One id per build or sync, carried by every row it appends: a path whose
 * rows carry two was written by two runs at once, and is re-applied. */
function newWriteId(): string {
  return `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
}

/** What the platform table holds per path, read from its rows (see
 * PLATFORM_FILES_SQL). Two rows of one chunk count once: a load may cut a
 * chunk into passages, each a row with the chunk's path and first line. */
const PLATFORM_FILES_SQL =
  `SELECT path, MIN(file_hash) AS hash, COUNT(DISTINCT file_hash) AS hashes, COUNT(*) - COUNT(file_hash) AS unhashed, ` +
  `COUNT(DISTINCT write_id) AS writes, MIN(write_id) AS write, MAX(file_chunks) AS expected, COUNT(DISTINCT start_line) AS chunks FROM ${TABLE} GROUP BY path`;
const PLATFORM_PATHS_SQL = `SELECT COUNT(DISTINCT path) AS f FROM ${TABLE}`;

/** A path's rows on the platform: the content hash they carry, and whether
 * they are whole - one hash on every row, one write, and every chunk the file
 * has. Rows that are not whole are re-applied whatever the tree says. */
interface PlatformFile {
  hash: string;
  chunks: number;
  whole: boolean;
  /** The write its rows carry (the first, when they carry more than one). */
  write: string;
}

/** Every path the platform table holds rows for, or `undefined` when the
 * table has no per-file columns (loaded before rows carried them): only a
 * reload brings it to them. A read that answers fewer paths than the table
 * holds is thrown: a path left out would read as missing, or not as stale. */
async function readPlatformFiles(hosted: HostedDb): Promise<Map<string, PlatformFile> | undefined> {
  let rows: RowRecord[];
  let total: number;
  try {
    [rows, total] = await Promise.all([
      hosted.querySql(PLATFORM_FILES_SQL),
      hosted.querySql(PLATFORM_PATHS_SQL).then((r) => Number(r[0]?.f ?? 0)),
    ]);
  } catch (err) {
    const fields = (await hosted.schema(TABLE).catch(() => undefined)) as unknown;
    const names = Array.isArray(fields) ? fields.map((f) => (f as { name?: unknown } | null)?.name) : undefined;
    if (names && FILE_COLUMNS.some((c) => !names.includes(c.name))) return undefined;
    throw err;
  }
  if (rows.length !== total) {
    throw new Error(`the platform answered ${rows.length} of the ${total} paths its ${TABLE} table holds - nothing was written`);
  }
  const files = new Map<string, PlatformFile>();
  for (const row of rows) {
    const hash = row.hash === null || row.hash === undefined ? "" : String(row.hash);
    const chunks = Number(row.chunks ?? 0);
    const whole =
      hash !== "" && Number(row.hashes) === 1 && Number(row.unhashed) === 0 && Number(row.writes) === 1 && chunks === Number(row.expected);
    files.set(String(row.path), { hash, chunks, whole, write: row.write === null || row.write === undefined ? "" : String(row.write) });
  }
  return files;
}

/** Whether `file`'s rows are those of a file with `hash` and `chunks` chunks. */
const holds = (file: PlatformFile | undefined, hash: string, chunks?: number): boolean =>
  file !== undefined && file.whole && file.hash === hash && (chunks === undefined || file.chunks === chunks);

/** The files a spill holds chunks of: each path's content hash and chunk count. */
function spillFiles(spill: Spill, chunkCount: number): Map<string, { hash: string; chunks: number }> {
  const files = new Map<string, { hash: string; chunks: number }>();
  if (chunkCount === 0) return files;
  for (const wave of spillWaves(spill, chunkCount)) {
    for (const c of wave.rows as SpilledChunk[]) files.set(c.path, { hash: c.fileHash, chunks: c.fileChunks });
  }
  return files;
}

/** Read the table back after a run wrote `written` to it, and throw unless it
 * holds every one of those paths whole, as this run wrote it: the run's hash,
 * every chunk, and the run's write alone. A path that reads otherwise right
 * after its write would read as not held by every later sync too, and each
 * would re-apply it and report success; this stops the first run instead. */
async function verifyWritten(hosted: HostedDb, written: Map<string, { hash: string; chunks: number }>, writeId: string): Promise<void> {
  if (written.size === 0) return;
  const held = await readPlatformFiles(hosted);
  if (!held) throw new Error(`the platform's ${TABLE} table has no per-file columns after this run wrote to it`);
  const off: string[] = [];
  for (const [path, file] of written) {
    const read = held.get(path);
    if (!holds(read, file.hash, file.chunks) || read?.write !== writeId) off.push(path);
  }
  if (off.length > 0) {
    throw new Error(
      `read back after this run wrote them, ${off.length} of the ${written.size} paths it wrote are not in the platform's ${TABLE} table as written ` +
        `(another file hash, no file hash, fewer chunks, or another run's rows beside them): ${off.slice(0, 5).join(", ")}${off.length > 5 ? ", ..." : ""}`,
    );
  }
}

/** The build row: the manifest of the build that created the chunks table,
 * or `undefined` when there is not exactly one this version reads. */
async function readBuildManifest(hosted: HostedDb): Promise<Manifest | undefined> {
  const rows = await hosted.querySql(`SELECT manifest FROM ${BUILD_TABLE}`);
  if (rows.length !== 1) return undefined;
  let manifest: Manifest;
  try {
    manifest = JSON.parse(String(rows[0].manifest)) as Manifest;
  } catch {
    return undefined;
  }
  if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return undefined;
  if (manifest.version !== INDEX_FORMAT_VERSION || manifest.table !== TABLE || manifest.origin !== "hosted") return undefined;
  if (manifest.analyzer !== undefined && !isAnalyzer(manifest.analyzer)) return undefined;
  return manifest;
}

/** Write the build row, after the load it describes. */
async function writeBuildRow(hosted: HostedDb, manifest: Manifest, meter: HostedMeter): Promise<void> {
  await hosted.createTable(BUILD_TABLE, BUILD_COLUMNS, { fts: [] });
  meterHostedCall(meter, hosted);
  await hosted.appendRows(BUILD_TABLE, [{ manifest: JSON.stringify({ ...manifest, origin: "hosted" }) }]);
  meterHostedCall(meter, hosted);
}

/** Whether the table a build row describes is the one this build would
 * create: the same vectors (the platform's own, or none) and, when the caller
 * names one, the same analyzer. */
function buildFits(manifest: Manifest, platform: boolean, analyzer: Analyzer | undefined): boolean {
  const platformVectors = manifest.vectors === "ready" && manifest.embedder?.provider === PLATFORM_EMBEDDER_PROVIDER;
  if (platform ? !platformVectors : manifest.vectors !== "none") return false;
  return analyzer === undefined || analyzer === analyzerOf(manifest);
}

/** How the table a build row describes differs from the one `local` (this
 * machine's platform manifest) says it loaded - its vectors, or its analyzer
 * - or `undefined` when it does not. A build elsewhere that recreated the
 * table with other settings takes no rows encoded for the old one. */
function buildMoved(built: Manifest, local: Manifest): string | undefined {
  const vectorsOf = (m: Manifest) =>
    m.vectors === "ready" ? `${m.embedder?.provider ?? "?"}/${m.embedder?.model ?? "?"}${m.embedder?.dim !== undefined ? ` (${m.embedder.dim}d)` : ""}` : `vectors ${m.vectors}`;
  if (vectorsOf(built) !== vectorsOf(local)) return `vectors: table ${vectorsOf(built)}, here ${vectorsOf(local)}`;
  if (analyzerOf(built) !== analyzerOf(local)) return `analyzer: table ${analyzerOf(built)}, here ${analyzerOf(local)}`;
  return undefined;
}

/** A build into a table that fits it: the paths whose rows differ from this
 * tree's chunks (in the build's spill) are replaced, and the paths the tree no
 * longer has are removed. The local index was built whole; only the platform
 * table is written here. */
async function applyTreeDiff(
  indexDirPath: string,
  hosted: HostedDb,
  held: Map<string, PlatformFile>,
  scanned: Scanned,
  platform: boolean,
  writeId: string,
  meter: HostedMeter,
  onProgress?: (done: number, total: number) => void,
): Promise<{ files: number; chunks: number }> {
  // The tree's files that carry chunks, by the spill: one path per content,
  // as the build chunked it.
  const tree = spillFiles(scanned.spill, scanned.chunkCount);
  const fresh = new Set<string>();
  for (const [path, file] of tree) if (!holds(held.get(path), file.hash, file.chunks)) fresh.add(path);
  const touched = [...fresh, ...[...held.keys()].filter((path) => !tree.has(path))];
  if (touched.length === 0) return { files: 0, chunks: 0 };

  const subset = newSpill(indexDirPath);
  let chunks = 0;
  try {
    const writer = guardedWriter(subset.chunksPath);
    try {
      for (const wave of spillWaves(scanned.spill, scanned.chunkCount)) {
        for (const chunk of wave.rows) {
          if (!fresh.has(chunk.path)) continue;
          chunks++;
          await writer.write(JSON.stringify(chunk) + "\n");
        }
      }
      await writer.close();
    } catch (err) {
      writer.destroy();
      throw err;
    }
    const applied = await applyPlatformDiff(hosted, stalePredicates(touched), subset, chunks, platform ? { platform: true } : {}, writeId, onProgress);
    meter.appendCalls += applied.appendCalls;
    if (applied.writeTokens !== undefined) meter.writeTokens = (meter.writeTokens ?? 0) + applied.writeTokens;
    await verifyWritten(hosted, new Map([...tree].filter(([path]) => fresh.has(path))), writeId);
  } finally {
    subset.release();
  }
  return { files: touched.length, chunks };
}

/** The paths a sync re-applies on a platform database: the local diff's, and
 * every path whose rows on the platform do not match what this machine's state
 * says both tables hold. A canonical path of `next` is held when the platform
 * holds its content whole and the local table has it too, both as `prev`
 * recorded it; a canonical path neither table has is held only when `prev`
 * already had it, canonical and unmarked (content that chunks to nothing).
 * Every path either table has rows for that `next` does not keep is deleted.
 * `local` is the local table's paths. */
function platformDiff(
  prev: FileState,
  next: FileState,
  held: Map<string, PlatformFile>,
  local: Set<string>,
): { added: string[]; changed: string[]; deleted: string[] } {
  const after = canonicalPaths(next.files);
  const prevCanonical = canonicalPaths(prev.files);
  // A path a failed sync marked may have carried content another canonical
  // path now holds: with any mark, nothing absent from both tables is trusted.
  const marked = Object.values(prev.files).some((entry) => entry.hash === UNAPPLIED_ENTRY.hash);
  const added: string[] = [];
  const changed: string[] = [];
  const deleted: string[] = [];
  for (const path of after) {
    const hash = next.files[path].hash;
    const before = prev.files[path];
    const kept = before !== undefined && before.hash === hash;
    const ok = held.has(path)
      ? kept && local.has(path) && holds(held.get(path), hash)
      : kept && !local.has(path) && !marked && prevCanonical.has(path);
    if (ok) continue;
    if (before === undefined) added.push(path);
    else if (before.hash !== hash) changed.push(path);
    else added.push(path);
  }
  const holding = new Set([...pathsThatMayHoldRows(prev.files), ...held.keys(), ...local]);
  for (const path of holding) if (!after.has(path)) deleted.push(path);
  return { added, changed, deleted };
}

/** A spilled chunk as a platform row: the text columns, its file's columns,
 * and the write that appends it. */
function toPlatformRow(c: SpilledChunk, writeId: string) {
  return { ...toTextRow(c), file_hash: c.fileHash, file_chunks: c.fileChunks, write_id: writeId };
}

/** Load spilled chunks into the existing table (a build's, just created, or
 * a large sync's) by one load job from this machine's disk
 * (platform-load.ts), and wait for it; the rows file is removed either way. */
async function loadSpill(hosted: HostedDb, spill: Spill, writeId: string): Promise<void> {
  const rowsPath = spill.chunksPath.replace(/\.chunks\.ndjson$/, ".rows.ndjson");
  try {
    await writeRows(spill.chunksPath, rowsPath, ((c: SpilledChunk) => toPlatformRow(c, writeId)) as (chunk: never) => TextRow);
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
  const columns: JsonColumn[] = [...Object.entries(TEXT_SCHEMA).map(([name, type]) => ({ name, type })), ...FILE_COLUMNS];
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
  writeId: string,
  meter: HostedMeter,
  onProgress?: (done: number, total: number) => void,
): Promise<void> {
  let appended = 0;
  const toRow = (c: Chunk) => toPlatformRow(c as SpilledChunk, writeId);
  for (const wave of spillWaves(spill, expectedRows, dim)) {
    if (platform) {
      await hosted.appendRows(TABLE, wave.rows.map(toRow));
    } else {
      // rowsToIpc takes the Float32Array views as they are - no boxing.
      await hosted.appendIpc(TABLE, rowsToIpc(columns, waveRows(wave, dim, (v) => v, toRow)));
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
function waveRows(
  wave: SpillWave,
  dim: number | undefined,
  vector: (v: Float32Array) => unknown,
  toRow: (c: Chunk) => RowRecord = toTextRow,
): RowRecord[] {
  const f32 = wave.f32;
  if (dim === undefined || !f32) return wave.rows.map(toRow);
  return wave.rows.map((c, j) => ({ ...toRow(c), [EMBEDDING_COLUMN]: vector(f32.subarray(j * dim, (j + 1) * dim)) }));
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
  // What the platform table holds per path, and the local table's paths: the
  // diff below is taken against both, not only against this machine's state.
  let platformFiles: Map<string, PlatformFile> | undefined;
  let localPaths: Set<string> | undefined;
  if (hosted) {
    platformManifest = readPlatformManifest(indexDirPath);
    if (!platformManifest) {
      return rebuildRequired(
        `no record of the platform table in ${indexDirPath} (it was loaded from another machine, never loaded, or its last load failed) - a build brings it up to this tree`,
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
    const tables = await hosted.listTables();
    if (!tables.includes(TABLE)) return rebuildRequired(`no ${TABLE} table on the platform database`);
    // A chunks table with no build row is being loaded, or its load stopped:
    // nothing says what it holds, so no sync writes over it.
    if (!tables.includes(BUILD_TABLE)) {
      return rebuildRequired(`the platform's ${TABLE} table has no build row (a load of it stopped, or is under way) - a build reloads it`);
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
    // The checks above read this machine's manifest of the table; the build
    // row says how the table was created last, by whichever machine. One
    // recreated elsewhere with other vectors or another analyzer takes no rows
    // encoded for the old one, so only a build brings this machine to it.
    const [built, files] = await Promise.all([readBuildManifest(hosted), readPlatformFiles(hosted)]);
    if (!built) return rebuildRequired(`the platform's ${TABLE} table has no build row this version reads - a build reloads it`);
    const moved = buildMoved(built, platformManifest);
    if (moved) return rebuildRequired(`the platform table was rebuilt elsewhere with other settings (${moved}) - a build brings this index to it`);
    if (!files) return rebuildRequired(`the platform's ${TABLE} table has no per-file columns (it was loaded before rows carried them) - a build reloads it`);
    platformFiles = files;
    localPaths = new Set((db.querySql(`SELECT DISTINCT path FROM ${TABLE} ORDER BY path`) as Array<{ path: unknown }>).map((r) => String(r.path)));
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
  const diff = diffFiles(candidates, prev, (path) => {
    try {
      return readFileSync(join(root, path));
    } catch {
      return undefined;
    }
  });
  // The per-path diff tells us which FILES moved; the tables are keyed on the
  // paths that carry chunks, which is one path per distinct content. Re-express
  // it over those, so a duplicate never costs a chunk and a promoted copy is
  // not mistaken for an unchanged one. With a platform database, the paths
  // whose rows differ from what this machine's state says are re-applied too:
  // another machine's sync, one that stopped partway, or two that wrote one
  // path at once leave the table apart from this state.
  const effective = platformFiles && localPaths ? platformDiff(prev, diff.next, platformFiles, localPaths) : effectiveDiff(prev, diff.next);

  if (effective.added.length === 0 && effective.changed.length === 0 && effective.deleted.length === 0) {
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
        for (const c of withFile(await chunkFile(path, buf.toString("utf8")), hashContent(buf))) {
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
    const touched = [...effective.added, ...effective.changed, ...effective.deleted];
    const predicates = stalePredicates(touched);
    const writeId = newWriteId();
    const platformApply = hosted
      ? applyPlatformDiff(
          hosted,
          predicates,
          spill,
          chunksAdded,
          platformManifest?.embedder?.provider === PLATFORM_EMBEDDER_PROVIDER ? { platform: true } : { dim: platformClientVectors ? dim : undefined },
          writeId,
          opts.onProgress,
        )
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
      // current with a manifest that is not. So does reading back what was
      // written: a table that does not hold it fails this sync.
      if (hosted && platformManifest) {
        await verifyWritten(hosted, spillFiles(spill, chunksAdded), writeId);
        platformCounts = await Promise.all([hosted.querySql(PLATFORM_COUNTS_SQL), hosted.querySql(PLATFORM_LANGUAGES_SQL)]);
      }
    } catch (err) {
      // One or both tables may hold part of this diff. Mark every touched
      // path unapplied so the next sync re-applies it to both, however the
      // tree has moved meanwhile (a revert would otherwise read as
      // unchanged). The deletes make the re-apply idempotent.
      try {
        writeFileState(indexDirPath, markUnapplied(prev, touched));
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
  writeId: string,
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
    if (platform && chunksAdded >= loadJobMinChunks()) await loadSpill(hosted, spill, writeId);
    else await appendSpillHosted(hosted, spill, chunksAdded, hostedColumns(vectors), dim, platform, writeId, meter, onProgress);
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
