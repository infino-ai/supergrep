// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// `cx install` edits a file the user owns - their other MCP servers, their
// unrelated keys - and the entry it writes is what a client runs on every
// start. So the guards here are about not damaging that file (other servers
// survive, an unparseable config is refused rather than overwritten, a
// symlink stays a symlink) and about the one value that must never land in
// it: the API key travels as a path, never as a key.
//
// Every test here points CX_ACCOUNT_DIR at an empty temp directory, so no test
// can see the account of whoever is running the suite. Without that, `cx
// install` with no flags would pick up a real key and try to register a
// database on a real platform - the suite would pass or fail depending on
// whose laptop it ran on, and it would make network calls nobody asked for.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstallError, answerHookMatcher, answerHooks, dataServerEntry, installCmd, platformArgs, serverEntry } from "../src/commands/install-cmd.js";

const VERSION = "9.9.9";

let root: string;
let accountDir: string;
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const configIn = (dir: string) => join(dir, ".mcp.json");

/** Give the run a stored account: a key at 0600 and the platform beside it.
 * `consented` is what `cx login` plus one interactive `cx install` leaves
 * behind; without it the upload gate refuses, which is its own set of tests
 * below rather than a precondition of the entry-writing ones. */
const signIn = (baseUrl: string, consented = true) => {
  mkdirSync(accountDir, { recursive: true });
  writeFileSync(join(accountDir, "key"), "inf_deadbeef_secret\n", { mode: 0o600 });
  writeFileSync(
    join(accountDir, "account.json"),
    JSON.stringify({
      baseUrl,
      storedAt: "2026-09-08T00:00:00.000Z",
      ...(consented ? { uploadConsentAt: "2026-09-08T00:00:00.000Z" } : {}),
    }),
  );
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cx-install-"));
  accountDir = mkdtempSync(join(tmpdir(), "cx-account-"));
  process.env.CX_ACCOUNT_DIR = accountDir;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.CX_ACCOUNT_DIR;
  vi.restoreAllMocks();
});

describe("cx install: writing the entry", () => {
  it("creates .mcp.json with an entry that starts the server", async () => {
    await installCmd({ path: root }, VERSION);
    const entry = read(configIn(root)).mcpServers["code-context"];
    // The command depends on where this CLI runs from, and the suite runs
    // from the checkout, so the shape asserted here is the source-build one.
    // `serverEntry` owns which shape is chosen and is tested for both.
    expect(entry.command).toBe(process.execPath);
    expect(entry.args[0]).toMatch(/cli\.js$/);
    expect(entry.args[1]).toBe("mcp");
    expect(entry.alwaysLoad).toBe(true);
  });

  it("writes the pinned npx entry when asked for one", async () => {
    await installCmd({ path: root, npx: true }, VERSION);
    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.command).toBe("npx");
    expect(entry.args).toEqual(["-y", `@infino-ai/code-context@${VERSION}`, "mcp"]);
    expect(entry.alwaysLoad).toBe(true);
  });

  it("is idempotent - a second run leaves the same entry", async () => {
    await installCmd({ path: root }, VERSION);
    const first = readFileSync(configIn(root), "utf8");
    await installCmd({ path: root }, VERSION);
    expect(readFileSync(configIn(root), "utf8")).toBe(first);
  });

  it("replaces our entry without touching other servers or unrelated keys", async () => {
    writeFileSync(
      configIn(root),
      JSON.stringify({
        $schema: "https://example.invalid/schema.json",
        mcpServers: {
          "code-context": { command: "stale", args: ["old"] },
          other: { command: "keep-me", args: ["untouched"] },
        },
      }),
    );
    await installCmd({ path: root }, VERSION);
    const cfg = read(configIn(root));
    expect(cfg.$schema).toBe("https://example.invalid/schema.json");
    expect(cfg.mcpServers.other).toEqual({ command: "keep-me", args: ["untouched"] });
    expect(cfg.mcpServers["code-context"].command).not.toBe("stale");
  });

  it("writes into an existing config that has no mcpServers block", async () => {
    writeFileSync(configIn(root), JSON.stringify({ somethingElse: 1 }));
    await installCmd({ path: root }, VERSION);
    const cfg = read(configIn(root));
    expect(cfg.somethingElse).toBe(1);
    expect(cfg.mcpServers["code-context"]).toBeDefined();
  });

  it("honours --name, leaving the default entry alone", async () => {
    await installCmd({ path: root }, VERSION);
    await installCmd({ path: root, name: "supergrep" }, VERSION);
    const servers = read(configIn(root)).mcpServers;
    expect(Object.keys(servers).sort()).toEqual(["code-context", "supergrep"]);
  });

  it("--config targets another file and leaves .mcp.json absent", async () => {
    const other = join(root, "nested", "cursor.json");
    await installCmd({ path: root, config: other }, VERSION);
    expect(read(other).mcpServers["code-context"]).toBeDefined();
    expect(existsSync(configIn(root))).toBe(false);
  });

  it("defaults to running this build, because these tests run from a source tree", () => {
    // The default is decided by where the CLI is running from, not by a flag:
    // the test suite runs from the checkout, so the entry must name this
    // build. Writing an npx entry here would pin a version that is not on the
    // registry until release, and the client could not start it.
    const entry = serverEntry({}, VERSION);
    expect(entry.command).toBe(process.execPath);
    // This build's own cli.js, not one under the repository being installed
    // into: a checkout is built once and installed into many repos, so a path
    // relative to the target names a file that is not there.
    expect(entry.args[0]).toMatch(/cli\.js$/);
    expect(entry.args[0]).not.toContain(root);
    expect(entry.args[1]).toBe("mcp");
  });

  it("--local and --npx force either shape", () => {
    expect(serverEntry({ local: true }, VERSION).command).toBe(process.execPath);
    const pinned = serverEntry({ npx: true }, VERSION);
    expect(pinned.command).toBe("npx");
    expect(pinned.args).toEqual(["-y", `@infino-ai/code-context@${VERSION}`, "mcp"]);
    // --npx wins when both are passed, so the forced published entry is never
    // silently downgraded to a local path.
    expect(serverEntry({ local: true, npx: true }, VERSION).command).toBe("npx");
  });

  it("--dry-run writes nothing", async () => {
    await installCmd({ path: root, dryRun: true }, VERSION);
    expect(existsSync(configIn(root))).toBe(false);
  });
});

