/**
 * R1-8c storage ownership inventory/backfill CLI.
 *
 * Usage:
 *   bun scripts/storage-inventory.ts --snapshot <path|-> [--now <ms>]
 *   bun scripts/storage-inventory.ts --snapshot <path|-> --apply --database-id <uuid> [--now <ms>]
 *
 * Dry-run is the default and never writes. --apply writes the planned rows with
 * one atomic D1 batch through the authenticated cf CLI (never deletes, never
 * overwrites a row owned by another tenant/agent). The snapshot is a read-only
 * export of R2 object metadata plus the agents, existing storage rows and any
 * conversation-registry / manifest ownership hints; see the tenancy quota
 * runbook for collection and safety steps.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  QUOTA_STORAGE_UPSERT_SQL,
  STORAGE_INVENTORY_SCHEMA_VERSION,
  runStorageInventory,
  type InventoryAgent,
  type InventoryBucket,
  type InventoryBucketObject,
  type InventoryOwnershipHints,
  type StorageInventoryDatabase,
  type StorageOwnershipChange,
  type StorageOwnershipRow,
} from "../src/storage-inventory"

export interface StorageInventorySnapshot {
  schemaVersion?: typeof STORAGE_INVENTORY_SCHEMA_VERSION
  objects: InventoryBucketObject[]
  agents: InventoryAgent[]
  existingRows: StorageOwnershipRow[]
  hints?: InventoryOwnershipHints
}

interface CliOptions {
  snapshot: string
  apply: boolean
  databaseID?: string
  now?: number
}

export interface StorageInventoryCliDeps {
  readText?(path: string): Promise<string>
  applyChanges?(input: { databaseID: string; changes: readonly StorageOwnershipChange[] }): Promise<void>
  stdout?(text: string): void
  stderr?(text: string): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function requiredString(record: Record<string, unknown>, names: readonly string[], label: string): string {
  for (const name of names) {
    const value = record[name]
    if (typeof value === "string") return value
  }
  throw new Error(`snapshot ${label} requires a string`)
}

function requiredNumber(record: Record<string, unknown>, names: readonly string[], label: string): number {
  for (const name of names) {
    const value = record[name]
    if (typeof value === "number") return value
  }
  throw new Error(`snapshot ${label} requires a number`)
}

function parseObject(value: unknown, index: number): InventoryBucketObject {
  if (!isRecord(value)) throw new Error(`snapshot objects[${index}] must be an object`)
  const key = value.key
  const size = value.size
  if (typeof key !== "string") throw new Error(`snapshot objects[${index}].key must be a string`)
  if (typeof size !== "number") throw new Error(`snapshot objects[${index}].size must be a number`)
  const custom = value.customMetadata
  const customMetadata = isRecord(custom)
    ? Object.fromEntries(Object.entries(custom).filter((entry): entry is [string, string] => typeof entry[1] === "string"))
    : undefined
  return {
    key,
    size,
    ...(typeof value.etag === "string" ? { etag: value.etag } : {}),
    ...(customMetadata ? { customMetadata } : {}),
  }
}

function parseAgent(value: unknown, index: number): InventoryAgent {
  if (!isRecord(value)) throw new Error(`snapshot agents[${index}] must be an object`)
  return {
    id: requiredString(value, ["id"], `agents[${index}].id`),
    tenantID: requiredString(value, ["tenantID", "tenant_id"], `agents[${index}].tenant_id`),
  }
}

function parseRow(value: unknown, index: number): StorageOwnershipRow {
  if (!isRecord(value)) throw new Error(`snapshot existingRows[${index}] must be an object`)
  return {
    objectKey: requiredString(value, ["objectKey", "object_key"], `existingRows[${index}].object_key`),
    tenantID: requiredString(value, ["tenantID", "tenant_id"], `existingRows[${index}].tenant_id`),
    agentID: requiredString(value, ["agentID", "agent_id"], `existingRows[${index}].agent_id`),
    bytes: requiredNumber(value, ["bytes"], `existingRows[${index}].bytes`),
    updatedAt: requiredNumber(value, ["updatedAt", "updated_at"], `existingRows[${index}].updated_at`),
  }
}

function parseArray<T>(value: unknown, label: string, parse: (item: unknown, index: number) => T): T[] {
  if (!Array.isArray(value)) throw new Error(`snapshot ${label} must be an array`)
  return value.map((item, index) => parse(item, index))
}

function parseHints(value: unknown): InventoryOwnershipHints | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error("snapshot hints must be an object")
  const { conversationOwners, manifests } = value
  return {
    ...(conversationOwners === undefined ? {} : { conversationOwners: conversationOwners as InventoryOwnershipHints["conversationOwners"] }),
    ...(manifests === undefined ? {} : { manifests: manifests as InventoryOwnershipHints["manifests"] }),
  }
}

export function parseStorageInventorySnapshot(text: string): StorageInventorySnapshot {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error("snapshot is not valid JSON")
  }
  if (!isRecord(parsed)) throw new Error("snapshot must be a JSON object")
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== STORAGE_INVENTORY_SCHEMA_VERSION) {
    throw new Error(`unsupported snapshot schemaVersion: ${String(parsed.schemaVersion)}`)
  }
  return {
    schemaVersion: STORAGE_INVENTORY_SCHEMA_VERSION,
    objects: parseArray(parsed.objects, "objects", parseObject),
    agents: parseArray(parsed.agents, "agents", parseAgent),
    existingRows: parseArray(parsed.existingRows, "existingRows", parseRow),
    ...(parsed.hints === undefined ? {} : { hints: parseHints(parsed.hints) }),
  }
}

function snapshotBucket(objects: readonly InventoryBucketObject[]): InventoryBucket {
  return {
    async list() {
      return { objects, truncated: false }
    },
  }
}

function snapshotDatabase(
  snapshot: StorageInventorySnapshot,
  writer?: (changes: readonly StorageOwnershipChange[]) => Promise<void>,
): StorageInventoryDatabase {
  let rows = snapshot.existingRows.map(row => ({ ...row }))
  return {
    async listAgents() { return snapshot.agents.map(agent => ({ ...agent })) },
    async listStorageRows() { return rows.map(row => ({ ...row })) },
    async applyStorageChanges(changes) {
      if (!writer) throw new Error("no apply writer configured; pass --database-id with an authenticated cf profile")
      await writer(changes)
      const byKey = new Map(rows.map(row => [row.objectKey, row]))
      for (const change of changes) byKey.set(change.objectKey, { ...change })
      rows = [...byKey.values()]
    },
  }
}

interface CliState {
  apply: boolean
  snapshot?: string
  databaseID?: string
  now?: number
}

function assignValueFlag(state: CliState, flag: string, value: string): boolean {
  if (flag === "--snapshot") {
    state.snapshot = value
    return true
  }
  if (flag === "--database-id") {
    state.databaseID = value
    return true
  }
  if (flag === "--now") {
    state.now = Number(value)
    return true
  }
  return false
}

function validateCliState(state: CliState): CliOptions {
  if (!state.snapshot) throw new Error("--snapshot <path|-> is required")
  if (state.apply && !state.databaseID) throw new Error("--apply requires --database-id <uuid>")
  if (state.now !== undefined && (!Number.isSafeInteger(state.now) || state.now < 0)) {
    throw new Error("--now must be a non-negative safe integer")
  }
  return {
    snapshot: state.snapshot,
    apply: state.apply,
    ...(state.databaseID ? { databaseID: state.databaseID } : {}),
    ...(state.now === undefined ? {} : { now: state.now }),
  }
}

function parseCliOptions(argv: readonly string[]): CliOptions {
  const state: CliState = { apply: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index] ?? ""
    if (flag === "--apply") {
      state.apply = true
      continue
    }
    const value = argv[index + 1]
    if (!assignValueFlag(state, flag, value ?? "")) throw new Error(`unknown argument: ${flag}`)
    if (value === undefined) throw new Error(`${flag} requires a value`)
    index += 1
  }
  return validateCliState(state)
}

async function applyViaCf(databaseID: string, changes: readonly StorageOwnershipChange[]): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "aboiteau-storage-inventory-"))
  const path = join(directory, "batch.json")
  try {
    const batch = changes.map(change => ({
      sql: QUOTA_STORAGE_UPSERT_SQL,
      params: [change.objectKey, change.tenantID, change.agentID, change.bytes, change.updatedAt],
    }))
    await writeFile(path, JSON.stringify(batch), "utf8")
    const result = Bun.spawnSync(["cf", "d1", "query", databaseID, "--batch", `@${path}`], {
      stdout: "pipe",
      stderr: "pipe",
    })
    if (result.exitCode !== 0) {
      const detail = result.stderr.toString().trim() || result.stdout.toString().trim() || "cf d1 query failed"
      throw new Error(detail)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function readSnapshot(path: string, readText: (path: string) => Promise<string>): Promise<string> {
  if (path !== "-") return readText(path)
  return new Response(Bun.stdin.stream()).text()
}

async function loadCliSnapshot(options: CliOptions, deps: StorageInventoryCliDeps) {
  const readText = deps.readText ?? ((path: string) => readFile(path, "utf8"))
  return parseStorageInventorySnapshot(await readSnapshot(options.snapshot, readText))
}

function cliWriter(options: CliOptions, deps: StorageInventoryCliDeps) {
  if (!options.apply) return undefined
  const databaseID = options.databaseID ?? ""
  return (changes: readonly StorageOwnershipChange[]) =>
    deps.applyChanges ? deps.applyChanges({ databaseID, changes }) : applyViaCf(databaseID, changes)
}

export async function runStorageInventoryCli(
  argv: readonly string[],
  deps: StorageInventoryCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(`${text}\n`))
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(`${text}\n`))
  try {
    const options = parseCliOptions(argv)
    const snapshot = await loadCliSnapshot(options, deps)
    const report = await runStorageInventory({
      bucket: snapshotBucket(snapshot.objects),
      database: snapshotDatabase(snapshot, cliWriter(options, deps)),
      ...(snapshot.hints ? { hints: snapshot.hints } : {}),
      apply: options.apply,
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    stdout(JSON.stringify(report, null, 2))
    return report.apply.requested && !report.apply.committed ? 1 : 0
  } catch (error) {
    stderr(`storage-inventory: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
}

if (import.meta.main) {
  process.exitCode = await runStorageInventoryCli(process.argv.slice(2))
}
