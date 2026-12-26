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

import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {
    readVaultFile(file); // Fail at open, but never cache a potentially revoked credential.
  }

  async get<T>(key: string): Promise<T | undefined> {
    return readVaultFile(this.file).entries[key] as T | undefined;
  }

  put(key: string, value: unknown): Promise<void> {
    return this.transaction(view => view.put(key, value));
  }

  delete(key: string): Promise<boolean> {
    return this.transaction(view => view.delete(key));
  }

  async list<T>(options: { prefix: string }): Promise<Map<string, T>> {
    return matchingEntries<T>(new Map(Object.entries(readVaultFile(this.file).entries)), options.prefix);
  }

  transaction<T>(closure: (view: VaultKeyValueStorage) => Promise<T>): Promise<T> {
    const result = this.writes.then(() => this.commit(closure));
    this.writes = result.then(() => undefined, () => undefined);
    return result;
  }

  private async commit<T>(closure: (view: VaultKeyValueStorage) => Promise<T>): Promise<T> {
    // Separate opens can share this file. Never steal an existing writer's lock.
    const lock = this.file + ".lock";
    writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
    try {
      const entries = new Map(Object.entries(readVaultFile(this.file).entries));
      let dirty = false;
      const result = await closure({
        async get<V>(key: string) { return entries.get(key) as V | undefined; },
        async put(key, value) { entries.set(key, value); dirty = true; },
        async delete(key) { dirty = true; return entries.delete(key); },
        async list<V>({ prefix }: { prefix: string }) { return matchingEntries<V>(entries, prefix); },
      });
      if (dirty) {
        const payload = JSON.stringify({ version: 1, entries: Object.fromEntries(entries) }, null, 2) + "\n";
        const temporary = this.file + ".tmp";
        writeFileSync(temporary, payload, { mode: 0o600 });
        chmodSync(temporary, 0o600);
        renameSync(temporary, this.file);
      }
      return result;
    } finally {
      unlinkSync(lock);
    }
  }
}

function matchingEntries<T>(entries: Map<string, unknown>, prefix: string): Map<string, T> {
  return new Map([...entries].filter(([key]) => key.startsWith(prefix))) as Map<string, T>;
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
    vault: new Vault(createKeyValueVaultStore(storage), key, "reader-first"),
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
