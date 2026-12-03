// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// The shape of the hosted table the three doors read when `search` reads the
// hosted index (CX_REMOTE_SEARCH): which columns it has, which of them carry
// a text index, which one the platform embeds, and which one names a row.
//
// The doors were written for one table - the chunks table this client
// builds, whose columns are constants (path, start_line, end_line, content,
// embedding). Pointed at a table something else loaded (CX_TABLE naming a
// hydrated corpus), those constants are wrong: a hybrid search asking for
// `embedding` on a table whose vector column is `emb` is a 400, and a find
// over `content` has no such column to match in. So the shape comes from the
// table itself: its schema (POST /v1/schema, the platform's JSON column
// descriptors) and, once the optimizer has written one, its card, whose
// per-column index role says which columns are searchable rather than
// leaving that to be inferred from the types. A chunks-shaped table keeps
// every constant and every code path the doors had, byte for byte; what is
// here is for the other kind.

import { HostedError, type HostedDb, type RowRecord, type TableCardOptions } from "./hosted.js";
import { CONTENT_COLUMN } from "./context.js";
import { LEAN_CARD_TIER } from "./config.js";

/** The status the card route answers when no card is stored for the table
 * at the tier asked for - the one failure `fetchCard` reads as "try the
 * lean card". */
const HTTP_NOT_FOUND = 404;

/** One column as `POST /v1/schema` describes it: a scalar type spelling
 * (`utf8`, `large_utf8`, `f64`, ...) or `vector` / `list` / `embedding` with
 * the field that qualifies it. The platform reports every float vector
 * column as `vector` with its width, the one it embeds itself included; the
 * build before the seam reported that one as `embedding` with its source. */
export interface SchemaField {
  name: string;
  type: string;
  nullable?: boolean;
  /** `type: "list"`: the element type. */
  item?: string;
  /** `type: "vector"`: the width. */
  dim?: number;
  /** `type: "embedding"`: the text columns the platform embeds, in order. */
  source?: string[];
}

/** One column of a table card's `schema`, the part the shape reads: the
 * index role the optimizer assigned it; and, for the tool text, its type as
 * the card spells it, how many rows hold a value, and what an entry says -
 * a card laid out within a budget carries entries that stand for many
 * columns (`<head>_*`, `(other columns)`, `(empty columns)`), whose
 * description is all the text has of them. */
export interface CardColumn {
  name: string;
  index?: string;
  type?: string;
  count?: number;
  description?: string;
}

/** Whether a card entry stands for a set of columns rather than naming one:
 * a name family's entry (`property_*`) or one of the two catch-all entries
 * a laid-out card ends with. Such an entry is never a column a statement
 * names; describe_columns lists what it stands for. */
export function isMapEntry(column: Pick<CardColumn, "name">): boolean {
  return column.name.endsWith("_*") || column.name.startsWith("(");
}

/** How the load cut a table's rows, when the hydrate job that loaded it cut
 * one long text column into passages: every source record became one row
 * per passage, the other columns copied onto each, the record's long
 * per-document columns kept on its first passage alone. A caller that reads
 * such a table as one row per record measures a first passage and calls it
 * the record (2026-09-30: "which kinds of article run longest" answered from
 * the first 512 tokens of every article). */
export interface TableChunking {
  /** The text column cut into passages; on a row it holds that passage. */
  column: string;
  /** The column numbering a record's passages from 0. */
  indexColumn: string;
  /** The most tokens a passage holds, when the load said; null otherwise. */
  maxTokens: number | null;
}

/** The column a hydrate load numbers a record's passages with when its
 * request names none (the pipeline's `DEFAULT_CHUNK_INDEX_COLUMN`). */
const DEFAULT_CHUNK_INDEX_COLUMN = "chunk";

/** How a whole document is read back from a table of rows (the `read`
 * tool): the column naming the document each row belongs to, the text
 * column holding the document's text, and the column ordering its rows when
 * the load cut it into several. A table of files loaded as passages - one
 * row per passage of a file, every passage carrying the file's `path` -
 * holds each file as the rows sharing that path, and a caller with no way to
 * read one whole pages it through `sql` a few passages a statement, many
 * calls a document. */
export interface TableDocument {
  /** The text column naming a row's document: the table's own `path`, or a
   * name ending in `_path`. */
  pathColumn: string;
  /** The text column holding the document: the one the load cut into
   * passages (`TableChunking.column`), else the one the doors search. */
  textColumn: string;
  /** The column numbering a document's passages in order: the load's own
   * numbering column (`TableChunking.indexColumn`), else - for a table whose
   * load left no record - the column a hydrate load numbers passages with by
   * default, when the table has it; null for a table with neither, whose rows
   * are read in the order the platform returns them. */
  orderColumn: string | null;
  /** For a document of records only (no `orderColumn`): the columns a row's
   * line is read from, each that holds text joined in this order, where a
   * row's text can sit in more than one (a conversation's message or a
   * tool's result). Absent, the line is `textColumn`'s. */
  textColumns?: readonly string[];
}

/** The chunking a hydrate job's record says it loaded `fields` with, or null
 * when it cut nothing - or when the table lacks the chunked or the numbering
 * column, which is a record of some other load under the name, or a
 * numbering column the load had to rename, and says nothing sure about this
 * table. */
export function chunkingFrom(record: RowRecord | null | undefined, fields: SchemaField[]): TableChunking | null {
  const request = record?.request as RowRecord | undefined;
  const chunk = request?.chunk as RowRecord | undefined;
  if (!chunk || typeof chunk.column !== "string" || !chunk.column) return null;
  const indexColumn = typeof chunk.index_column === "string" && chunk.index_column ? chunk.index_column : DEFAULT_CHUNK_INDEX_COLUMN;
  const names = new Set(fields.map((f) => f.name));
  if (!names.has(chunk.column) || !names.has(indexColumn)) return null;
  const maxTokens = typeof chunk.max_tokens === "number" && Number.isFinite(chunk.max_tokens) ? chunk.max_tokens : null;
  return { column: chunk.column, indexColumn, maxTokens };
}

