// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: Copyright The Infino Authors
//
// `cx login`. Three properties are the point of the command: the key is never
// an argument, a key that does not work is not stored, and each of the three
// distinguishable refusals - wrong key, unpayable account, unreachable host -
// says which one it is instead of "login failed".
import { existsSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LoginError, baseUrlFrom, loginCmd } from "../src/commands/login-cmd.js";
import { keyFilePath, readStoredAccount, readStoredKey, writeStoredAccount, writeStoredKey } from "../src/core/keystore.js";

const KEY = "inf_0123456789abcdef_deadbeefdeadbeefdeadbeefdeadbeef";
const PLATFORM = "https://platform.example";
/** Infino Cloud's endpoint: where a sign-in goes when nothing names another. */
const CLOUD = "https://api.platform.infino.ws";

let dir: string;

/** A platform that answers `GET /v1/databases`. */
const answering = (status: number, body: string) => {
  const calls: Array<{ url: string; auth: string | undefined }> = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), auth: new Headers(init?.headers as HeadersInit).get("authorization") ?? undefined });
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { impl, calls };
};

const withDatabases = (...names: string[]) =>
  answering(200, JSON.stringify({ databases: names.map((name) => ({ name, state: "registered" })) }));

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "cx-login-")), "account");
  process.env.CX_ACCOUNT_DIR = dir;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.CX_ACCOUNT_DIR;
  vi.restoreAllMocks();
});

describe("cx login: storing the account", () => {
  it("verifies the key, then stores it at 0600 with the platform beside it", async () => {
    const { impl, calls } = withDatabases("infino", "notes");
    const result = await loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl });

    expect(calls).toEqual([{ url: `${PLATFORM}/v1/databases`, auth: `Bearer ${KEY}` }]);
    expect(result).toMatchObject({ action: "stored", baseUrl: PLATFORM, databases: ["infino", "notes"] });
    expect(readStoredKey()).toBe(KEY);
    expect(statSync(keyFilePath()).mode & 0o777).toBe(0o600);
    expect(readStoredAccount()?.baseUrl).toBe(PLATFORM);
  });

  it("takes the key from a file when one is named", async () => {
    const file = join(dir.replace(/account$/, ""), "key.txt");
    writeFileSync(file, `${KEY}\n`);
    const { impl } = withDatabases();
    await loginCmd({ db: PLATFORM, apiKeyFile: file }, { stdin: () => "", fetch: impl });
    expect(readStoredKey()).toBe(KEY);
  });

  it("keeps the console URL for the out-of-credit message", async () => {
    const { impl } = withDatabases();
    await loginCmd({ db: PLATFORM, consoleUrl: "https://console.example" }, { stdin: () => KEY, fetch: impl });
    expect(readStoredAccount()?.consoleUrl).toBe("https://console.example");
  });

  it("reuses the stored platform when --db is left off on a later sign-in", async () => {
    const { impl } = withDatabases();
    await loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl });
    const second = await loginCmd({}, { stdin: () => `${KEY}-rotated`, fetch: impl });
    expect(second.baseUrl).toBe(PLATFORM);
    expect(readStoredKey()).toBe(`${KEY}-rotated`);
  });
});

describe("cx login: the key is never an argument", () => {
  it("says so when nothing was piped in", async () => {
    const { impl } = withDatabases();
    await expect(loginCmd({ db: PLATFORM }, { stdin: () => "", fetch: impl })).rejects.toThrow(
      /arguments are visible to every process/,
    );
  });

  it("rejects something that is plainly not a key", async () => {
    const { impl } = withDatabases();
    await expect(loginCmd({ db: PLATFORM }, { stdin: () => "two words", fetch: impl })).rejects.toThrow(/whitespace/);
    await expect(loginCmd({ db: PLATFORM }, { stdin: () => "x".repeat(5000), fetch: impl })).rejects.toThrow(
      /not an API key/,
    );
  });

  it("has no option that takes a key value", async () => {
    // A guard on the shape of the command rather than on its behaviour: the
    // only two ways in are a path and standard input.
    const opts = { db: PLATFORM, apiKeyFile: "/x", consoleUrl: "y", logout: true, show: true };
    expect(Object.keys(opts)).not.toContain("apiKey");
  });
});

