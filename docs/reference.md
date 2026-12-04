# Reference

The tools, flags, configuration and CLI behind
[SuperGrep](../README.md). The package, the CLI (`cx`) and the MCP
server are still named `code-context`.

## The tools

| tool | runs | what it does | when Claude uses it |
|---|---|---|---|
| `find` | local | every line containing an exact string, with per-file counts like `grep -c`; complete and unranked, and every hit is a real occurrence. Over MCP each match comes in its block of code, trimmed to 4 lines around it unless `chunks` or `context` is set (`chunks: false` is `path:line` like `grep -n`); a result too wide for its budget names the `skip` of each following page | where it would grep: every use or definition of an identifier, an error message, a config key |
| `search` | platform | one ranked pass fusing exact keyword matching (BM25) with semantic similarity; hits carry the code and their citation (`cite`), or with `lines` only the lines of each chunk that carry the query's words, with two lines of context | how a subsystem works, code by meaning or exact term, similar implementations; `lines` over logs and other long records, where the matching lines are the answer |
| `sql` | local, or platform when a statement embeds | read-only SQL over the index, with `bm25_search`, `hybrid_search`, `vector_search` and `token_match` as table functions | counts, rankings and aggregates over the whole repository in one query |
| `read` | local | the numbered lines of the files named, several files in one call, from the index; `from` and `to` cut to a range, and a long file comes back a page at a time | after the index has named the files: every one of them at once, in place of one read per file |

`search` is registered when the server has an account (`install
--platform`, or `--db` by hand); without one the server is `find`, plain
`sql` and `read` over the local index. `find`, `search` and `sql` take an
optional `path` (an absolute repository root) so one server can serve
several repositories in a session, each with its own local index. Each of
the three also takes `queries`, a list of up to sixteen
strings or statements in place of `query`: they run at the same time and
the results come back in the same order, each under its query, so several
lookups are one call and one turn of the agent rather than one per lookup.

### The SQL move

Search-as-a-table composes with aggregation - ranked by relevance, filtered
and tallied by SQL, one engine pass. Lead with `hybrid_search`, which fuses
keyword and meaning so it finds the code whether or not the question's words
are the code's:

```sql
SELECT path, SUM(end_line - start_line + 1) AS ranked_lines, COUNT(*) AS chunks
FROM hybrid_search('chunks', 'content', 'merge small superfiles', 'embedding', {{q}}, 300)
WHERE path LIKE 'src/%'
GROUP BY path ORDER BY ranked_lines DESC LIMIT 15
```
with embed `{"q": "how small superfiles are merged into larger ones"}`. The
total is the lines that ranked in the top 300 for that query, not the file's
length or a repository-wide count. `bm25_search(...)` is the same shape,
keyword-only, for when the topic is a literal string you want counted as
occurrences a reader can check; the server embeds `{{name}}` placeholders
server-side, so agents never handle raw vectors.

### One index in two places