/** The one sentence a table cut into passages carries: what a row is, and
 * how a whole record is read from its rows. Told nothing, a caller takes a
 * first passage for the whole record - answering "which records run
 * longest" from each one's first passage - and spends calls sampling columns
 * to learn what a row is. The caller reads it in the `sql` text; the
 * platform's retrieval loop carries the same sentence in its own context.
 * Empty for a table loaded one row per record. */
export function chunkingNote(chunking: TableChunking | undefined): string {
  if (!chunking) return "";
  const { column, indexColumn, maxTokens } = chunking;
  const size = maxTokens === null ? "" : ` of up to ${maxTokens} tokens`;
  return (
    `Each row is one passage of a record, not the record: the load cut every record's ${column} into passages${size}, ` +
    `one row each, numbered by ${indexColumn} from 0, so ${column} on a row is that passage alone - a record's whole ` +
    `${column} is all of its rows (SUM(LENGTH(${column})) grouped by a column every passage of the record shares, ` +
    `such as its name or id), a record is counted once with ${indexColumn} = 0, and the record's other long text and ` +
    `nested columns are filled on its ${indexColumn} = 0 row alone. `
  );
}

/** What the record of the hydrate job that loaded a table says the job
 * embedded: the vector column, and the text columns it embeds, in order. */
export interface LoadEmbedding {
  column: string;
  source: string[];
}

/** The embedding a hydrate job's record says it filled `fields` with, from
 * the names and roles the job settled on (`schema.embed`), or null when it
 * embedded nothing - or when the table lacks the column or a source the
 * record names, which is a record of some other load under the name and
 * says nothing sure about this table. */
export function loadEmbeddingFrom(record: RowRecord | null | undefined, fields: SchemaField[]): LoadEmbedding | null {
  const settled = record?.schema as RowRecord | undefined;
  const embed = settled?.embed as RowRecord | undefined;
  if (!embed || typeof embed.column !== "string" || !embed.column) return null;
  const source = Array.isArray(embed.source) ? embed.source.filter((name): name is string => typeof name === "string") : [];
  const names = new Set(fields.map((f) => f.name));
  if (!names.has(embed.column) || !source.every((name) => names.has(name))) return null;
  return { column: embed.column, source };
}

/** One column of the table as the tool text names it. */
export interface TableColumn {
  name: string;
  /** The type as shown to the model: the platform's spelling for a scalar,
   * `list<item>` for a list, `vector<dim>` for a vector column - whoever
   * fills it, as the platform reports it - and `embedding` for the column
   * the build before the seam reported the platform fills. */
  type: string;
}

export interface TableShape {
  table: string;
  /** Every column in schema order, the embedding column included. */
  columns: TableColumn[];
  /** The column the platform embeds and can embed a query for, or null when
   * the table has none: the candidate `vectorCandidate` reads off the
   * descriptors - a column the schema types `embedding`, or a `vector`
   * column the record of the hydrate job that loaded the table says the job
   * embedded - and, in a shape `resolveTableShape` built, one the platform
   * then embedded a query for (`platformEmbedsQueriesFor`), the check of the
   * column's model. Never the card's role alone or the `vector` type alone:
   * both mark a client-filled vector column too, and a query can only be
   * sent as text against a column the platform embeds itself, with the
   * model that filled it. */
  vectorColumn: string | null;
  /** What the embedding column embeds - the schema's `source`, or the load
   * record's - empty without one. */
  vectorSource: string[];
  /** Set when `vectorColumn` is LOCAL_EMBEDDING_COLUMN: the platform has no
   * model for it, so a query is embedded on this machine and sent as a
   * vector (`searchRows`), never as text. */
  vectorEmbeddedHere?: boolean;
  /** The columns carrying a full-text index: the card's `fts` roles when a
   * card names any, else the LargeUtf8 columns - hydrate casts exactly the
   * indexed and embedded text columns to LargeUtf8 and leaves the rest Utf8,
   * so for a table with no card yet the type is the role. */
  textColumns: string[];
  /** True when no card named a full-text role and the LargeUtf8 types stood
   * in for one. An inferred list can name a column the platform embeds but
   * does not index (hydrate casts both kinds to LargeUtf8), so the tool text
   * says the list is inferred rather than stating it as the table's. */
  textColumnsInferred: boolean;
  /** The text column the doors search by default - one of `textColumns`
   * whenever there is one, since a search or token match over a column with
   * no full-text index is refused by the engine: the one the card names as
   * the table's prose (`text_column`) when it is among them, else one picked
   * by its name; "" when the table has no full-text column, and then no
   * search or find is offered over it. */
  primaryText: string;
  /** The columns a filter or GROUP BY reads as on any table: neither text,
   * nor list, nor vector. The tool text writes its examples with these. */
  scalarColumns: string[];
  /** The list columns - several values per row, filtered with array
   * functions rather than equality; the tool text says so when there are any. */
  listColumns: string[];
  /** The column that names a row: the card's `key` role, else the first
   * `id` / `*_id` column, else the engine's own `_id`. A lookup's key - the
   * whole of a row is one sql away by it - and never what an answer cites:
   * see `linkColumn`. */
  keyColumn: string;
  /** The text column holding each row's link (`url`, `link`, `href`, `uri`,
   * or a name ending in one after an underscore, `apply_url`), or null when
   * the table has none. What a row is cited by, as a markdown link, by the
   * owner's rule (2026-10-01: "either have those ids be links or not show
   * them on non-code corpora"): on the Wikipedia table, keyed by the
   * engine's `_id`, the answer cited rows by 32-digit ids that meant nothing
   * to a reader. Read off the name because nothing else marks it: a card's
   * roles are fts, scalar and vector (the platform's card builder), none a link. */
  linkColumn: string | null;
  /** The text column naming what a row is (`name`, `title`, or a name ending
   * in one after an underscore), the text of a row's link; null when no
   * column is named so. */
  titleColumn: string | null;
  /** Whether the table is the chunks table this client builds - path,
   * start_line, end_line and content. Such a table takes the constants and
   * code paths the doors always had. */
  isChunks: boolean;
  /** The row as a hit carries it: every column but the vector ones, with
   * `_id` first when nothing in the table keys a row. What a find selects -
   * a token match has no rank, so no `score` is asked for beyond a column
   * of the table's own that happens to bear the name. */
  rowColumns: string[];
  /** What a search asks the platform for: `rowColumns` and `score`, which
   * the platform returns only when it is named - once, whether or not the
   * table has a column called that. */
  projection: string[];
  /** The lean card as the platform served it, when the table has one - read
   * here for its roles and kept so the tool text can fold it in without a
   * second fetch. Absent for a table the optimizer has not swept yet. */
  card?: RowRecord;
  /** Whether the deployment knows where the documents the table's rows were
   * made from lie, so the platform answers a row's page (`pages` beside the
   * card on the table_card route, from the platform's
   * `gateway_settings.pages`). Absent for a table with no pages or no card. */
  pages?: boolean;
  /** How the load cut the table's rows into passages, from the hydrate job
   * that loaded it (`chunkingFrom`). Absent for a table loaded one row per
   * record, or whose load left no record. */
  chunking?: TableChunking;
  /** How a whole document is read back from the table (`TableDocument`).
   * Absent for a table with no path column or no text column: its rows are
   * records, read by their key with `sql`. */
  document?: TableDocument;
}

