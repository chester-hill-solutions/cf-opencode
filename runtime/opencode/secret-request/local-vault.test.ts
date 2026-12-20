import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createKeyValueVaultStore, Vault } from "@chester-hill-solutions/vault/core";
import { createFileVaultStorage, localVaultDirectory, openLocalVault } from "./local-vault.ts";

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

  test("a reopened writer preserves bound rows and sees revocation across handles", async () => {
    const directory = await stateDirectory();
    const file = join(directory, "secrets.json");
    const env = { VAULT_MASTER_KEY: MASTER, VAULT_STATE_DIR: directory };
    const earlier = required(openLocalVault(env)).vault;
    const storage = createFileVaultStorage(file);
    const current = new Vault(createKeyValueVaultStore(storage), MASTER);
    await current.setSecret("local", "bound", "first");
    expect(await earlier.getSecret("local", "bound")).toBe("first");
    await earlier.setSecret("local", "bound", "second");
    expect(await current.getSecret("local", "bound")).toBe("second");
    expect(await readFile(file, "utf8")).toContain("v3:");
    await current.deleteSecret("local", "bound");
    expect(await earlier.getSecret("local", "bound")).toBeNull();
    await earlier.setSecret("local", "other", "legacy");
    expect(await current.getSecret("local", "bound")).toBeNull();
    expect(await readFile(file, "utf8")).toContain("v2:");
  });

  test("a second handle cannot commit inside an active transaction", async () => {
    const directory = await stateDirectory();
    const file = join(directory, "secrets.json");
    const storage = createFileVaultStorage(file);
    const competing = createFileVaultStorage(file);
    await required(storage.transaction?.(async view => {
      await view.put("row", "winner");
      await expect(competing.put("row", "lost")).rejects.toMatchObject({ code: "EEXIST" });
    }));
    expect(await competing.get("row")).toBe("winner");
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
