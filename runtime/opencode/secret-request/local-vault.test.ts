import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localVaultDirectory, openLocalVault } from "./local-vault.ts";

const MASTER = "a".repeat(64);

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}
const directories: string[] = [];

async function stateDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "cf-opencode-vault-"));
  directories.push(directory);
  return directory;
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("local vault", () => {
  test("round-trips encrypted values and survives a reopen", async () => {
    const directory = await stateDirectory();
    const env = { VAULT_MASTER_KEY: MASTER, VAULT_STATE_DIR: directory };
    const opened = required(openLocalVault(env));
    await opened.vault.setSecret("local", "github.token", "ghp_example_value");
    expect(await opened.vault.getSecret("local", "github.token")).toBe("ghp_example_value");
    expect(await opened.vault.listSecrets("local")).toEqual(["github.token"]);

    const reopened = required(openLocalVault(env));
    expect(await reopened.vault.getSecret("local", "github.token")).toBe("ghp_example_value");

    const file = join(directory, "secrets.json");
    const text = await readFile(file, "utf8");
    expect(text).not.toContain("ghp_example_value");
    expect(text).toContain("v2:");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
  });

  test("reports a missing key instead of creating an empty vault", () => {
    expect(openLocalVault({ VAULT_STATE_DIR: "/tmp/unused" })).toBeUndefined();
    expect(() => openLocalVault({ VAULT_MASTER_KEY: "short", VAULT_STATE_DIR: "/tmp/unused" }))
      .toThrow("64 hexadecimal");
  });

  test("refuses to treat a corrupt file as an empty vault", async () => {
    const directory = await stateDirectory();
    await writeFile(join(directory, "secrets.json"), "{not json");
    expect(() => openLocalVault({ VAULT_MASTER_KEY: MASTER, VAULT_STATE_DIR: directory })).toThrow();
  });

  test("uses the XDG state directory by default", () => {
    expect(localVaultDirectory({ XDG_STATE_HOME: "/tmp/state" })).toBe("/tmp/state/aboiteau/vault");
  });
});