/** The platform's type spellings for the three non-scalar column kinds. */
const EMBEDDING_TYPE = "embedding";
const VECTOR_TYPE = "vector";
const LIST_TYPE = "list";

/** The wire types of a vector column in the platform's described schema:
 * `vector`, what the platform reports for every float vector column, the
 * one it embeds itself included; `embedding`, what the build before the seam
 * reported for that one. The demo's rule (`isVectorField` in
 * demo/platform-health.mjs), matched here exactly rather than imported: the
 * client is its own npm package, built from client/src alone (tsconfig
 * rootDir, package.json `files`), so it cannot import a file of the demo's;
 * and the demo runs from source with no build step and reaches the client
 * only as a spawned process (client/dist/cli.js), so it imports none of the
 * client's modules either. */
const VECTOR_TYPES = new Set([VECTOR_TYPE, EMBEDDING_TYPE]);

/** Whether a described field is a vector column, by the demo's rule. That
 * alone does not make it searchable by meaning: see `vectorCandidate` and
 * `platformEmbedsQueriesFor`. */
export function isVectorField(field: SchemaField | null | undefined): field is SchemaField {
  return field != null && VECTOR_TYPES.has(field.type) && typeof field.name === "string";
}

/** The text spellings hydrate gives the columns it indexes and embeds. */
const LARGE_TEXT_TYPES = new Set(["large_utf8", "large_string"]);

/** Every text spelling: the types a link or a title can be held in. */
const TEXT_TYPES = new Set(["utf8", "string", ...LARGE_TEXT_TYPES]);

/** The card's index roles this shape reads (the platform's vocabulary). */
const ROLE_FTS = "fts";
const ROLE_KEY = "key";
const ROLE_VECTOR = "vector";

/** The engine's own row id, present on every table and returned by every
 * search function; the key of last resort. */
export const ENGINE_ID_COLUMN = "_id";

/** The column a search hit's rank travels in; returned only when asked for. */
export const SCORE_COLUMN = "score";

/** The columns that make a table the chunks table this client builds. */
const CHUNK_COLUMNS = ["path", "start_line", "end_line", CONTENT_COLUMN];

/** A text column whose name says it holds the text: preferred as the column
 * the doors search when a table has several. */
const TEXT_NAME_HINT = /content|body|description|text|abstract|summary/i;

/** A column whose name says it identifies the row. */
const KEY_NAME = /^(id|_id|.+_id)$/i;

/** The words a column holding a row's link is named by, alone or after an
 * underscore (`url`, `apply_url`). */
const LINK_WORDS = ["url", "link", "href", "uri"];
/** The words a column naming what a row is goes by, alone or after an
 * underscore (`title`, `display_name`). */
const TITLE_WORDS = ["name", "title"];
/** The word a column naming the document a row belongs to goes by, alone or
 * after an underscore (`path`, `file_path`). */
const PATH_WORDS = ["path"];

/** The first text column named by one of `words`: a name that is the word
 * itself before one that ends in `_word`, so a table with `url` and
 * `image_url` links a row by its `url`. Null when no text column is. */
function textColumnNamed(fields: SchemaField[], words: string[]): string | null {
  const text = fields.filter((f) => TEXT_TYPES.has(f.type));
  const bare = text.find((f) => words.includes(f.name.toLowerCase()));
  const suffixed = text.find((f) => words.some((word) => f.name.toLowerCase().endsWith(`_${word}`)));
  return (bare ?? suffixed)?.name ?? null;
}

/** One column's type as the tool text shows it. */
function renderType(field: SchemaField): string {
  if (field.type === LIST_TYPE) return `list<${field.item ?? "?"}>`;
  if (field.type === VECTOR_TYPE) return `vector<${field.dim ?? "?"}>`;
  return field.type;
}

/** The column a writer fills with all-MiniLM-L6-v2 at full precision on its
 * own machine, where the platform embeds nothing for the account (the
 * hermes-infino plugin's `local_embedding`, tables.py there). The schema
 * shows it as a plain vector, as it shows any client-filled one, so the name
 * is what says which model filled it: the platform has no model for it and
 * refuses a query sent as text, and a query embedded here with that model
 * (embedder.ts, LOCAL_DATABASE_MODEL) ranks against it. */