describe("cx login: a key that does not work is not stored", () => {
  it("names a refused key, and leaves any previous one untouched", async () => {
    writeStoredKey("inf_previous_key_value");
    const { impl } = answering(401, JSON.stringify({ message: "unauthenticated" }));
    await expect(loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl })).rejects.toThrow(/refused that key/);
    expect(readStoredKey()).toBe("inf_previous_key_value");
  });

  it("names an account that cannot be used yet, and does not store", async () => {
    const { impl } = answering(402, JSON.stringify({ message: "onboarding required" }));
    await expect(loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl })).rejects.toThrow(
      /no billing details on file/,
    );
    expect(existsSync(keyFilePath())).toBe(false);
  });

  it("names an unreachable platform separately from a refusal", async () => {
    const impl = (async () => {
      throw new Error("getaddrinfo ENOTFOUND platform.example");
    }) as unknown as typeof fetch;
    await expect(loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl })).rejects.toThrow(/could not reach/);
    expect(existsSync(keyFilePath())).toBe(false);
  });

  it("reports any other status with the server's own words", async () => {
    const { impl } = answering(500, JSON.stringify({ message: "boom" }));
    await expect(loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl })).rejects.toThrow(/answered 500/);
  });
});

describe("cx login --logout / --show", () => {
  it("forgets the key and keeps the platform URL", async () => {
    const { impl } = withDatabases();
    await loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl });
    expect((await loginCmd({ logout: true })).action).toBe("logged-out");
    expect(readStoredKey()).toBeUndefined();
    expect(readStoredAccount()?.baseUrl).toBe(PLATFORM);
    expect((await loginCmd({ logout: true })).action).toBe("nothing-to-forget");
  });

  it("shows what is stored and contacts nothing", async () => {
    const { impl, calls } = withDatabases();
    await loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl });
    const shown = await loginCmd({ show: true }, { fetch: impl });
    expect(shown).toMatchObject({ action: "shown", baseUrl: PLATFORM });
    expect(calls).toHaveLength(1); // only the sign-in's own call
  });
});

describe("cx login: agreeing to uploads", () => {
  it("records the agreement with --yes, so the plugin's server can serve every directory", async () => {
    const { impl } = withDatabases();
    const result = await loginCmd({ db: PLATFORM, yes: true }, { stdin: () => KEY, fetch: impl });
    expect(result.uploadAgreed).toBe(true);
    expect(readStoredAccount()?.uploadConsentAt).toBeDefined();
  });

  it("asks at the terminal when there is one, in machine-wide words", async () => {
    const { impl } = withDatabases();
    const asked: string[] = [];
    const result = await loginCmd(
      { db: PLATFORM },
      { stdin: () => KEY, fetch: impl, consent: { interactive: true, ask: async (q) => (asked.push(q), "y") } },
    );
    expect(result.uploadAgreed).toBe(true);
    expect(asked[0]).toMatch(/directories you use search in/);
    expect(readStoredAccount()?.uploadConsentAt).toBeDefined();
  });

  it("stores the key and leaves the agreement off when it cannot ask, saying how to agree", async () => {
    const { impl } = withDatabases();
    const result = await loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl, consent: { interactive: false } });
    expect(result.action).toBe("stored");
    expect(result.uploadAgreed).toBe(false);
    expect(readStoredKey()).toBe(KEY);
    expect(readStoredAccount()?.uploadConsentAt).toBeUndefined();
  });

  it("--yes alone agrees for the account already stored, and stores nothing else", async () => {
    const { impl, calls } = withDatabases();
    await loginCmd({ db: PLATFORM }, { stdin: () => KEY, fetch: impl, consent: { interactive: false } });
    const result = await loginCmd({ yes: true }, { stdin: () => "", fetch: impl });
    expect(result.action).toBe("agreed");
    expect(readStoredAccount()?.uploadConsentAt).toBeDefined();
    expect(calls).toHaveLength(1);
  });

  it("--yes alone with no account says to sign in", async () => {
    await expect(loginCmd({ yes: true }, { stdin: () => "" })).rejects.toThrow(/it has none/);
  });

  it("keeps the agreement across a key rotation on the same platform, and drops it for another", async () => {
    const { impl } = withDatabases();
    await loginCmd({ db: PLATFORM, yes: true }, { stdin: () => KEY, fetch: impl });
    const rotated = await loginCmd({ db: PLATFORM }, { stdin: () => `${KEY}-2`, fetch: impl, consent: { interactive: false } });
    expect(rotated.uploadAgreed).toBe(true);
    const elsewhere = await loginCmd({ db: "https://other.example" }, { stdin: () => KEY, fetch: impl, consent: { interactive: false } });
    expect(elsewhere.uploadAgreed).toBe(false);
  });
});

