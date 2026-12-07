#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// SuperGrep, package/CLI/MCP server code-context / cx - retrieval for AI
// coding agents: find, sql and read over a local code index, and search over
// the same index's platform copy.
//
// Configuration is command-line flags. The platform knobs are flags on the two
// commands that write or serve the platform table (`index`, `mcp`); they are
// resolved once, here, into the settings every layer reads (config.ts). The
// API key is the one value that is never a flag - argv is visible to every
// process on the machine - so it comes from a file (--api-key-file) or the
// INFINO_API_KEY environment variable.

import { resolve } from "node:path";
import { Command, Option } from "commander";
import { indexCmd, type IndexCmdOptions } from "./commands/index-cmd.js";
import { EXIT_INDEX_BUSY, IndexBusyError } from "./core/index-lock.js";
import { installCmd, type InstallCmdOptions } from "./commands/install-cmd.js";
import { PLAYBOOK_ENV } from "./core/playbook.js";
import { HOOK_MEMORY, HOOK_MEMORY_SEND, hookCmd, type HookCmdOptions } from "./commands/hook-cmd.js";
import { loginCmd, type LoginCmdOptions } from "./commands/login-cmd.js";
import { findCmd, searchCmd, sqlCmd, statusCmd, usageCmd } from "./commands/query-cmds.js";
import { savingsCmd } from "./commands/savings-cmd.js";
import { chunkCmd } from "./commands/chunk-cmd.js";
import {
  DEFAULT_SEARCH_K,
  DEFAULT_FIND_LIMIT,
  MAX_FIND_LIMIT,
  API_KEY_ENV,
  DEFAULT_DB_TIMEOUT_MS,
  DEFAULT_DB_COLD_START_SECS,
  DEFAULT_CAPS,
  configureHosted,
  hostedSettingsFromFlags,
  resolveRoot,
  type HostedFlags,
} from "./core/config.js";
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PATH } from "./mcp/http.js";

/** The flags that name the platform database and tune the client, on the
 * commands that write the platform table (`index`) or serve it (`mcp`): where
 * the database is, how to authenticate, who fills the table's vectors, and the
 * two request budgets. */
function hostedOptions(command: Command): Command {
  return command
    .option("--db <url>", "platform database that also holds this repository's index, https://host/<database> (plain http only for localhost)")
    .option("--api-key-file <path>", `file holding the API key for --db (default: the ${API_KEY_ENV} environment variable)`)
    .option(
      "--embed-provider <platform|local>",
      "who fills the platform table's vectors: platform (default; its own model, server-side) or local (this machine's model, vectors shipped)",
    )
    .option("--db-timeout-ms <n>", `per-request timeout for --db (default ${DEFAULT_DB_TIMEOUT_MS})`)
    .option("--cold-start-secs <n>", `how long to wait out a cold database or a starting embedder (default ${DEFAULT_DB_COLD_START_SECS})`);
}

/** Resolve and install the platform settings from a command's parsed flags.
 * `root` is the repository the command runs for: without `--db`, the stored
 * account serves that repository's own database, once the person at this
 * machine has agreed to uploads (`cx login`) - the shape the Claude Code
 * plugin runs in, one entry for every project. */
function applyHosted(flags: HostedFlags, root: string): void {
  configureHosted(hostedSettingsFromFlags(flags, process.env, undefined, { accountRoot: root }));
}

/** Published version of this package. `cx install` pins it into the `npx`
 * entry it writes, so a client resolves the same build on every start. */
const CLI_VERSION = "0.6.0";

const program = new Command();