export const LOCAL_EMBEDDING_COLUMN = "local_embedding";
/** That model's width: a column of the name and another width is some other
 * writer's, and is not searched with a query embedded here. */
export const LOCAL_EMBEDDING_DIM = 384;

/** The column a query can be sent against, and what it embeds: as text, for
 * the platform to embed, or, `embeddedHere`, as a vector embedded on this
 * machine (LOCAL_EMBEDDING_COLUMN). */
export interface QueryableVector {
  name: string;
  source: string[];
  embeddedHere?: boolean;
}

/** The card's columns that carry a name, the index role it gives each, and
 * whether it names any column at all - a card that does is the truth about
 * the table's roles. */
function cardRoles(card: RowRecord | null | undefined): {
  cardColumns: CardColumn[];
  roles: Map<string, string | undefined>;
  hasCard: boolean;
} {
  const cardColumns = Array.isArray(card?.schema) ? (card.schema as CardColumn[]).filter((c) => typeof c?.name === "string") : [];
  return { cardColumns, roles: new Map(cardColumns.map((c) => [c.name, c.index])), hasCard: cardColumns.length > 0 };
}

/** The vector column a search by meaning could run over, before the
 * platform is asked whether it embeds a query for it
 * (`platformEmbedsQueriesFor`), or null. The inner loop offers a vector
 * column only where the column's embedding spec names the model the worker
 * embeds queries with (the platform's worker `embeddable_vectors`); any
 * other vector column - filled by a caller, or under another model - is not
 * offered, since a query embedded by this deployment would rank against it
 * meaninglessly.
 *
 * Nothing the client reads names the model. /v1/schema gives a vector
 * column its width alone, the card its role, and the load's record its
 * column and source; the model rides in the column's Arrow field metadata,
 * which /v1/schema does not carry. So the candidate is a column on the
 * platform's own word that it filled it - the schema's `embedding` type (the
 * build before the seam said so in the type), or a `vector` column the
 * record of the hydrate job that loaded the table says the job embedded,
 * with a width, and with the card's `vector` role where there is a card -
 * and whether the model that filled it is the one the platform embeds
 * queries with is the platform's to say. With no such record, the table's
 * one vector column, or the one its card names, is the candidate and that
 * same check decides (a table copied from a hydrated one carries its
 * vectors and no record). Any other vector column is no candidate, and
 * `onNote` hears why. */
export function vectorCandidate(
  fields: SchemaField[],
  card: RowRecord | null | undefined,
  load: RowRecord | null | undefined,
  onNote: (line: string) => void = () => {},
): QueryableVector | null {
  const { roles, hasCard } = cardRoles(card);
  const embedding = fields.find((f) => f.type === EMBEDDING_TYPE);
  if (embedding) return { name: embedding.name, source: embedding.source ?? [] };
  const vectors = fields.filter(isVectorField);
  if (vectors.length === 0) return null;
  // Filled on the writer's machine with the model this client embeds a query
  // with: searched with the query embedded here, whatever a card or a load
  // record says, since neither knows the model.
  const here = vectors.find((f) => f.name === LOCAL_EMBEDDING_COLUMN && f.dim === LOCAL_EMBEDDING_DIM);
  if (here) return { name: here.name, source: [], embeddedHere: true };
  const embedded = loadEmbeddingFrom(load, fields);
  let field = embedded ? vectors.find((f) => f.name === embedded.column) : undefined;
  const refuse = (name: string, why: string): null => {
    onNote(`vector column ${name} is not searched by meaning: ${why}`);
    return null;
  };
  if (!embedded || !field) {
    // No record of a load that embedded a column: a table made by a copy or
    // a statement rather than a hydrate job - one copied from a hydrated
    // table, vectors and all - and without this such a table is searched by
    // keyword alone. The platform's check of the
    // column (`platformEmbedsQueriesFor`) is what says whether it embeds
    // queries for it, so the column is a candidate all the same when the
    // table has one vector column, or its card names one; of several that
    // nothing names, none is guessed at.
    const named = hasCard ? vectors.find((f) => roles.get(f.name) === ROLE_VECTOR) : undefined;
    field = named ?? (vectors.length === 1 ? vectors[0] : undefined);
    if (!field) {
      return refuse(vectors.map((f) => f.name).join(", "), "no record of the load that made the table says the platform embedded it, and nothing names one of them");
    }
  }
  if (!(typeof field.dim === "number" && field.dim > 0)) return refuse(field.name, "the schema gives it no width");
  if (hasCard && roles.get(field.name) !== ROLE_VECTOR) {
    return refuse(field.name, `the table's card gives it the role ${roles.get(field.name) ?? "none"}, not ${ROLE_VECTOR}`);
  }
  return { name: field.name, source: embedded?.column === field.name ? embedded.source : [] };
}

/** The text the vector check embeds. Any text serves: the platform checks
 * the column's model before it embeds anything, and one word is the least
 * there is to embed. */
const VECTOR_CHECK_TEXT = "check";
/** The rows the vector check asks for: the fewest a search returns. */
const VECTOR_CHECK_K = 1;

/** Whether the platform embeds a query for `vector` with the model that
 * filled it, asked of the platform itself: one search by meaning for one row
 * (`vector_search` with `query_text`). The platform runs it only for an
 * embedding column of the model it embeds queries with, and refuses any
 * other, naming both models when they differ - the platform loop's own
 * check, made by the code that embeds every `search` and every
 * `{{q:"..."}}`, and the one place the column's model can be read: a
 * `vector` column the load's record names was filled with the model the
 * platform embedded with then, which need not be the one it embeds with
 * now, and a table can be loaded under a model of its own.
 *
 * Any failure leaves the column unoffered, said to `onNote` in the
 * platform's words: a refusal is the platform's no, and anything else - an
 * embedding server that is starting, a platform that cannot be reached -
 * leaves the match unestablished, and the inner loop's rule for a column
 * whose model it cannot match is not to offer it. `check` should not wait
 * out a starting server: the check runs before the session it serves can
 * start, and a server's start takes longer than that can wait. */