With the machine signed in (`cx login`), the first `search` in a
directory builds the local index and loads the same chunks into that
directory's own database on the account; `cx index --db` does it by hand for
a database you name. Every sync after it (the explicit `cx index`, or the
server's auto-sync as queries arrive) applies the same diff to both, so they
never drift. `find` and plain `sql` read the local copy; `search`, and a
`sql` with a ranked search in it, run on the platform copy, where every
embedding is computed. Without an account the server is the local keyword
index alone, and nothing leaves the machine: no account, no key, no
telemetry. A stored key alone is not an account here: the person has to have
agreed to the upload (`cx login --platform` asks; `cx login --yes` for a key
you already had), and until then the server says which tools are off and
what turns them on.

The keyword index commits first - about a second on a 3,000-chunk
repository - so `find` works within seconds; the platform's vectors backfill
in the background and semantic ranking unlocks when they land. The local
index lives in `.infino/` in the repository root (added to `.gitignore` on
the first build): plain files you can copy or cache in CI.

## Platform flags

Everything about the platform is a command-line flag on the two commands
that touch it, `cx index` and `cx mcp`:

| flag | default | purpose |
|---|---|---|
| `--db <url>` | the directory's own database on the stored account; the local index alone without one | the platform database, `https://host/<database>` (plain `http://` only for localhost) |
| `--api-key-file <path>` | `INFINO_API_KEY` | file holding the bearer key. The key is never an argument, since a process's arguments are visible to every other process on the machine; the environment variable is the one alternative |
| `--embed-provider <platform\|local>` | `platform` | who fills the platform table's vectors: the platform's own model, or this machine's (vectors shipped with the rows) |
| `--analyzer <ascii_lower\|standard>` | the table's own; `ascii_lower` for a first load | `cx index` only: the full-text analyzer the platform table is created with. `ascii_lower` splits code identifiers on `.`, `_`, and `::`. Without the flag a rebuild keeps the analyzer the table has; naming a different one rebuilds it |
| `--db-timeout-ms <n>` | 60000 | per-request timeout |
| `--cold-start-secs <n>` | 120 | how long to keep retrying while the database is not yet ready, before giving up |

Plain `http://` is accepted for a loopback host only
(`http://127.0.0.1:<port>/<database>` or `http://localhost:<port>/<database>`);
any other host must be `https://`, since the bearer key travels in the
request and a non-loopback address is assumed to be reachable over the
network.

## Configuration

| variable | default | purpose |
|---|---|---|
| `CX_INDEX_DIR` | `<repo>/.infino` | where the local index lives |
| `CX_SEARCH_K` | 10 | default number of hits `search` returns (also settable per call and via the CLI `-k` flag) |
| `CX_FIND_LIMIT` | 500 | default number of matching lines one `find` result carries, which is also the hard cap per result; over MCP the lines past it come on the following pages the result names; `total` and `byFile` are complete either way |
| `CX_MAX_FILES` / `CX_MAX_FILE_BYTES` | 500000 / 1MB | indexing caps (files over the file cap are left out; `cx index` warns on every build and sync while the tree is over it, and the tools flag the index as partial) |
| `CX_ROOT` | current directory | default repository root for the MCP server / CLI when not run from the repository (each tool call can override it with a `path` argument) |
| `CX_AUTO_INDEX` | on | `0` makes a query on an unindexed repository error instead of building the index inline |
| `CX_AUTO_SYNC` | on | `0` disables the MCP server's background staleness sync |
| `CX_SYNC_INTERVAL_SECS` | 30 | auto-sync debounce between staleness checks |
| `CX_NO_EMBED` | off | keyword-only mode (with `--db`, the platform copy is keyword-only too) |
| `CX_NO_RECEIPT` | off | `1` turns off usage accounting - the per-call receipt on results and the `cx usage` ledger |
| `CX_LOAD_JOB_MIN_CHUNKS` | `700` | the fewest chunks a write to a platform-embedded table sends by one load job instead of appends: a load job takes about 30 s to start and then embeds several times faster |
| `CX_TABLE` | `chunks` | the hosted table the server reads, for a table loaded from object storage rather than built by `cx index` |
| `CX_DATABASE` | the directory's name | on the stored account, the database this repository's platform tools use: a checkout reading a shared index (one repository's default branch) names it. Naming one makes the checkout read-only on the platform unless `CX_PLATFORM_READ_ONLY=0` |
| `CX_PLATFORM_READ_ONLY` | on with `CX_DATABASE`, else off | builds and syncs keep the local index alone and leave the platform's chunks table as it is, which the MCP `search` tool still reads (`cx search` reads the local index); the server registers no database; the memory hooks write nothing. `0` on whatever keeps a shared index current. The account's data tools (`hydrate`, `hydrate_cancel`) still load into the database they name |
| `CX_LOCAL_DB` | unset | a folder holding an Infino database that another process writes (an agent's memory plugin, for example): the MCP server's `find`, `search`, `sql` and `read` run over its tables on this machine, with no account and no code index. `CX_TABLE` names the table a call reads when it names none; unset, `memory` when the database holds it, else its first table. A stored login is set aside; `--db` beside it is refused |
| `CX_ACCOUNT_DATA` | `account` | how much of the account the server reaches: `account`, `database` or `table` (see [Building on SuperGrep](plugins.md)) |

`CX_LOCAL_DB`, `CX_ACCOUNT_DATA` and `CX_TABLE` naming a table that is not
the code index are moving to the Infino MCP server, and a future release
removes them here: see
[Moving to the Infino MCP server](plugins.md#moving-to-the-infino-mcp-server)
for what replaces each.

Every result carries a **usage receipt**: the tokens it returned, the files
it spanned, and a running session total. For the platform tools the receipt
names what the platform metered for the call, which the platform bills; your
model's side is on your own model bill as usual.

## CLI

```
cx login --platform <url>    get a free account (asks first), store its key at mode 600: every directory has search too
cx login --db <url> --yes < key   store a key you already have, agreed to uploads
cx login --show | --logout   what is stored / forget the key
cx install                   write this repository's MCP entry into .mcp.json, for clients other than the plugin
                             (--platform <url> signs up too; --local-only: find and plain sql, nothing uploaded)
cx index [path]           sync the index (incremental; --full rebuilds, --watch follows edits)
cx find <text>            every line containing the exact text, path:line  (-i, -c per-file counts, --limit)
cx search <query>         exact terms + meaning, one ranked pass           (-k hits, --lines for the matching lines only)
cx sql <statement>        read-only SQL; --embed q="text" fills {{q}}
cx status                 what the index holds, how fresh, vector readiness
cx usage                  ledger of queries run and what each returned  (-n, --all, --clear, --json)
cx chunk                  cut text into the chunks an index would hold: JSON lines {id, path, text} in,
                          one JSON line per chunk out {id, chunk, start_line, end_line, content, symbol?, kind?, scope?};
                          path picks how (definitions, headings, records, lines)
cx mcp                    serve the MCP tools over stdio
cx index --db <url>       also keep the index on an Infino platform database  (--api-key-file, --embed-provider, --analyzer)
cx mcp --db <url>         also serve search over that copy                 (--api-key-file)
```

`cx usage` reads the local ledger at `.infino/usage.jsonl`: every call, from
the CLI or the MCP server, appends one line with the query and a compact
summary of what came back. Two Claude Code hooks (`cx usage --hook` on
`UserPromptSubmit` and `PostToolUse`, matcher `mcp__code-context.*`) add a
per-session tally of how many prompts used the tools and which tool Claude
reached for first.

## Other MCP clients

The server speaks stdio MCP, so Cursor, Codex CLI, Gemini CLI, Windsurf and
Cline take the same `command` and `args` as the Claude Code registration in
their standard server config. Point the server at a repository with
`env: { "CX_ROOT": "/path/to/repo" }` when the client's working directory is
not the repository.

The npm release (`npx -y @infino-ai/code-context mcp`) and the Claude Code
plugin are the same server: with no `--db` it serves the directory it is
started in on the stored account, once `cx login` has stored one, and every
`path` a call names on the same account, each directory in its own database.
`--db` pins one database instead, for a table loaded some other way.

## What it is, and what it isn't

SuperGrep's lane is ranked **content** retrieval and grounded
exploration over it: find code by words or meaning, rank files by how much
they are about a topic, answer a question that spans files with citations.
It does not do structural code intelligence (call-graph tracing, dead-code
detection, type resolution); tools that do are complementary, and MCP servers
stack.

## Architecture

![SuperGrep: find and plain sql locally, search in the cloud, one index in both places](subagent/architecture.svg)

- **Chunking:** tree-sitter (WASM, no native compiles) cuts at definition
  boundaries for TypeScript/JS, Python, Rust, Go, Java, C/C++, Ruby, C#, PHP;
  Markdown splits at headings; everything else falls back to fixed windows.
  Every chunk carries `path, start_line, end_line, lang, symbol, content`,
  the symbol being the definitions the chunk holds, or the definition it is
  part of and that definition's span.
- **Index:** [infino](https://github.com/infino-ai/infino) tables - BM25 and
  IVF vector indexes over a single copy of the data - queried in-process
  through the Node binding locally, and the same table on an Infino platform
  database for `search`, written by the same builds and syncs. Where the
  platform embeds (the default), a write of many chunks (a build, or a large
  sync) goes in one load job from this machine's disk (the `hydrate` tool's
  upload path), which embeds them across the platform's hosts at once; a
  write of fewer than `CX_LOAD_JOB_MIN_CHUNKS` (700) is appended, which
  answers at once. A sync deletes the changed files' rows first. A load may
  cut a long chunk into passages; `search` returns one hit per chunk.
- **Embeddings:** computed on the platform, with its own model, so the
  compute-heavy stage never runs on your laptop; `--embed-provider local`
  embeds on this machine and ships the vectors instead.
- **Freshness:** incremental. A per-file state map (size/mtime prefilter,
  then content hash) means a sync re-chunks and re-embeds only the files that
  changed, in both places; the server auto-syncs as queries arrive.

## Learn more

- [Code search for coding agents](concepts/code-search-for-coding-agents.md) - the crawl-vs-retrieve model and when an index saves tokens.
- [FAQ](faq.md), [Tradeoffs](tradeoffs.md) - the honest limits.