describe("cx install: platform flags", () => {
  it("passes the platform flags through in the CLI's own order", () => {
    const args = platformArgs({
      db: "https://host/db",
      apiKeyFile: "/abs/key",
      embedProvider: "local",
      dbTimeoutMs: "5000",
      coldStartSecs: "90",
    });
    expect(args).toEqual([
      "--db",
      "https://host/db",
      "--api-key-file",
      "/abs/key",
      "--embed-provider",
      "local",
      "--db-timeout-ms",
      "5000",
      "--cold-start-secs",
      "90",
    ]);
  });

  it("omits every flag that was not given", () => {
    expect(platformArgs({})).toEqual([]);
  });

  it("refuses a relative --api-key-file, which the client would resolve elsewhere", () => {
    expect(() => platformArgs({ apiKeyFile: "key.txt" })).toThrow(InstallError);
    expect(() => platformArgs({ apiKeyFile: "./key.txt" })).toThrow(/absolute path/);
  });
});

describe("cx install: the key never reaches the file", () => {
  it("refuses a key handed over as a value instead of a path", async () => {
    const looksLikeAKey = "sk-" + "a".repeat(40);
    await expect(installCmd({ path: root, apiKeyFile: looksLikeAKey }, VERSION)).rejects.toThrow(InstallError);
    expect(existsSync(configIn(root))).toBe(false);
  });

  it("does not put the refused key in the error message", async () => {
    const looksLikeAKey = "sk-" + "b".repeat(40);
    try {
      await installCmd({ path: root, apiKeyFile: looksLikeAKey }, VERSION);
      throw new Error("expected a refusal");
    } catch (err) {
      expect((err as Error).message).not.toContain(looksLikeAKey);
    }
  });

  it("writes the path, so the config carries no secret", async () => {
    await installCmd({ path: root, db: "https://host/db", apiKeyFile: "/home/me/.infino/key" }, VERSION);
    const text = readFileSync(configIn(root), "utf8");
    expect(text).toContain("/home/me/.infino/key");
    expect(text).toContain("--api-key-file");
  });
});

describe("cx install: refusing what it cannot understand", () => {
  it("refuses a config that is not valid JSON rather than overwriting it", async () => {
    const path = configIn(root);
    writeFileSync(path, "{ not json, // comments\n");
    await expect(installCmd({ path: root }, VERSION)).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(path, "utf8")).toBe("{ not json, // comments\n");
  });

  it("refuses a config whose top level is not an object", async () => {
    writeFileSync(configIn(root), JSON.stringify(["an", "array"]));
    await expect(installCmd({ path: root }, VERSION)).rejects.toThrow(/not a JSON object/);
  });

  it("refuses an mcpServers block that is not an object", async () => {
    writeFileSync(configIn(root), JSON.stringify({ mcpServers: [] }));
    await expect(installCmd({ path: root }, VERSION)).rejects.toThrow(/not an object of servers/);
  });

  it("treats an empty file as no config at all", async () => {
    writeFileSync(configIn(root), "   \n");
    await installCmd({ path: root }, VERSION);
    expect(read(configIn(root)).mcpServers["code-context"]).toBeDefined();
  });
});

describe("cx install: not damaging the user's file", () => {
  it("writes through a symlink, leaving it a symlink", async () => {
    const real = join(root, "real.json");
    const link = join(root, "link.json");
    writeFileSync(real, JSON.stringify({ mcpServers: { other: { command: "keep" } } }));
    symlinkSync(real, link);
    await installCmd({ path: root, config: link }, VERSION);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(read(real).mcpServers["code-context"]).toBeDefined();
    expect(read(real).mcpServers.other).toEqual({ command: "keep" });
  });

  it("leaves no temp file behind", async () => {
    await installCmd({ path: root }, VERSION);
    const strays = readFileSync(configIn(root), "utf8");
    expect(strays).toBeTruthy();
    expect(existsSync(`${configIn(root)}.${process.pid}.cx-tmp`)).toBe(false);
  });
});