export async function platformEmbedsQueriesFor(
  check: Pick<HostedDb, "vectorSearchText">,
  table: string,
  vector: QueryableVector,
  onNote: (line: string) => void = () => {},
): Promise<boolean> {
  try {
    await check.vectorSearchText(table, vector.name, VECTOR_CHECK_TEXT, VECTOR_CHECK_K);
    return true;
  } catch (err) {
    onNote(
      `vector column ${vector.name} is not searched by meaning: the platform did not embed a query for it ` +
        `(${(err as Error).message})`,
    );
    return false;
  }
}

/** What a caller of `tableShapeFrom` can ask of the choices it makes, and
 * hear about them. */
export interface ShapeOptions {
  /** Hears each column the shape could have used and did not, and why - a
   * vector column it does not search by meaning. For a log line. */
  onNote?: (line: string) => void;
  /** The vector column the shape takes, when the caller has settled it:
   * `resolveTableShape` passes the candidate the platform embedded a query
   * for, or null. Absent, the shape takes the candidate unchecked - a read
   * of the descriptors alone, for a caller that hands it a table. */
  vector?: QueryableVector | null;
}

/** The shape of `table` from its schema descriptors and, when it has one,
 * its card, and the record of the hydrate job that loaded it. Pure, so a
 * test can hand it any table. Its vector column is `options.vector` when
 * given, else the unchecked candidate (`vectorCandidate`). */
export function tableShapeFrom(
  table: string,
  fields: SchemaField[],
  card?: RowRecord | null,
  load?: RowRecord | null,
  options: ShapeOptions = {},
): TableShape {
  const { cardColumns, roles, hasCard } = cardRoles(card);
  const names = new Set(fields.map((f) => f.name));
  const onNote = options.onNote ?? (() => {});

  // The card's roles are the truth when there is a card: the optimizer probed
  // every text column for an index, so a card that names no fts column
  // describes a table with none, and the doors must say so rather than search
  // a column the engine will refuse. Only with NO card are the types read -
  // hydrate casts exactly the columns it indexes or embeds to LargeUtf8.
  //
  // A plain Utf8 column no longer stands in when nothing is LargeUtf8: the
  // optimizer probes LargeUtf8 columns alone for an index (the platform's card
  // builder), so the platform's own card never calls a Utf8 column
  // full-text, and standing one in sent a search and a find the engine
  // refuses - the Berka tables (2026-10-01), hydrated with no full-text
  // index, would have been searched on a transaction's `type`. Such a table
  // has no text column, and its tool text says so.
  const cardText = fields.filter((f) => roles.get(f.name) === ROLE_FTS).map((f) => f.name);
  const typedText = fields.filter((f) => LARGE_TEXT_TYPES.has(f.type)).map((f) => f.name);
  const textColumnsInferred = !hasCard;
  const textColumns = hasCard ? cardText : typedText;

  // The platform reports its own embedding column as `vector` since the
  // seam, and this read only `embedding`: on the Wikipedia table (emb,
  // 768 wide, embedded from name and sections by the hydrate job) every
  // search ran BM25 alone and the sql text said "No vector column"
  // (2026-10-01, 27 searches on chunks_wikipedia_v5, every one `keyword`).
  // The column is offered only once the platform has said it embeds a query
  // for it with the model that filled it (`resolveTableShape`).
  const vector = options.vector !== undefined ? options.vector : vectorCandidate(fields, card, load, onNote);
  const vectorColumn = vector?.name ?? null;
  const vectorSource = vector?.source ?? [];
  // The column the card names as the table's prose (`text_column`: what the
  // platform embeds and its own loop searches) comes first, when the engine
  // can search it; the pick by name stood in for it on a table of thousands
  // of columns and picked one named like the text that holds none. Then
  // the embedding's source, preferred only when it is itself indexed: a
  // table can embed a column it does not index (the jobs table embeds
  // `title` and indexes `description_html`), and a search sent against the
  // unindexed one is refused by the engine.
  const prose = card?.text_column;
  const cardProse = typeof prose === "string" && textColumns.includes(prose) ? prose : undefined;
  const primaryText =
    cardProse ??
    textColumns.find((name) => TEXT_NAME_HINT.test(name)) ??
    vectorSource.find((name) => textColumns.includes(name)) ??
    textColumns[0] ??
    "";

  const cardKey = cardColumns.find((c) => c.index === ROLE_KEY && names.has(c.name))?.name;
  const keyColumn = cardKey ?? fields.find((f) => KEY_NAME.test(f.name))?.name ?? ENGINE_ID_COLUMN;

  const rowColumns = fields.filter((f) => f.type !== EMBEDDING_TYPE && f.type !== VECTOR_TYPE).map((f) => f.name);
  if (keyColumn === ENGINE_ID_COLUMN) rowColumns.unshift(ENGINE_ID_COLUMN);
  // A table with its own `score` column names it once: the platform reads a
  // repeated name as one projection either way, and a hit has one cell.
  const projection = rowColumns.includes(SCORE_COLUMN) ? [...rowColumns] : [...rowColumns, SCORE_COLUMN];

  const chunking = chunkingFrom(load, fields);
  const pathColumn = textColumnNamed(fields, PATH_WORDS);
  const documentText = chunking?.column ?? primaryText;
  const document: TableDocument | null =
    pathColumn && documentText
      ? {
          pathColumn,
          textColumn: documentText,
          orderColumn: chunking?.indexColumn ?? (names.has(DEFAULT_CHUNK_INDEX_COLUMN) ? DEFAULT_CHUNK_INDEX_COLUMN : null),
        }
      : null;
  const text = new Set(textColumns);
  const listColumns = fields.filter((f) => f.type === LIST_TYPE).map((f) => f.name);
  const scalarColumns = fields
    .filter((f) => !text.has(f.name) && f.type !== LIST_TYPE && f.type !== EMBEDDING_TYPE && f.type !== VECTOR_TYPE)
    .map((f) => f.name);

  return {
    table,
    columns: fields.map((f) => ({ name: f.name, type: renderType(f) })),
    vectorColumn,
    vectorSource,
    ...(vector?.embeddedHere && vectorColumn ? { vectorEmbeddedHere: true } : {}),
    textColumns,
    textColumnsInferred,
    primaryText,
    scalarColumns,
    listColumns,
    keyColumn,
    linkColumn: textColumnNamed(fields, LINK_WORDS),
    titleColumn: textColumnNamed(fields, TITLE_WORDS),
    isChunks: CHUNK_COLUMNS.every((name) => names.has(name)),
    rowColumns,
    projection,
    ...(card ? { card } : {}),
    ...(chunking ? { chunking } : {}),
    ...(document ? { document } : {}),
  };
}

