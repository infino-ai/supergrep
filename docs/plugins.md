# Building on SuperGrep

Plugins run the same published server as everyone else and set it up with
environment variables, never with a fork. This page is the contract: the
settings a consumer may rely on, what each one does, and the tools each kind
of consumer is offered. It is versioned with the package. A release that
changes a setting's meaning or a consumer's tool list says so in its notes.

`test/consumers-code.test.ts` pins the tool lists below, for the settings each
row names. A change that adds a tool to one of those consumers changes that
test and this page in the same pull request.

## One corpus: the code index

A server reads the code index of one repository, chosen at startup: the
repository at `CX_ROOT`, or the current directory. With a platform database
(`--db`, or a stored login) the same index is kept there too, and `search`
reads that copy.

SuperGrep is code search only. The tables of an Infino account, and a local
Infino database, are served by the Infino MCP server: see
[Account data moved](#account-data-moved).

## Switches a consumer may set

| variable | default | what it does |
|---|---|---|
| `CX_API_TOOLS` | off | `1` offers `cite`, the platform's citation pass, as a tool, on a server with an account |
| `CX_MEMORY` | off | `1` recalls the database's memory beside the platform's searches |
| `CX_TABLE` | `chunks` | the name of the code index's table, here and on the platform. With a platform, a name the local index does not hold stops the server at startup |

The indexing and search settings in [the reference](reference.md#configuration)
(`CX_ROOT`, `CX_INDEX_DIR`, `CX_AUTO_INDEX`, `CX_AUTO_SYNC`, `CX_NO_EMBED` and
the rest) are part of the contract as well.

## The tools each consumer is offered

| consumer | settings | tools |
|---|---|---|
| code search, no account | none | `find`, `read`, `sql` |
| code search with an account | `--db` or a stored login | `find`, `read`, `search`, `sql` |
| the same, with the citation pass | `CX_API_TOOLS=1` | as above, and `cite` |

`find`, `search` and `sql` take the arguments they always took, less
`database` and `table`, which reached the account's data.

## Account data moved

The tools over an account's data and over a local Infino database are served
by the Infino MCP server,
[`@infino-ai/mcp-server`](https://www.npmjs.com/package/@infino-ai/mcp-server),
under `infino_`-prefixed names, and that is where they are maintained. They
were removed here. To have code search and account data in one client, run
the two servers side by side: `cx install` writes both entries when the
machine has an account, the second one named `<name>-data` and serving the
same database with the same key. By hand, the second server's entry, for a
database of an account, is:

```json
"infino": { "command": "npx", "args": ["-y", "@infino-ai/mcp-server"],
  "env": { "INFINO_MCP_URI": "https://<host>/<database>", "INFINO_API_KEY": "<your key>" } }
```

### Migration: the removed settings

A server started with a removed setting never starts as a code-search server
over something else. A setting that chose what the server served stops it at
startup, with a message naming the setting and its replacement, and a
non-zero exit. A setting that only added to the same code index is said in
one line on stderr and the server starts.

| here | in the Infino MCP server |
|---|---|
| `CX_TABLE` | `INFINO_MCP_URI=https://<host>/<database>` with `INFINO_API_KEY`, and `INFINO_MCP_TABLE=<table>` |
| `CX_LOCAL_DB` | `INFINO_MCP_URI=<folder>`, and `INFINO_MCP_TABLE=<table>` for the table a call reads by default |
| `CX_ACCOUNT_DATA` | `INFINO_MCP_SCOPE` (`account`, `database` or `table`) |
| `CX_READ_ONLY` | `INFINO_MCP_READ_ONLY=1` |
| `CX_WEB_FETCH` | `INFINO_MCP_WEB_FETCH=1` |
| `CX_CARD_TIER` | removed, with no replacement |
| `CX_PLAYBOOK` | removed, with no replacement |
| `CX_STARTUP_CACHE_SECS` | removed, with no replacement |

| started with | the server |
|---|---|
| `CX_TABLE` naming a table the code index does not hold, with a platform | stops |
| `CX_LOCAL_DB` | stops |
| `CX_ACCOUNT_DATA`, whatever its value | stops |
| `CX_PLAYBOOK`, or `cx mcp --playbook` | stops |
| `CX_READ_ONLY`, or `cx mcp --read-only` | says so and starts: no tool here writes |
| `CX_WEB_FETCH` | says so and starts, without `web_fetch` |
| `CX_CARD_TIER` | says so and starts: the `sql` text folds in the enriched card, or the lean one where the table has no enriched card |
| `CX_STARTUP_CACHE_SECS` | says so and starts: the code table's card is read at each start |

`CX_TABLE` is removed only where it names a table that is not the code index:
it still names the code index's own table. Memory did not move: `CX_MEMORY`,
the recall it turns on beside a search, and the memory hook `cx install`
writes beside a platform entry work as they did.

### Migration: the removed tools

Client allowlists and prompts that name these tools stop matching: the names
gain `infino_`, and the server's name is the Infino MCP server's entry.

| here | in the Infino MCP server |
|---|---|
| `tables` | `infino_list_databases`, `infino_list_tables` and `infino_describe_table` |
| `describe_columns` | `infino_describe_columns` |
| `join_keys` | `infino_join_keys` |
| `hydrate` | `infino_hydrate` (from a bucket or a prefix of the database's storage) |
| `hydrate_status` | `infino_hydrate_status` |
| `hydrate_cancel` | `infino_hydrate_cancel` |
| `table_card` | `infino_table_card` (with `INFINO_MCP_API_TOOLS=1`) |
| `validate` | `infino_validate` (with `INFINO_MCP_API_TOOLS=1`) |
| `page` | `infino_page` |
| `web_fetch` | `infino_web_fetch` (with `INFINO_MCP_WEB_FETCH=1`) |
| `database` | the `database` argument of `infino_find`, `infino_hybrid_search` and `infino_sql` |

`database` is the argument of `find`, `search` and `sql` that reached another
database of the account; `table` went with it. `CX_API_TOOLS=1` now adds
`cite` alone, so `sql` keeps the code table's card in its text and the
verdict on its rows under it. A `sql` statement runs over the code index, and
no longer joins it with other tables of its database through a join gate or
describes them in its text.

## What a plugin keeps to itself

A plugin adds its own code on top only where it differs from these settings:
its own memory, its own recall, its own way of starting the server. The
[Hermes plugin](../hermes_supergrep/) is one: it starts the server per
repository and indexes each one, and nothing about that is a server setting.