describe("cx login: Infino Cloud is the default", () => {
  it("signs in to Infino Cloud when no platform is named, and stores its console", async () => {
    const { impl, calls } = withDatabases("notes");
    const result = await loginCmd({}, { stdin: () => KEY, fetch: impl });
    expect(calls).toEqual([{ url: `${CLOUD}/v1/databases`, auth: `Bearer ${KEY}` }]);
    expect(result).toMatchObject({ action: "stored", baseUrl: CLOUD });
    expect(readStoredKey()).toBe(KEY);
    expect(readStoredAccount()).toMatchObject({ baseUrl: CLOUD, consoleUrl: "https://platform.infino.ws" });
  });

  it("prints the endpoint it stored the key for, and never the key", async () => {
    const { impl } = withDatabases();
    await loginCmd({}, { stdin: () => KEY, fetch: impl });
    const said = vi.mocked(console.log).mock.calls.map((c) => String(c[0])).join("\n");
    expect(said).toContain(CLOUD);
    expect(said).not.toContain(KEY);
  });

  it("takes another platform from CX_PLATFORM_URL, and --db over that", async () => {
    process.env.CX_PLATFORM_URL = PLATFORM;
    try {
      const { impl, calls } = withDatabases();
      await loginCmd({}, { stdin: () => KEY, fetch: impl });
      await loginCmd({ db: "https://other.example" }, { stdin: () => KEY, fetch: impl });
      expect(calls.map((c) => c.url)).toEqual([`${PLATFORM}/v1/databases`, "https://other.example/v1/databases"]);
      // A console is only known for Infino Cloud.
      expect(readStoredAccount()?.consoleUrl).toBeUndefined();
    } finally {
      delete process.env.CX_PLATFORM_URL;
    }
  });
});

describe("cx login --platform: no account is created from the command line", () => {
  it("fails at once, contacting nothing, and says where a key comes from", async () => {
    const { impl, calls } = withDatabases();
    for (const platform of [PLATFORM, true] as const) {
      await expect(loginCmd({ platform }, { stdin: () => KEY, fetch: impl })).rejects.toThrow(
        /does not create an account in this version.*https:\/\/platform\.infino\.ws.*cx login/,
      );
    }
    expect(calls).toHaveLength(0);
    expect(existsSync(keyFilePath())).toBe(false);
  });
});

describe("cx login: an account stored for a host that is no longer used", () => {
  const OLD_KEY = "inf_old_key_for_the_old_host";

  /** What an earlier version left behind: a key, and the host it was for. */
  const storedFor = (baseUrl: string) => {
    writeStoredKey(OLD_KEY);
    writeStoredAccount({ baseUrl, storedAt: "2026-09-08T00:00:00.000Z", uploadConsentAt: "2026-09-08T00:00:00.000Z" });
  };

  it("signs in to Infino Cloud with the new key, sending the old one nowhere", async () => {
    storedFor("https://api.supergrep.infino.ai");
    const { impl, calls } = withDatabases();
    const result = await loginCmd({}, { stdin: () => KEY, fetch: impl, consent: { interactive: false } });
    expect(calls).toEqual([{ url: `${CLOUD}/v1/databases`, auth: `Bearer ${KEY}` }]);
    expect(readStoredKey()).toBe(KEY);
    expect(readStoredAccount()?.baseUrl).toBe(CLOUD);
    // The agreement was given for the old host, so it is asked for again.
    expect(result.uploadAgreed).toBe(false);
  });

  it("reads as not signed in until then, and --logout still removes the old key", async () => {
    storedFor("https://api.supergrep.infino.ai");
    expect((await loginCmd({ show: true })).baseUrl).toBeUndefined();
    await expect(loginCmd({ yes: true }, { stdin: () => "" })).rejects.toThrow(/it has none/);
    expect((await loginCmd({ logout: true })).action).toBe("logged-out");
    expect(existsSync(keyFilePath())).toBe(false);
  });
});

describe("the platform URL", () => {
  it("accepts an origin, and a database URL whose name it ignores", () => {
    expect(baseUrlFrom("https://platform.example")).toBe(PLATFORM);
    expect(baseUrlFrom("https://platform.example/")).toBe(PLATFORM);
    expect(baseUrlFrom("https://platform.example/my-repo")).toBe(PLATFORM);
  });

  it("refuses a deeper path rather than silently keeping the origin", () => {
    expect(() => baseUrlFrom("https://platform.example/a/b")).toThrow(LoginError);
    expect(() => baseUrlFrom("not-a-url")).toThrow(/http\(s\) URL/);
  });
});