/** How `resolveTableShape` reads a table: `tableShapeFrom`'s options but the
 * vector, which it settles itself, and the client it asks the platform
 * through whether it embeds a query for the table's vector column. */
export interface ResolveOptions extends Omit<ShapeOptions, "vector"> {
  /** The client the vector check goes through (`platformEmbedsQueriesFor`);
   * the `hosted` client when absent. A caller whose `hosted` client waits out
   * a cold start passes one that does not: an embedding server that is
   * starting takes longer than a session's startup can wait. */
  checkWith?: Pick<HostedDb, "vectorSearchText">;
  /** Whether the platform is asked, here, to embed a query for the table's
   * vector column. True when absent. False for the other tables of a
   * database: each check is a search by meaning, which loads that table's
   * vector index on the worker, and run at startup for every table of a
   * database of dozens of tables they can fill the worker's memory and stall
   * it. Unchecked, the column is offered as the card and the load
   * describe it, and the platform embeds the query when a statement first
   * searches it, answering with its own words if it cannot. */
  checkVector?: boolean;
  /** The table's schema, when the caller read it already (`cardLayouts`
   * reads every table's for the shares); absent, it is read here. */
  fields?: SchemaField[];
  /** The budget the card is asked for within (`TableCardOptions`): the
   * table's share of the whole columns and map families the tables of this
   * server lay their cards out within, as the platform's own loop lays them
   * out for one prompt. Absent, the card comes as stored. */
  card?: CardBudget;
}

/** A table's share of the card budget: how many columns its card lists
 * whole and how many name families its map holds. */
export interface CardBudget {
  whole: number;
  families: number;
}

/** The whole columns the cards of one server share, and the least a table
 * keeps when several share them; the map families likewise. The platform's
 * own loop lays the cards of one prompt out within the same four figures, so the model outside the loop and the one inside read
 * a wide table the same way. Sized per table, one table of 4,692 columns put
 * 2.4 million characters into the sql tool's text. */
export const WHOLE_COLUMNS = 200;
export const WHOLE_COLUMNS_FLOOR = 20;
export const MAP_FAMILIES = 20;
export const MAP_FAMILIES_FLOOR = 4;

/** Each table's share of `budget` whole columns when the tables of `sizes`
 * (their column counts) share one text: an even share each, a table with
 * fewer columns than its share taking only what it has and leaving the rest
 * to the others, and none below `floor`. The loop's `whole_allowances`, the
 * same arithmetic. */
export function wholeAllowances(sizes: readonly number[], budget: number, floor: number): number[] {
  const order = sizes.map((_, i) => i).sort((a, b) => sizes[a] - sizes[b]);
  const allowances = sizes.map(() => 0);
  let remaining = budget;
  order.forEach((i, served) => {
    const share = Math.floor(remaining / (sizes.length - served));
    const take = Math.min(sizes[i], Math.max(share, floor));
    allowances[i] = take;
    remaining = Math.max(0, remaining - take);
  });
  return allowances;
}

/** Each table's share of `budget` map families when `tables` share one
 * text, never below `floor`. The loop's `families_allowance`. */
export function familiesAllowance(tables: number, budget: number, floor: number): number {
  return Math.max(Math.floor(budget / Math.max(tables, 1)), floor);
}

/** The tables of the database other than `table`, as the platform lists
 * them: what a statement over `table` may join. The platform is the one that
 * knows a database's tables; a list typed into a deployment goes stale, and
 * the model never learns of the tables left off it. A platform that cannot
 * list them leaves `table` alone, said on `onNote`. */
export async function databaseTables(
  hosted: Pick<HostedDb, "listTables">,
  table: string,
  onNote: (line: string) => void = (line) => console.error(line),
): Promise<string[]> {
  try {
    return (await hosted.listTables()).filter((name) => name !== table);
  } catch (err) {
    onNote(`the database's tables could not be listed, so ${table} is described alone: ${(err as Error).message}`);
    return [];
  }
}

/** A table's schema and its share of the card budget. */
export interface CardLayout extends CardBudget {
  fields: SchemaField[];
}

/** The schemas of `tables` and each one's share of the card budget
 * (`layouts`), read before any card is asked for: the shares follow the
 * tables' widths. A table whose schema could not be read is in `failures`
 * with the error, for the caller to describe the table as it does any it
 * cannot read - one read, not a second attempt. The schemas are read at
 * once, each answer kept in the order the tables were given. */