program
  .name("cx")
  .description(
    "Local code search for AI coding agents - an index in plain files under .infino/.\n" +
      "Keyword search seconds after `cx index`; semantic and hybrid search when vectors\n" +
      "finish backfilling; SQL with relevance-ranked aggregation over the whole repo.\n" +
      "With --db the same index is also kept on an Infino database in the cloud, where\n" +
      "search runs.",
  )
  .version(CLI_VERSION)
  .addHelpText(
    "after",
    `
Examples:
  cx index                            index the current repo (keyword search is live in seconds)
  cx find "parse_config"              every line containing it, path:line - like grep -n
  cx search "parse_config"            exact terms and meaning, one ranked pass
  cx search "where is auth handled"   works when you don't know the words
  cx sql "SELECT path, SUM(end_line - start_line + 1) AS lines \\
          FROM bm25_search('chunks','content','vector index', 300) \\
          GROUP BY path ORDER BY lines DESC LIMIT 10"
  cx mcp                              serve the MCP tools over stdio (find and plain sql locally; search and ranked sql on the platform)
  cx login --db https://host < key    store this machine's account once (key at mode 600)
  cx install                          write the MCP entry into .mcp.json - with an account stored,
                                      this also registers the repo's database and enables search,
                                      with no flags and no key in the config
  cx install --db https://host/<database> --api-key-file ~/.infino/key
                                      the same, naming the database and key explicitly instead
  cx index --db https://host/<database> --api-key-file ~/.infino/key
                                      index the repo locally AND load it into the platform database
  cx mcp --db https://host/<database> --api-key-file ~/.infino/key
                                      serve find/sql over the local index, plus search over the
                                      platform copy; every sync updates both`,
  );

program
  .command("find")
  .description("every line containing an exact string, like grep -n: complete and unranked")
  .argument("<text>", "the exact text to find, as it appears in the code")
  .option("-i, --ignore-case", "match regardless of letter case")
  .option("-c, --count", "print matching lines per file instead of the lines, like grep -c")
  .option("--defines", "only lines inside a definition of the text - where it is declared, not every use")
  .option("--under <prefix>", "only matches under this repo-relative path prefix; the total and per-file counts then describe that subtree")
  .option("--limit <n>", `maximum matching lines to print (default ${DEFAULT_FIND_LIMIT}, max ${MAX_FIND_LIMIT})`)
  .option("--json", "machine-readable output")
  .option("-C, --path <dir>", "repo root (default: current directory)")
  .action(findCmd);

hostedOptions(
  program
    .command("index")
    .description("bring the index up to date (incremental; full build on first run); with --db, the platform table too")
    .argument("[path]", "repo root to index")
    .option("--full", "force a full rebuild instead of an incremental sync")
    .option("-w, --watch", "keep watching the tree and sync on changes")
    .option("--no-embed", "load the platform table without vectors (the local index is keyword-only either way)")
    .option("--max-files <n>", `cap on files indexed - a tree over it indexes partially and says so (default ${DEFAULT_CAPS.maxFiles})`)
    .option("--no-ignore", "index gitignored files and directories too (or CX_NO_IGNORE=1, which cx mcp also honours)")
    .option(
      "--include <glob>",
      "re-admit one gitignored path instead of all of them; repeatable (or CX_INCLUDE as a comma-separated list). A .cxignore file excludes from search without touching git, and needs no flag",
      (v: string, acc: string[]) => [...acc, v],
      [] as string[],
    )
    .option("--json", "machine-readable stats"),
)
  .option(
    "--analyzer <ascii_lower|standard>",
    "FTS analyzer the platform table is created with (default ascii_lower: splits code identifiers on . _ and ::)",
  )
  .action(async (path: string | undefined, opts: IndexCmdOptions & HostedFlags) => {
    applyHosted(opts, resolveRoot(path));
    await indexCmd(path, opts);
  });

program
  .command("search")
  .description("find code: exact terms and meaning in one ranked pass")
  .argument("<query>", "what you're looking for")
  .option("-k <n>", "maximum hits", String(DEFAULT_SEARCH_K))
  .option("--lines", "each hit as only the lines carrying the query's words, with two lines of context, instead of the whole chunk")
  .option("--json", "machine-readable output")
  .option("-C, --path <dir>", "repo root (default: current directory)")
  .action(searchCmd);

program
  .command("sql")
  .description("read-only SQL over the index, including ranked search table functions")
  .argument("<statement>", "a single SELECT/WITH statement")
  .option(
    "--embed <name=text...>",
    "embed text for a {{name}} vector placeholder (repeatable)",
    (v: string, acc: string[]) => [...acc, v],
    [] as string[],
  )
  .option("--json", "machine-readable output")
  .option("-C, --path <dir>", "repo root (default: current directory)")
  .action(sqlCmd);