describe("cx install --uninstall", () => {
  it("removes our entry and keeps the others", async () => {
    writeFileSync(
      configIn(root),
      JSON.stringify({ mcpServers: { "code-context": { command: "npx" }, other: { command: "keep" } } }),
    );
    await installCmd({ path: root, uninstall: true }, VERSION);
    const servers = read(configIn(root)).mcpServers;
    expect(servers["code-context"]).toBeUndefined();
    expect(servers.other).toEqual({ command: "keep" });
  });

  it("is a no-op when there is nothing of ours to remove", async () => {
    writeFileSync(configIn(root), JSON.stringify({ mcpServers: { other: { command: "keep" } } }));
    const before = readFileSync(configIn(root), "utf8");
    await installCmd({ path: root, uninstall: true }, VERSION);
    expect(readFileSync(configIn(root), "utf8")).toBe(before);
  });

  it("removes only the named entry", async () => {
    await installCmd({ path: root }, VERSION);
    await installCmd({ path: root, name: "supergrep" }, VERSION);
    await installCmd({ path: root, name: "supergrep", uninstall: true }, VERSION);
    const servers = read(configIn(root)).mcpServers;
    expect(servers["code-context"]).toBeDefined();
    expect(servers.supergrep).toBeUndefined();
  });
});

describe("cx install: no flags, with an account stored", () => {
  /** A platform that answers `POST /v1/databases`, recording what it was asked. */
  const platform = (status: number, body = "{}") => {
    const calls: Array<{ url: string; method: string; auth: string | undefined; body: string | undefined }> = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers as HeadersInit);
      calls.push({
        url: String(url),
        method: init?.method ?? "GET",
        auth: headers.get("authorization") ?? undefined,
        body: init?.body === undefined ? undefined : String(init.body),
      });
      return new Response(body, { status });
    }) as unknown as typeof fetch;
    return { impl, calls };
  };

  it("registers the repository's own database and writes only --db", async () => {
    signIn("https://platform.example");
    const { impl, calls } = platform(201);
    await installCmd({ path: root }, VERSION, { fetch: impl });

    // The database is the repo's directory name, and it was created for us.
    const database = root.split("/").pop()!.replace(/[^A-Za-z0-9_-]/g, "-");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://platform.example/v1/databases");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toBe(JSON.stringify({ name: database }));
    expect(calls[0].auth).toBe("Bearer inf_deadbeef_secret");

    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.args).toContain("--db");
    expect(entry.args[entry.args.indexOf("--db") + 1]).toBe(`https://platform.example/${database}`);
    // The whole point: no key, and no path to one, in a file that gets
    // committed. The server resolves the key from the stored account itself.
    expect(entry.args).not.toContain("--api-key-file");
    expect(JSON.stringify(entry)).not.toContain("inf_deadbeef");
  });

  it("writes the entry without hooks, and says why, for a name Claude Code would rewrite", async () => {
    // Without --db, whether hooks are written is known only once the
    // platform half has resolved - here it registered the database - so the
    // install goes ahead and leaves the hooks out rather than refusing.
    signIn("https://platform.example");
    const { impl } = platform(201);
    const notes: string[] = [];
    vi.mocked(console.log).mockImplementation((line?: unknown) => {
      notes.push(String(line));
    });
    await installCmd({ path: root, name: "my.server" }, VERSION, { fetch: impl });
    expect(read(configIn(root)).mcpServers["my.server"].args).toContain("--db");
    expect(existsSync(join(root, ".claude", "settings.json"))).toBe(false);
    expect(notes.some((n) => n.includes("No hooks written"))).toBe(true);
  });

  it("refuses when --platform names a different host than the stored account", async () => {
    // The bug this pins: --platform was read only on the no-account path, so
    // with an account stored it was silently dropped and the repository was
    // registered on the STORED host. Passing a staging URL on a machine signed
    // in to prod looked like it worked and pointed somewhere else entirely.
    signIn("https://platform.example");
    const { impl, calls } = platform(201);
    await installCmd({ path: root, platform: "https://staging.example" }, VERSION, { fetch: impl });

    // Nothing was registered anywhere, and no platform entry was written.
    expect(calls).toHaveLength(0);
    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.args).not.toContain("--db");
  });

  it("accepts --platform naming the host already signed in to, trailing slash and all", async () => {
    signIn("https://platform.example");
    const { impl, calls } = platform(201);
    await installCmd({ path: root, platform: "https://platform.example/" }, VERSION, { fetch: impl });

    // Same host, so it is not a contradiction: the ordinary path runs.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://platform.example/v1/databases");
    expect(read(configIn(root)).mcpServers["code-context"].args).toContain("--db");
  });

  it("treats a database that already exists as success, not an error", async () => {
    signIn("https://platform.example");
    const { impl } = platform(409, JSON.stringify({ message: "database already exists" }));
    await installCmd({ path: root }, VERSION, { fetch: impl });
    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.args).toContain("--db");
  });

  it("falls back to local tools when the account cannot pay, rather than writing an entry that always fails", async () => {
    signIn("https://platform.example");
    const { impl } = platform(402, JSON.stringify({ message: "onboarding required" }));
    await installCmd({ path: root }, VERSION, { fetch: impl });
    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.args).not.toContain("--db");
  });

  it("still writes the platform entry when the call merely failed", async () => {
    signIn("https://platform.example");
    // A 503 is transient: the database may well be registrable a minute later,
    // and the first `cx index` retries. Refusing the entry would be worse.
    const { impl } = platform(503, JSON.stringify({ message: "starting" }));
    await installCmd({ path: root }, VERSION, { fetch: impl });
    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.args).toContain("--db");
  });

  it("writes a local-only entry and makes no call when nothing is signed in", async () => {
    const { impl, calls } = platform(201);
    await installCmd({ path: root }, VERSION, { fetch: impl });
    expect(calls).toHaveLength(0);
    expect(read(configIn(root)).mcpServers["code-context"].args).not.toContain("--db");
  });

  it("--local-only ignores the stored account and contacts nothing", async () => {
    signIn("https://platform.example");
    const { impl, calls } = platform(201);
    await installCmd({ path: root, localOnly: true }, VERSION, { fetch: impl });
    expect(calls).toHaveLength(0);
    expect(read(configIn(root)).mcpServers["code-context"].args).not.toContain("--db");
  });

  it("an explicit --db wins over the stored account and registers nothing", async () => {
    signIn("https://platform.example");
    const { impl, calls } = platform(201);
    await installCmd({ path: root, db: "https://other.example/mine" }, VERSION, { fetch: impl });
    expect(calls).toHaveLength(0);
    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.args[entry.args.indexOf("--db") + 1]).toBe("https://other.example/mine");
  });

  it("--dry-run with an account writes nothing and registers nothing", async () => {
    signIn("https://platform.example");
    const { impl, calls } = platform(201);
    await installCmd({ path: root, dryRun: true }, VERSION, { fetch: impl });
    expect(calls).toHaveLength(0);
    expect(existsSync(configIn(root))).toBe(false);
  });
});