export async function cardLayouts(
  hosted: Pick<HostedDb, "schema">,
  tables: readonly string[],
): Promise<{ layouts: Map<string, CardLayout>; failures: Map<string, Error> }> {
  const answers = await Promise.all(
    tables.map(async (table) => {
      try {
        const fields = (await hosted.schema(table)) as unknown;
        if (!Array.isArray(fields)) throw new Error(`schema of ${table}: expected the platform's column descriptors, got ${typeof fields}`);
        return { table, fields: fields as SchemaField[] };
      } catch (err) {
        return { table, error: err as Error };
      }
    }),
  );
  const read: { table: string; fields: SchemaField[] }[] = [];
  const failures = new Map<string, Error>();
  for (const answer of answers) {
    if (answer.fields) read.push({ table: answer.table, fields: answer.fields });
    else if (answer.error) failures.set(answer.table, answer.error);
  }
  const allowances = wholeAllowances(
    read.map((r) => r.fields.length),
    WHOLE_COLUMNS,
    WHOLE_COLUMNS_FLOOR,
  );
  const families = familiesAllowance(read.length, MAP_FAMILIES, MAP_FAMILIES_FLOOR);
  const layouts = new Map(read.map((r, i) => [r.table, { fields: r.fields, whole: allowances[i], families }]));
  return { layouts, failures };
}

/** The stored card of `table` at `tier`, or the lean one where the
 * optimizer has written no card at that tier yet - the lean card is the one
 * every swept table has, and the platform's own loop falls back the same way
 * for a rung whose tier a table has no card at (`rung_prompt`). `onNote`
 * hears the fallback. Only "no card at that tier" falls back: any other
 * failure - a database still starting, a refused key - would fail the lean
 * read the same way, so it rejects at once rather than ask twice (a cold
 * start must not hold the session's startup for a second attempt). Rejects
 * as the lean read does when there is no card at all. */
export async function fetchCard(
  hosted: Pick<HostedDb, "tableCard">,
  table: string,
  tier: string | undefined,
  onNote?: (line: string) => void,
  options: TableCardOptions = {},
): Promise<RowRecord> {
  if (tier === undefined || tier === LEAN_CARD_TIER) return hosted.tableCard(table, tier, options);
  try {
    return await hosted.tableCard(table, tier, options);
  } catch (err) {
    if (!(err instanceof HostedError && err.status === HTTP_NOT_FOUND)) throw err;
    onNote?.(`no ${tier} card for ${table} (${err.message}); folding in the ${LEAN_CARD_TIER} card`);
    return hosted.tableCard(table, LEAN_CARD_TIER, options);
  }
}

/** The shape of `table` on the hosted database: its schema, and its card at
 * `cardTier` when the platform has one (`fetchCard`). The card is best-effort - a table
 * the optimizer has not swept yet has none, and the schema alone describes
 * such a table well enough to search it - but the schema is not: without it
 * nothing here knows what to ask for. `onNoCard` hears why the card was not
 * served, for a caller that wants to log the platform's words; the shape
 * itself just goes without one. Two reads, and a third with `readLoad`: the
 * record of the hydrate job that loaded the table, for how it cut the rows
 * (`chunking`) and whether the platform embedded its vector column
 * (`vectorCandidate`) - best-effort like the card, since a table loaded
 * another way has no such record. Without the record a `vector` column is
 * not searched by meaning. And one more where the table has a candidate
 * vector column: the platform asked to embed a query for it
 * (`platformEmbedsQueriesFor`), through `options.checkWith` when given,
 * else `hosted`; a column it does not embed one for is not searched by
 * meaning either. The rest of `options` go to `tableShapeFrom`. */
export async function resolveTableShape(
  hosted: Pick<HostedDb, "schema" | "tableCard" | "vectorSearchText"> & Partial<Pick<HostedDb, "hydrateJob">>,
  table: string,
  cardTier?: string,
  onNoCard?: (err: unknown) => void,
  readLoad = false,
  options: ResolveOptions = {},
): Promise<TableShape> {
  const fields = options.fields ?? ((await hosted.schema(table)) as unknown);
  if (!Array.isArray(fields)) throw new Error(`schema of ${table}: expected the platform's column descriptors, got ${typeof fields}`);
  let card: RowRecord | null = null;
  let pages = false;
  try {
    // The route answers the card bare or wrapped in a record, as the sql
    // description's own fetch has always allowed for. Whether the table has
    // pages rides beside the card, on the record.
    const record = await fetchCard(hosted, table, cardTier, options.onNote, options.card ?? {});
    const inner = record?.card ?? record;
    if (inner && typeof inner === "object") card = inner as RowRecord;
    pages = record?.pages === true;
  } catch (err) {
    // no card yet: the schema alone stands
    onNoCard?.(err);
  }
  let load: RowRecord | null = null;
  if (readLoad && hosted.hydrateJob) {
    try {
      load = await hosted.hydrateJob(table);
    } catch {
      // not loaded by a hydrate job, or its record is gone: nothing is said
      // about passages, and no `vector` column is searched by meaning
    }
  }
  const { onNote } = options;
  const candidate = vectorCandidate(fields as SchemaField[], card, load, onNote);
  // A column embedded here is not asked about: the platform has no model
  // for it, and refuses the check by design.
  const checked =
    options.checkVector === false ||
    !candidate ||
    candidate.embeddedHere === true ||
    (await platformEmbedsQueriesFor(options.checkWith ?? hosted, table, candidate, onNote));
  const vector = candidate && checked ? candidate : null;
  const shape = tableShapeFrom(table, fields as SchemaField[], card, load, { onNote, vector });
  return pages ? { ...shape, pages } : shape;
}

// --- rows as hits -----------------------------------------------------------------

/** Characters kept of a text column in a search or find hit. The text is a
 * snippet - enough to tell what the row is and whether it is the one - and
 * the whole value is one `sql` away by the row's key. A job description runs
 * to several thousand characters of HTML, and ten of those per search would
 * cost more than the answer.
 *
 * Long enough to hold a passage whole. Document passages typically run from
 * about one to under three thousand characters; at 500 a hit showed a fifth
 * of most of them, and the figure a question turned on was cut out of the
 * text the caller read. At 3,000 they read whole; ten hits are about the
 * 24,000 characters the loop allows one tool result. */
