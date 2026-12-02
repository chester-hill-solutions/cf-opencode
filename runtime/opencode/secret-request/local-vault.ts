/**
 * A file-backed vault store for a local agent host.
 *
 * The hosted harness keeps vault records in a Durable Object. A standalone host
 * has no Durable Object, so it keeps the same ciphertext records in one private
 * JSON file. Only `createKeyValueVaultStore` shapes the records; this module is
 * the storage adapter, not a second vault.
 *
 * The directory is 0700 and the file is 0600, writes are atomic, and a file that
 * cannot be parsed is an error rather than an empty vault. Losing every stored
 * secret to a silent reset would be worse than a startup failure.
 */

import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  createKeyValueVaultStore,
  Vault,
  type VaultKeyValueStorage,
} from "@chester-hill-solutions/vault/core";

interface VaultFile {
  version: 1;
  entries: Record<string, unknown>;
}

const MASTER_KEY_PATTERN = /^[0-9a-f]{64}$/i;

class FileVaultStorage implements VaultKeyValueStorage {
  private readonly entries: Map<string, unknown>;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {
    this.entries = new Map(Object.entries(readVaultFile(file).entries));
  }

  get<T>(key: string): Promise<T | undefined> {
    return Promise.resolve(this.entries.get(key) as T | undefined);
  }

  put(key: string, value: unknown): Promise<void> {
    this.entries.set(key, value);
    return this.flush();
  }

  delete(key: string): Promise<boolean> {
    const existed = this.entries.delete(key);
    return this.flush().then(() => existed);
  }

  list<T>(options: { prefix: string }): Promise<Map<string, T>> {
    return Promise.resolve(new Map(
      Array.from(this.entries.entries())
        .filter(([key]) => key.startsWith(options.prefix))
        .map(([key, value]) => [key, value as T] as const),
    ));
  }

  private flush(): Promise<void> {
    const payload = JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }, null, 2) + "\n";
    const target = this.file;
    this.writes = this.writes.then(() => {
      const temporary = `${target}.${process.pid}.tmp`;
      writeFileSync(temporary, payload, { mode: 0o600 });
      renameSync(temporary, target);
      chmodSync(target, 0o600);
    });
    return this.writes;
  }
}

function readVaultFile(file: string): VaultFile {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, entries: {} };
    throw error;
  }
  const parsed = JSON.parse(text) as Partial<VaultFile>;
  if (parsed.version !== 1 || parsed.entries === null || typeof parsed.entries !== "object") {
    throw new Error(`Vault file ${file} is not a recognised local vault.`);
  }
  return parsed as VaultFile;
}

function prepareDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Local vault path must be a private directory.");
  chmodSync(directory, 0o700);
}

function stateHome(env: NodeJS.ProcessEnv): string {
  return env.XDG_STATE_HOME && env.XDG_STATE_HOME.length > 0
    ? env.XDG_STATE_HOME
    : join(homedir(), ".local", "state");
}

export interface LocalVault {
  vault: Vault;
  workspaceId: string;
  directory: string;
}

/** The directory a standalone host uses for vault records. */
export function localVaultDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env.VAULT_STATE_DIR ?? join(stateHome(env), "aboiteau", "vault");
}

function masterKey(env: NodeJS.ProcessEnv): string | undefined {
  if (env.VAULT_MASTER_KEY && env.VAULT_MASTER_KEY.length > 0) return env.VAULT_MASTER_KEY.trim();
  if (env.VAULT_MASTER_KEY_FILE) return readFileSync(env.VAULT_MASTER_KEY_FILE, "utf8").trim();
  return undefined;
}

/**
 * Open the local vault, or return undefined when the host has no master key.
 *
 * A key that is present but malformed throws: silently disabling the tool would
 * leave the agent unable to tell "not configured" from "you typed the key wrong".
 */
export function openLocalVault(env: NodeJS.ProcessEnv = process.env): LocalVault | undefined {
  const key = masterKey(env);
  if (key === undefined) return undefined;
  if (!MASTER_KEY_PATTERN.test(key)) {
    throw new Error("VAULT_MASTER_KEY must be 64 hexadecimal characters; generate one with `openssl rand -hex 32`.");
  }
  const directory = localVaultDirectory(env);
  prepareDirectory(directory);
  const storage = new FileVaultStorage(join(directory, "secrets.json"));
  return {
    vault: new Vault(createKeyValueVaultStore(storage), key),
    workspaceId: env.VAULT_WORKSPACE_ID || "local",
    directory,
    // Keep the key out of the returned object on purpose.
  };
}

/** Exported for tests that need the adapter without a master key. */
export function createFileVaultStorage(file: string): VaultKeyValueStorage {
  prepareDirectory(dirname(file));
  return new FileVaultStorage(file);
}