program
  .command("status")
  .description("show what the index holds and how fresh it is (and the platform table, when one was loaded)")
  .option("--json", "machine-readable output")
  .option("--hook", "one-line output for a SessionStart hook (silent when unindexed)")
  .option("-C, --path <dir>", "repo root (default: current directory)")
  .action(statusCmd);

program
  .command("chunk")
  .description(
    "cut text into the chunks an index of it would hold: JSON lines {id, path, text} on stdin, " +
      "one JSON line per chunk {id, chunk, start_line, end_line, content, symbol?, kind?, scope?} on stdout; path picks how it is cut",
  )
  .action(() => chunkCmd());

program
  .command("usage")
  .description("show the local ledger of queries run and what each returned (from .infino/usage.jsonl)")
  .option("-n <count>", "how many recent queries to list", "20")
  .option("--all", "list every recorded query, not just the most recent")
  .option("--clear", "delete the usage log")
  .option("--hook", "internal: consume a Claude Code hook event on stdin and update the prompt/invocation counters")
  .option("--json", "machine-readable output")
  .option("-C, --path <dir>", "repo root (default: current directory)")
  .action(usageCmd);

program
  .command("savings")
  .description("what the index served, and what reading those files whole would have cost instead")
  .option("--rate <dollars-per-million>", "price the tokens at your model's rate (no money is shown without it)")
  .option("--json", "machine-readable output")
  .option("-C, --path <dir>", "repo root (default: current directory)")
  .action(savingsCmd);

program
  .command("login")
  .description("sign this machine in to Infino once - get a free account, or store a key you have - so every directory after that needs no flag")
  .option("--platform [url]", "get a free account on this platform, https://host (or CX_PLATFORM_URL); asks you first, then stores the key")
  .option("--db <url>", "the platform a key you already have belongs to, https://host")
  .option("--api-key-file <path>", "file holding that key (default: read it from standard input)")
  .option("--yes", "agree to uploading the contents of the directories you use search in, without being asked (a piped key has no terminal to ask on)")
  .option("--console-url <url>", "where a human manages billing on this platform, shown when the account runs out of credit")
  .option("--show", "report the stored account and change nothing")
  .option("--logout", "forget the stored key (the platform URL is kept: it is not a secret)")
  .addHelpText(
    "after",
    `
No account yet - one command, asked before anything is created or sent:

  cx login --platform https://host

A key you already have is never an argument - argv is readable by every
process on this machine - so it comes from a file or from standard input:

  cx login --db https://host --yes < keyfile
  pbpaste | cx login --db https://host --yes
  cx login --db https://host --api-key-file ~/Downloads/key.txt

Either way the key is stored at mode 600 and used from then on: with the
Claude Code plugin, every directory you open has all four tools, and \`cx
install\` in a repository writes an entry for other clients. No config file
ever names a key.`,
  )
  .action(async (opts: LoginCmdOptions) => {
    await loginCmd(opts);
  });

hostedOptions(
  program
    .command("install")
    .description("write this server's MCP entry into a client config (default: .mcp.json in the repo root)")
    .option("--config <path>", "client config to write instead of <root>/.mcp.json (any file with an mcpServers object)")
    .option("--name <name>", "name of the server entry (default code-context)")
    .option("--local", "force an entry that runs this build, when the default would write npx")
    .option("--npx", "force an npx entry pinned to this version, when the default would run this build")
    .option("--local-only", "write a local-tools-only entry even when this machine has an account")
    .option("--yes", "agree to uploading this repository's contents without being asked (for scripts with no terminal)")
    .option("--platform <url>", "platform to ask for a free account on a first install, https://host (or CX_PLATFORM_URL)")
    .option("--uninstall", "remove the server entry instead of writing it")
    .option("--dry-run", "print the entry that would be written and change nothing")
    .option("-C, --path <dir>", "repo root (default: current directory)"),
).action(async (opts: InstallCmdOptions) => {
  await installCmd(opts, CLI_VERSION);
});