export const SNIPPET_CHARS = 3_000;

/** The named entities HTML text carries most - the five the escaping itself
 * produces, and the typographic ones a posting's editor writes - decoded so a
 * snippet reads as prose; numeric references are decoded by rule, and any
 * other name is left as it came. */
const HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "\u{2014}",
  ndash: "\u{2013}",
  hellip: "\u{2026}",
  lsquo: "\u{2018}",
  rsquo: "\u{2019}",
  ldquo: "\u{201C}",
  rdquo: "\u{201D}",
  bull: "\u{2022}",
};
const ENTITY = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;
const TAG = /<[^>]*>/g;
const WHITESPACE = /\s+/g;

/** What marks a value as HTML rather than prose that happens to hold a `<`:
 * a tag - `<` and a letter, an optional closing slash before it - found at
 * least HTML_TAGS_MIN times, or a column whose name says so. One tag is not
 * enough: `Vec<T>` is one, and so is a bare `<br>` in a sentence that is
 * otherwise plain. Below the bar the text is kept as it came - a description
 * saying `retry while attempts < max and backoff > 0` loses its middle to a
 * tag stripper that does not ask first. */
const HTML_TAG = /<\/?[a-zA-Z][^>]*>/g;
const HTML_TAGS_MIN = 2;
const HTML_COLUMN = /html/i;

/** The largest Unicode scalar value; a numeric reference past it is left as
 * it came rather than thrown on. */
const MAX_CODE_POINT = 0x10ffff;

function decodeEntities(text: string): string {
  return text.replace(ENTITY, (whole, body: string) => {
    if (body[0] !== "#") return HTML_ENTITIES[body.toLowerCase()] ?? whole;
    const hex = body[1] === "x" || body[1] === "X";
    const codePoint = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
    return Number.isFinite(codePoint) && codePoint >= 0 && codePoint <= MAX_CODE_POINT ? String.fromCodePoint(codePoint) : whole;
  });
}

/** Whether `text`, in a column named `column`, is HTML: the column says so,
 * or the text holds HTML_TAGS_MIN tags once its entities are decoded - a
 * stored description is often HTML that was itself entity-escaped, so
 * `&lt;p&gt;` is a tag only once decoded. */
export function looksLikeHtml(text: string, column = ""): boolean {
  if (HTML_COLUMN.test(column)) return true;
  const tags = decodeEntities(text).match(HTML_TAG);
  return tags !== null && tags.length >= HTML_TAGS_MIN;
}

/** `text` as a snippet: whitespace collapsed, cut to SNIPPET_CHARS with a
 * marker on the cut; and when the value is HTML (looksLikeHtml), its tags
 * stripped and its entities decoded first. Entities are decoded before the
 * tags go, since an escaped `&lt;p&gt;` is a tag only once decoded, and once
 * more after, for the `&amp;nbsp;` the first pass turns into an entity.
 * Plain text keeps every character it came with, `<` and `&` included. */
export function snippet(text: string, column?: string): string {
  const prose = looksLikeHtml(text, column) ? decodeEntities(decodeEntities(text).replace(TAG, " ")) : text;
  const plain = prose.replace(WHITESPACE, " ").trim();
  return plain.length > SNIPPET_CHARS ? `${plain.slice(0, SNIPPET_CHARS)}...` : plain;
}

/** A row as a hit: `score` first, then the key, then the other columns in
 * schema order, then the text columns as snippets - so a reader sees what
 * the row is before what it says, and a long text never buries the columns
 * after it. Cells the platform omitted (nulls) stay absent. */
export function rowHit(row: RowRecord, shape: TableShape): RowRecord {
  const text = new Set(shape.textColumns);
  const out: RowRecord = {};
  if (row[SCORE_COLUMN] !== undefined) out[SCORE_COLUMN] = row[SCORE_COLUMN];
  if (row[shape.keyColumn] !== undefined) out[shape.keyColumn] = row[shape.keyColumn];
  for (const name of shape.rowColumns) {
    if (name === SCORE_COLUMN || name === shape.keyColumn || text.has(name) || row[name] === undefined) continue;
    out[name] = row[name];
  }
  for (const name of shape.textColumns) {
    const cell = row[name];
    if (typeof cell === "string") out[name] = snippet(cell, name);
    else if (cell !== undefined) out[name] = cell;
  }
  return out;
}

/** A fact of the platform's loop as a row: `rowHit`'s order and snippets for
 * the table's own columns, then every cell the statement made that is no
 * column of the table's - an aggregate's count, an expression's alias - as
 * it came. A loop's statement is not a projection of the table: `SELECT
 * department, COUNT(*) AS n` is a fact whose answer is the alias, and a hit
 * that carried the table's columns alone would drop it. A cell named for a
 * column the hit leaves out (the vector) stays out. */
export function rowFact(row: RowRecord, shape: TableShape): RowRecord {
  const columns = new Set(shape.columns.map((c) => c.name));
  const out = rowHit(row, shape);
  for (const [name, value] of Object.entries(row)) {
    if (!(name in out) && !columns.has(name) && value !== undefined) out[name] = value;
  }
  return out;
}

/** What identifies `row` in the usage ledger: its key, or the engine id
 * when the key was not returned. */
export function rowKey(row: RowRecord, shape: TableShape): string {
  return String(row[shape.keyColumn] ?? row[ENGINE_ID_COLUMN] ?? "");
}

// --- SQL spelling -------------------------------------------------------------------

/** `text` as a SQL string literal: quotes doubled, the only escaping a
 * literal needs and the whole of the injection surface. */
export function sqlLiteral(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** `name` as a quoted SQL identifier, so a column named with a capital or a
 * space reaches the engine as spelled. */
export function sqlIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