describe("cx install: nothing is uploaded without consent", () => {
  const platform = () => {
    const calls: string[] = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      return new Response("{}", { status: 201 });
    }) as unknown as typeof fetch;
    return { impl, calls };
  };
  const dbOf = (dir: string) => {
    const args: string[] = read(configIn(dir)).mcpServers["code-context"].args;
    return args.includes("--db") ? args[args.indexOf("--db") + 1] : undefined;
  };

  it("registers nothing and enables nothing when the answer is no", async () => {
    signIn("https://platform.example", false);
    const { impl, calls } = platform();
    await installCmd({ path: root }, VERSION, {
      fetch: impl,
      consent: { interactive: true, ask: async () => "n" },
    });
    expect(calls).toEqual([]);
    expect(dbOf(root)).toBeUndefined();
  });

  it("registers the database once the answer is yes", async () => {
    signIn("https://platform.example", false);
    const { impl, calls } = platform();
    await installCmd({ path: root }, VERSION, {
      fetch: impl,
      consent: { interactive: true, ask: async () => "y", now: () => new Date("2026-09-08T12:00:00Z") },
    });
    expect(calls).toEqual(["POST https://platform.example/v1/databases"]);
    expect(dbOf(root)).toContain("https://platform.example/");
  });

  it("with no terminal, stays local and says how to proceed rather than uploading", async () => {
    signIn("https://platform.example", false);
    const { impl, calls } = platform();
    await installCmd({ path: root }, VERSION, { fetch: impl, consent: { interactive: false } });
    expect(calls).toEqual([]);
    expect(dbOf(root)).toBeUndefined();
  });

  it("--yes agrees without a terminal, and records it so nothing asks again", async () => {
    signIn("https://platform.example", false);
    const { impl, calls } = platform();
    await installCmd({ path: root, yes: true }, VERSION, { fetch: impl, consent: { interactive: false } });
    expect(calls).toEqual(["POST https://platform.example/v1/databases"]);
    expect(JSON.parse(readFileSync(join(accountDir, "account.json"), "utf8")).uploadConsentAt).toBeTruthy();
  });

  it("asks nothing when an explicit --db was given: naming a database is the decision", async () => {
    signIn("https://platform.example", false);
    let asked = false;
    await installCmd({ path: root, db: "https://other.example/mine" }, VERSION, {
      consent: {
        interactive: true,
        ask: async () => {
          asked = true;
          return "n";
        },
      },
    });
    expect(asked).toBe(false);
    expect(dbOf(root)).toBe("https://other.example/mine");
  });

  it("asks nothing on --dry-run, which uploads nothing by definition", async () => {
    signIn("https://platform.example", false);
    let asked = false;
    await installCmd({ path: root, dryRun: true }, VERSION, {
      consent: {
        interactive: true,
        ask: async () => {
          asked = true;
          return "y";
        },
      },
    });
    expect(asked).toBe(false);
    expect(existsSync(configIn(root))).toBe(false);
  });
});