hostedOptions(
  program
    .command("mcp")
    .description("serve the MCP tools (find / sql / read) over stdio; with --db, also search over the platform table")
    .option("-C, --path <dir>", "repo root (default: current directory)"),
)
  .option("--http <port>", "serve over Streamable HTTP on this port instead of stdio - one URL any MCP client adds as a remote connector - behind a TLS proxy")
  .option("--http-host <host>", `the address --http binds (default ${DEFAULT_HTTP_HOST}, loopback)`)
  .option("--http-path <path>", `the URL path --http serves MCP at (default ${DEFAULT_HTTP_PATH})`)
  .option("--read-only", "offer no tool that writes - no hydrate, no hydrate_cancel (or CX_READ_ONLY=1): for a URL shared with no sign-in")
  .option("--sign-in <url>", "with --http: every call carries an Infino account's key, and a call with none is told to sign in at <url>, the OAuth resource metadata; --db then names the platform alone")
  .option("--playbook <file>", "a playbook of learned bullets (core/playbook.ts): its outer bullets join the instructions (or CX_PLAYBOOK)")
  .action(async (opts: { path?: string; http?: string; httpHost?: string; httpPath?: string; readOnly?: boolean; playbook?: string } & HostedFlags) => {
    // On stderr, which a stdio client logs and never reads as protocol.
    console.error(
      "SuperGrep is deprecated: code search now lives in the Infino MCP server (@infino-ai/mcp-server). " +
        "See https://github.com/infino-ai/supergrep#readme for how to move.",
    );
    applyHosted(opts, resolveRoot(opts.path));
    // The flag is the env var, so one reading (`configuredPlaybook`) serves
    // the server however it was started.
    if (opts.playbook) process.env[PLAYBOOK_ENV] = resolve(opts.playbook);
    const readOnly = opts.readOnly ? { readOnly: true } : {};
    if (opts.http !== undefined) {
      const port = Number(opts.http);
      if (!Number.isInteger(port) || port < 0) throw new Error(`--http takes a port number, got "${opts.http}"`);
      const { serveHttp } = await import("./mcp/http.js");
      await serveHttp(opts.path, {
        port,
        ...(opts.httpHost !== undefined ? { host: opts.httpHost } : {}),
        ...(opts.httpPath !== undefined ? { path: opts.httpPath } : {}),
        ...readOnly,
        ...(opts.signIn !== undefined ? { signIn: opts.signIn } : {}),
      });
      return;
    }
    if (opts.signIn !== undefined) throw new Error("--sign-in is for the server over HTTP: it needs --http <port>");
    const { serveMcp } = await import("./mcp/server.js");
    await serveMcp(opts.path, readOnly);
  });

hostedOptions(
  program
    .command("hook")
    .description(
      "(run by Claude Code) a hook `cx install` wrote: " +
        "`hook answer-figures` sends the model back once to compute with sql any figure of its final answer that no tool result holds; " +
        "`hook memory` writes the turn's question, final answer and the files the model wrote to the --db database's memory",
    )
    .argument("<event>", "which hook: answer-figures | memory")
    // Accepted and ignored: a hook entry an earlier install wrote may still
    // pass them, and the event it names now exits quietly (hookCmd).
    .addOption(new Option("--chunk <i>").hideHelp())
    .addOption(new Option("--chunks <n>").hideHelp())
    .option("--server <name>", "answer-figures, memory: the server this install's Stop entry belongs to")
    .option("--rows-file <path>", "(internal) memory-send: the rows the memory hook left to send"),
).action(async (event: string, opts: HookCmdOptions & HostedFlags) => {
  // Only memory talks to the platform; the other hooks read the transcript
  // alone and must not fail on a flag they have no use for. A platform it
  // cannot name (no key, say) costs the turn its memory, never the stop.
  if (event === HOOK_MEMORY || event === HOOK_MEMORY_SEND) {
    try {
      applyHosted(opts, resolveRoot());
    } catch (err) {
      console.error(`code-context: memory not written: ${(err as Error).message}`);
      return;
    }
  }
  await hookCmd(event, opts);
});

program.parseAsync().catch((err: Error) => {
  console.error(`error: ${err.message}`);
  process.exit(err instanceof IndexBusyError ? EXIT_INDEX_BUSY : 1);
});