describe("cx install: the first install on a machine with no account", () => {
  const PLATFORM = "https://platform.example";

  /** A platform whose /v1/trial answers `status` with `body`. */
  const trialPlatform = (status: number, body: unknown) => {
    const calls: Array<{ url: string; auth: string | null; body: string | undefined }> = [];
    const impl = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        auth: new Headers(init?.headers as HeadersInit).get("authorization"),
        body: init?.body === undefined ? undefined : String(init.body),
      });
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
    return { impl, calls };
  };

  const granted = (database: string) => ({
    api_key: "inf_trial_abcdefghijklmnop",
    database,
    credit_cents: 1000,
    console_url: "https://console.example",
  });

  const said = () => (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).join("\n");
  const dbOf = (dir: string) => {
    const args: string[] = read(configIn(dir)).mcpServers["code-context"].args;
    return args.includes("--db") ? args[args.indexOf("--db") + 1] : undefined;
  };
  const yes = { interactive: true, ask: async () => "y" };

  it("asks for an account, stores the key at 0600, and enables all five tools", async () => {
    const database = root.split("/").pop()!.replace(/[^A-Za-z0-9_-]/g, "-");
    const { impl, calls } = trialPlatform(200, granted(database));
    await installCmd({ path: root, platform: PLATFORM }, VERSION, { fetch: impl, consent: yes });

    // One unauthenticated call: it is asking for the credential it does not have.
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${PLATFORM}/v1/trial`);
    expect(calls[0].auth).toBeNull();
    expect(calls[0].body).toBe(JSON.stringify({ database }));

    expect(readFileSync(join(accountDir, "key"), "utf8").trim()).toBe("inf_trial_abcdefghijklmnop");
    expect(statSync(join(accountDir, "key")).mode & 0o777).toBe(0o600);
    const stored = JSON.parse(readFileSync(join(accountDir, "account.json"), "utf8"));
    expect(stored.baseUrl).toBe(PLATFORM);
    // Kept because the out-of-credit message needs somewhere to send people.
    expect(stored.consoleUrl).toBe("https://console.example");
    expect(stored.uploadConsentAt).toBeTruthy();

    expect(dbOf(root)).toBe(`${PLATFORM}/${database}`);
    // The key is in its own file, never in a config that gets committed.
    expect(JSON.stringify(read(configIn(root)))).not.toContain("inf_trial");
  });

  it("reports the credit as money, not as cents", async () => {
    const { impl } = trialPlatform(200, granted("repo"));
    await installCmd({ path: root, platform: PLATFORM }, VERSION, { fetch: impl, consent: yes });
    expect(said()).toContain("$10.00 of credit");
  });

  it("creates nothing when the answer is no", async () => {
    const { impl, calls } = trialPlatform(200, granted("repo"));
    await installCmd({ path: root, platform: PLATFORM }, VERSION, {
      fetch: impl,
      consent: { interactive: true, ask: async () => "n" },
    });
    expect(calls).toEqual([]);
    expect(existsSync(join(accountDir, "key"))).toBe(false);
    expect(dbOf(root)).toBeUndefined();
  });

  it("creates nothing when there is no terminal to ask", async () => {
    const { impl, calls } = trialPlatform(200, granted("repo"));
    await installCmd({ path: root, platform: PLATFORM }, VERSION, {
      fetch: impl,
      consent: { interactive: false },
    });
    expect(calls).toEqual([]);
    expect(existsSync(join(accountDir, "key"))).toBe(false);
  });

  it("stays local, and says what to do, when the platform offers no trial", async () => {
    const { impl } = trialPlatform(501, { error: "this deployment does not offer a no-signup trial" });
    await installCmd({ path: root, platform: PLATFORM }, VERSION, { fetch: impl, consent: yes });
    expect(dbOf(root)).toBeUndefined();
    expect(said()).toContain("does not offer free accounts");
    expect(existsSync(join(accountDir, "key"))).toBe(false);
  });

  it("stays local, and says so plainly, when this address already had its trial", async () => {
    const { impl } = trialPlatform(409, { error: "already used its free-trial allowance" });
    await installCmd({ path: root, platform: PLATFORM }, VERSION, { fetch: impl, consent: yes });
    expect(dbOf(root)).toBeUndefined();
    expect(said()).toContain("already used its free trial");
  });

  it("does not claim a local-only install was intended when the call simply failed", async () => {
    const { impl } = trialPlatform(500, { error: "boom" });
    await installCmd({ path: root, platform: PLATFORM }, VERSION, { fetch: impl, consent: yes });
    expect(said()).toContain("could not get an account");
    expect(said()).toContain("try again");
  });

  it("stores no consent when the trial was refused, since there is no account to consent for", async () => {
    const { impl } = trialPlatform(501, { error: "no trial here" });
    await installCmd({ path: root, platform: PLATFORM }, VERSION, { fetch: impl, consent: yes });
    expect(existsSync(join(accountDir, "account.json"))).toBe(false);
  });

  it("names no platform of its own, and says how to name one", async () => {
    // Shipping a default here would mean a published client contacts one
    // particular host, and creates an account there, for anyone who runs
    // `cx install` with no arguments.
    const { impl, calls } = trialPlatform(200, granted("repo"));
    await installCmd({ path: root }, VERSION, { fetch: impl, consent: yes });
    expect(calls).toEqual([]);
    expect(said()).toContain("--platform");
    expect(said()).toContain("CX_PLATFORM_URL");
  });

  it("takes the platform from the environment too", async () => {
    process.env.CX_PLATFORM_URL = PLATFORM;
    try {
      const { impl, calls } = trialPlatform(200, granted("repo"));
      await installCmd({ path: root }, VERSION, { fetch: impl, consent: yes });
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(`${PLATFORM}/v1/trial`);
    } finally {
      delete process.env.CX_PLATFORM_URL;
    }
  });

  it("--dry-run asks for nothing", async () => {
    const { impl, calls } = trialPlatform(200, granted("repo"));
    await installCmd({ path: root, platform: PLATFORM, dryRun: true }, VERSION, { fetch: impl, consent: yes });
    expect(calls).toEqual([]);
    expect(existsSync(configIn(root))).toBe(false);
    expect(existsSync(join(accountDir, "key"))).toBe(false);
  });
});

describe("cx install: the Stop hooks", () => {
  const settingsIn = (dir: string) => join(dir, ".claude", "settings.json");
  const stopTails = () =>
    (read(settingsIn(root)).hooks.Stop as Array<{ hooks: Array<{ command: string }> }>).map((e) => {
      const c = e.hooks[0].command;
      return c.slice(c.indexOf(" hook "));
    });

  it("writes the figures and memory Stop hooks beside a platform entry, and tells the server to recall memory", async () => {
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    const entry = read(configIn(root)).mcpServers["code-context"];
    expect(entry.env).toEqual({ CX_MEMORY: "1" });
    const hooks = read(settingsIn(root)).hooks;
    // No hook on any tool's result, and none before a tool runs.
    expect(hooks.PostToolUse).toBeUndefined();
    expect(hooks.PreToolUse).toBeUndefined();
    // Two Stop hooks, none with a matcher: one sends the model back to
    // compute with sql a figure of its final answer no tool result holds,
    // and memory's writes the turn to the database it names.
    const stop = hooks.Stop as Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>;
    expect(stop).toHaveLength(2);
    for (const [i, tail] of [" hook answer-figures --server code-context", " hook memory --server code-context --db https://host/db"].entries()) {
      expect(stop[i].matcher).toBeUndefined();
      expect(stop[i].hooks).toHaveLength(1);
      expect(stop[i].hooks[0].command.endsWith(tail)).toBe(true);
      // The same build the server entry runs, so the hook and the server
      // cannot disagree about which cx they are.
      expect(stop[i].hooks[0].command.startsWith(entry.command)).toBe(true);
    }
  });

  it("points the memory hook at the database a flagless install resolved from the stored account", () => {
    const [, memory] = answerHooks({ db: "https://host/acct-db", apiKeyFile: "/keys/infino" }, VERSION, "code-context").Stop;
    expect(memory.matcher).toBeUndefined();
    expect(memory.hooks[0].command.endsWith(" hook memory --server code-context --db https://host/acct-db --api-key-file /keys/infino")).toBe(true);
  });

  it("keeps each server's Stop hooks, the memory one naming its own database, on an install or uninstall of another", async () => {
    await installCmd({ path: root, db: "https://host/prod" }, VERSION);
    await installCmd({ path: root, name: "staging", db: "https://host/staging" }, VERSION);
    expect(stopTails()).toEqual([
      " hook answer-figures --server code-context",
      " hook memory --server code-context --db https://host/prod",
      " hook answer-figures --server staging",
      " hook memory --server staging --db https://host/staging",
    ]);
    await installCmd({ path: root, name: "staging", uninstall: true }, VERSION);
    expect(stopTails()).toEqual([" hook answer-figures --server code-context", " hook memory --server code-context --db https://host/prod"]);
  });

  it("takes out every hook an earlier version wrote for the answer tool, and gives another server its own figures hook", async () => {
    // Two servers installed by an earlier version: answer hooks on both, a
    // narration hook, a retrieval hook, and a shared bare answer-stop and
    // figures pair.
    const legacyStop = (event: string) => ({ hooks: [{ type: "command", command: `npx -y code-context@0.4.0 hook ${event}` }] });
    const answerEntry = (server: string) => ({ matcher: answerHookMatcher(server), hooks: [{ type: "command", command: "npx -y code-context@0.4.0 hook answer --chunk 1 --chunks 3" }] });
    const due = { matcher: "mcp__code-context__(ask|search|find|sql)", hooks: [{ type: "command", command: "npx -y code-context@0.4.0 hook answer-due" }] };
    const input = { matcher: answerHookMatcher("code-context"), hooks: [{ type: "command", command: "npx -y code-context@0.4.0 hook answer-input" }] };
    const legacy = {
      hooks: {
        PostToolUse: [answerEntry("code-context"), answerEntry("staging"), due],
        PreToolUse: [input],
        Stop: [legacyStop("answer-stop"), legacyStop("answer-figures")],
      },
    };
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(settingsIn(root), JSON.stringify(legacy));
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    const after = read(settingsIn(root)).hooks;
    // code-context's answer, retrieval and narration entries are gone;
    // staging's answer entry is not this install's to take.
    expect(after.PostToolUse).toEqual([answerEntry("staging")]);
    expect(after.PreToolUse).toBeUndefined();
    expect(stopTails()).toEqual([
      " hook answer-figures --server staging",
      " hook answer-figures --server code-context",
      " hook memory --server code-context --db https://host/db",
    ]);
  });

  it("replaces the Stop hooks an earlier version wrote, with or without a server name", async () => {
    mkdirSync(join(root, ".claude"), { recursive: true });
    const legacy = (event: string) => ({ hooks: [{ type: "command", command: `npx -y code-context@0.4.0 hook ${event}` }] });
    const named = (event: string) => ({ hooks: [{ type: "command", command: `npx -y code-context@0.5.1 hook ${event} --server code-context` }] });
    writeFileSync(settingsIn(root), JSON.stringify({ hooks: { Stop: [legacy("answer-stop"), legacy("answer-figures"), named("answer-stop")] } }));
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    expect(stopTails()).toEqual([" hook answer-figures --server code-context", " hook memory --server code-context --db https://host/db"]);
  });

  it("refuses a server name Claude Code would rewrite in its tools' names where hooks would be written", async () => {
    await expect(installCmd({ path: root, name: "code.context", db: "https://host/db" }, VERSION)).rejects.toThrow(/letters, digits/);
    expect(existsSync(settingsIn(root))).toBe(false);
    expect(existsSync(configIn(root))).toBe(false);
  });

  it("takes such a name for an entry that writes no hooks", async () => {
    await installCmd({ path: root, name: "my.server", localOnly: true }, VERSION);
    expect(read(configIn(root)).mcpServers["my.server"]).toBeDefined();
    expect(existsSync(settingsIn(root))).toBe(false);
    const other = join(root, "cursor.json");
    await installCmd({ path: root, name: "my.server", config: other, db: "https://host/db" }, VERSION);
    expect(read(other).mcpServers["my.server"]).toBeDefined();
  });

  it("writes no hooks and no env for a local-only entry", async () => {
    await installCmd({ path: root }, VERSION);
    expect(read(configIn(root)).mcpServers["code-context"].env).toBeUndefined();
    expect(existsSync(settingsIn(root))).toBe(false);
  });

  it("writes no hooks when --config names another client's file", async () => {
    const other = join(root, "cursor.json");
    await installCmd({ path: root, config: other, db: "https://host/db" }, VERSION);
    expect(read(other).mcpServers["code-context"].env).toBeUndefined();
    expect(existsSync(settingsIn(root))).toBe(false);
  });
});

describe("cx install: the Infino MCP server beside the code server", () => {
  const DATA = "code-context-data";
  const NPX = ["npx", "-y", "@infino-ai/mcp-server"];
  const SECRET = "inf_deadbeef";
  /** A platform that registers any database. */
  const registering = (async () => new Response("{}", { status: 201 })) as unknown as typeof fetch;
  /** The two config files an install writes entries into: Claude Code's
   * project config, with hooks beside it, and any other client's file of the
   * same `mcpServers` shape, named by --config. */
  const CLIENTS: Array<[string, () => { config?: string }, () => string]> = [
    ["the project's .mcp.json", () => ({}), () => configIn(root)],
    ["another client's config (--config)", () => ({ config: join(root, "cursor", "mcp.json") }), () => join(root, "cursor", "mcp.json")],
  ];

  for (const [client, target, file] of CLIENTS) {
    describe(client, () => {
      it("with an account stored, writes both servers on the same database, and no key", async () => {
        signIn("https://platform.example");
        await installCmd({ path: root, ...target() }, VERSION, { fetch: registering });
        const servers = read(file()).mcpServers;
        expect(Object.keys(servers)).toEqual(["code-context", DATA]);
        const db = servers["code-context"].args[servers["code-context"].args.indexOf("--db") + 1];
        expect(db.startsWith("https://platform.example/")).toBe(true);
        // The same endpoint, and the key read from the stored account's file
        // when the server starts: the environment's own first, as the code
        // server reads it.
        expect(servers[DATA].env).toEqual({ INFINO_MCP_URI: db });
        expect(servers[DATA].command).toBe("sh");
        expect(servers[DATA].args).toEqual([
          "-c",
          `INFINO_API_KEY="\${INFINO_API_KEY:-$(cat "\${CX_ACCOUNT_DIR:-$HOME/.infino}/key")}"; export INFINO_API_KEY; exec ${NPX.join(" ")}`,
          "sh",
        ]);
        // No key, and nobody's home directory, in a file that gets committed.
        const written = readFileSync(file(), "utf8");
        expect(written).not.toContain(SECRET);
        expect(written).not.toContain(accountDir);
      });

      it("without an account, writes the code server alone, as it always did", async () => {
        await installCmd({ path: root, ...target() }, VERSION);
        const servers = read(file()).mcpServers;
        expect(Object.keys(servers)).toEqual(["code-context"]);
        expect(servers["code-context"].args).not.toContain("--db");
      });

      it("changes nothing on a second run", async () => {
        signIn("https://platform.example");
        await installCmd({ path: root, ...target() }, VERSION, { fetch: registering });
        const first = readFileSync(file(), "utf8");
        await installCmd({ path: root, ...target() }, VERSION, { fetch: registering });
        expect(readFileSync(file(), "utf8")).toBe(first);
      });

      it("uninstall removes both, and only the entries an install wrote", async () => {
        const theirs = { command: "node", args: ["theirs.js"] };
        const path = file();
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, JSON.stringify({ mcpServers: { other: theirs, "other-data": theirs } }));
        signIn("https://platform.example");
        await installCmd({ path: root, ...target() }, VERSION, { fetch: registering });
        expect(Object.keys(read(path).mcpServers)).toEqual(["other", "other-data", "code-context", DATA]);
        await installCmd({ path: root, ...target(), uninstall: true }, VERSION);
        expect(read(path).mcpServers).toEqual({ other: theirs, "other-data": theirs });
      });
    });
  }

  it("reads the key from the file --api-key-file names, which stays out of the script", async () => {
    await installCmd({ path: root, db: "https://host/db", apiKeyFile: "/keys/my infino" }, VERSION);
    const data = read(configIn(root)).mcpServers[DATA];
    expect(data.env).toEqual({ INFINO_MCP_URI: "https://host/db" });
    expect(data.args).toEqual(["-c", `INFINO_API_KEY="$(cat "$1")"; export INFINO_API_KEY; exec ${NPX.join(" ")}`, "sh", "/keys/my infino"]);
  });

  it("is the plain command when the key is the environment's: --db and no key on file", async () => {
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    expect(read(configIn(root)).mcpServers[DATA]).toEqual({ command: NPX[0], args: NPX.slice(1), env: { INFINO_MCP_URI: "https://host/db" } });
  });

  it("is the plain command on Windows, which has no sh", () => {
    expect(dataServerEntry({ db: "https://host/db" }, true, "win32")).toEqual({ command: NPX[0], args: NPX.slice(1), env: { INFINO_MCP_URI: "https://host/db" } });
  });

  it("is named after the code server's entry, so two installs in one config keep their own", async () => {
    await installCmd({ path: root, db: "https://host/prod" }, VERSION);
    await installCmd({ path: root, name: "staging", db: "https://host/staging" }, VERSION);
    const servers = read(configIn(root)).mcpServers;
    expect(Object.keys(servers)).toEqual(["code-context", DATA, "staging", "staging-data"]);
    expect(servers["staging-data"].env).toEqual({ INFINO_MCP_URI: "https://host/staging" });
    await installCmd({ path: root, name: "staging", uninstall: true }, VERSION);
    expect(Object.keys(read(configIn(root)).mcpServers)).toEqual(["code-context", DATA]);
  });

  it("takes the data entry out when a later install has no account to write it for", async () => {
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    expect(read(configIn(root)).mcpServers[DATA]).toBeDefined();
    await installCmd({ path: root, localOnly: true }, VERSION);
    expect(Object.keys(read(configIn(root)).mcpServers)).toEqual(["code-context"]);
  });

  it("leaves a data server the person set up themselves over the same database as the one there is, and says so", async () => {
    const theirs = { command: "npx", args: ["-y", "@infino-ai/mcp-server"], env: { INFINO_MCP_URI: "https://host/db/" } };
    writeFileSync(configIn(root), JSON.stringify({ mcpServers: { infino: theirs } }));
    const notes: string[] = [];
    vi.mocked(console.log).mockImplementation((line?: unknown) => void notes.push(String(line)));
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    const servers = read(configIn(root)).mcpServers;
    expect(servers.infino).toEqual(theirs);
    expect(servers[DATA]).toBeUndefined();
    expect(notes.some((n) => n.includes("infino already runs @infino-ai/mcp-server"))).toBe(true);
    await installCmd({ path: root, uninstall: true }, VERSION);
    expect(read(configIn(root)).mcpServers).toEqual({ infino: theirs });
  });

  it("--dry-run prints both entries and writes neither", async () => {
    const lines: string[] = [];
    vi.mocked(console.log).mockImplementation((line?: unknown) => void lines.push(String(line)));
    await installCmd({ path: root, db: "https://host/db", dryRun: true }, VERSION);
    expect(existsSync(configIn(root))).toBe(false);
    expect(lines.some((l) => l.includes(DATA))).toBe(true);
    expect(lines.some((l) => l.includes('"INFINO_MCP_URI": "https://host/db"'))).toBe(true);
  });
});

describe("cx install: the Stop hooks, continued", () => {
  const settingsIn = (dir: string) => join(dir, ".claude", "settings.json");

  it("leaves other hooks alone, replaces ours on a re-run, and removes ours on uninstall", async () => {
    mkdirSync(join(root, ".claude"), { recursive: true });
    writeFileSync(
      settingsIn(root),
      JSON.stringify({ permissions: { allow: ["Read"] }, hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo theirs" }] }], Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }] } }),
    );
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    await installCmd({ path: root, db: "https://host/db" }, VERSION);
    const after = read(settingsIn(root));
    expect(after.permissions).toEqual({ allow: ["Read"] });
    expect(after.hooks.PostToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "echo theirs" }] }]);
    // Their Stop hook stands beside our two.
    expect(after.hooks.Stop).toHaveLength(3);
    expect(after.hooks.Stop[0]).toEqual({ hooks: [{ type: "command", command: "echo stop" }] });
    await installCmd({ path: root, uninstall: true }, VERSION);
    const removed = read(settingsIn(root));
    expect(removed.hooks.PostToolUse).toEqual([{ matcher: "Bash", hooks: [{ type: "command", command: "echo theirs" }] }]);
    expect(removed.hooks.Stop).toEqual([{ hooks: [{ type: "command", command: "echo stop" }] }]);
    expect(read(configIn(root)).mcpServers["code-context"]).toBeUndefined();
  });

  it("names the pinned package in the hook command when the entry is npx", () => {
    const [figures] = answerHooks({ npx: true, db: "https://host/db" }, VERSION, "code-context").Stop;
    expect(figures.hooks[0].command).toBe(`npx -y @infino-ai/code-context@${VERSION} hook answer-figures --server code-context`);
  });

  it("--dry-run writes neither file", async () => {
    await installCmd({ path: root, db: "https://host/db", dryRun: true }, VERSION);
    expect(existsSync(configIn(root))).toBe(false);
    expect(existsSync(settingsIn(root))).toBe(false);
  });
});

describe("cx install: version lockstep", () => {
  // The published version now lives in a fourth place - cli.ts pins it into
  // the npx entry this command writes - so a release that misses it would
  // configure clients to fetch a version that does not exist.
  it("cli.ts CLI_VERSION matches the package version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const cli = readFileSync(new URL("../src/cli.ts", import.meta.url), "utf8");
    const pinned = /const CLI_VERSION = "([^"]+)"/.exec(cli);
    expect(pinned?.[1]).toBe(pkg.version);
  });
});
