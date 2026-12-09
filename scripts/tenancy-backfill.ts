/**
 * R1-5 B3 - one-time backfill of the pre-tenancy scope into the default agent.
 *
 * The legacy deployment kept every Settings surface in one Durable Object
 * named `global` and the provider account snapshot at `account/state.tar.gz`.
 * Strict tenancy reads `tenant:default:agent:default` for settings and
 * `tenants/default/agents/default/account/state.tar.gz` for the seed. This
 * module copies the first into the second; it never deletes or moves the
 * legacy data, so the cutover stays reversible until an operator retires it.
 *
 * Dry-run is the default and the only mode a bare request uses. Applying needs
 * an explicit `{ "apply": true }`, refuses a target that already holds
 * different data, and verifies every write by reading it back. Vault records
 * are the one thing that cannot be copied as raw storage: the vault derives
 * its encryption key from the workspace id, so secrets move through the vault
 * routes (decrypt under the legacy workspace, re-encrypt under the agent's).
 *
 * Operator procedure: docs/runbooks/tenancy-cutover.md. The module is also the
 * entrypoint of the temporary preview Worker that exposes the one
 * authenticated route the runbook drives; it delegates every other request to
 * the ordinary Worker, so a preview session behaves like production apart from
 * that route.
 */

import worker from "../src/index"
import type { Env } from "../src/env"
import { Settings as BaseSettings } from "../src/settings-do"
import { accountStateKey, LEGACY_ACCOUNT_STATE_KEY } from "../src/tenancy"
import { agentSettingsName, DEFAULT_AGENT } from "../src/vault"
import { authorizeApiToken } from "../src/worker-routes"

/** The one pre-tenancy Settings scope. */
export const LEGACY_SETTINGS_NAME = "global"
/** The only migration target: the default tenant's default agent. */
export const DEFAULT_AGENT_SETTINGS_NAME = agentSettingsName(DEFAULT_AGENT)
export const SEED_SOURCE_KEY = LEGACY_ACCOUNT_STATE_KEY
export const SEED_TARGET_KEY = accountStateKey(DEFAULT_AGENT)
export const BACKFILL_ROUTE = "/tenancy/backfill"
export const EXPORT_ROUTE = "/tenancy/export"
export const IMPORT_ROUTE = "/tenancy/import"

// ---------------------------------------------------------------------------
// Values and digests
// ---------------------------------------------------------------------------

/** One storage entry in transport form: its key and its JSON-encoded value. */
export type BackfillEntry = [key: string, json: string]

/**
 * JSON is the transport between the two Durable Objects. Refuse a stored value
 * that JSON cannot round-trip instead of silently changing it in the copy.
 */
export function encodeStoredValue(value: unknown, path = "$"): string {
  assertJsonValue(value, path)
  return JSON.stringify(value)
}

function assertJsonValue(value: unknown, path: string): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`stored value at ${path} is not a finite number`)
    return
  }
  if (Array.isArray(value)) return assertJsonArray(value, path)
  if (typeof value === "object") return assertJsonObject(value, path)
  throw new Error(`stored value at ${path} is not JSON (${typeof value})`)
}

function assertJsonArray(value: unknown[], path: string): void {
  for (let index = 0; index < value.length; index += 1) {
    if (!(index in value)) throw new Error(`stored value at ${path} has a hole at index ${index}`)
    assertJsonValue(value[index], `${path}[${index}]`)
  }
}

function assertJsonObject(value: object, path: string): void {
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    const name = (prototype as { constructor?: { name?: string } } | null)?.constructor?.name ?? "unknown"
    throw new Error(`stored value at ${path} is not plain JSON (${name})`)
  }
  for (const [key, item] of Object.entries(value)) assertJsonValue(item, `${path}.${key}`)
}

/** Vault records are ciphertext bound to a workspace id; they move via the vault API. */
export function isVaultKey(key: string): boolean {
  if (key.startsWith("vault:")) return true
  if (!key.startsWith("[")) return false
  try {
    const parsed: unknown = JSON.parse(key)
    return Array.isArray(parsed) && parsed[0] === "vault:"
  } catch {
    return false
  }
}

export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes
  const digest = await crypto.subtle.digest("SHA-256", data)
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Order-independent digest of a set of entries, so a retry can prove equality. */
export async function entriesDigest(entries: readonly BackfillEntry[]): Promise<string> {
  const sorted = [...entries].sort(byKey)
  return sha256Hex(JSON.stringify(sorted))
}

function byKey([a]: BackfillEntry, [b]: BackfillEntry): number {
  return a < b ? -1 : a > b ? 1 : 0
}

// ---------------------------------------------------------------------------
// Storage port
// ---------------------------------------------------------------------------

export interface BackfillListOptions {
  prefix?: string
  limit?: number
  startAfter?: string
}

/** The storage calls a read-only export needs; a transaction satisfies it too. */
export interface BackfillReader {
  list<T = unknown>(options?: BackfillListOptions): Promise<Map<string, T>>
}

export interface BackfillTransaction extends BackfillReader {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
}

/** The Durable Object storage surface the backfill uses, kept free of runtime types. */
export interface BackfillStorage extends BackfillReader {
  get<T = unknown>(key: string): Promise<T | undefined>
  transaction<T>(closure: (transaction: BackfillTransaction) => Promise<T>): Promise<T>
}

const PAGE_SIZE = 1000

/** Every entry, page by page: `list()` is bounded and must not be trusted to return all. */
export async function listAll(reader: BackfillReader): Promise<Map<string, unknown>> {
  const all = new Map<string, unknown>()
  let cursor: string | undefined
  for (;;) {
    const page = await reader.list({ limit: PAGE_SIZE, ...(cursor === undefined ? {} : { startAfter: cursor }) })
    for (const [key, value] of page) all.set(key, value)
    if (page.size < PAGE_SIZE) return all
    cursor = [...page.keys()].at(-1)
  }
}

// ---------------------------------------------------------------------------
// Settings storage
// ---------------------------------------------------------------------------

export interface SettingsExport {
  doName: string
  entries: BackfillEntry[]
  /** Vault records are listed by key only; their values move through the vault routes. */
  vaultKeys: string[]
  digest: string
}

/** Read one Settings scope into a transportable, digested snapshot. */
export async function exportSettingsStorage(reader: BackfillReader, doName: string): Promise<SettingsExport> {
  const stored = await listAll(reader)
  const entries: BackfillEntry[] = []
  const vaultKeys: string[] = []
  for (const [key, value] of stored) {
    if (isVaultKey(key)) vaultKeys.push(key)
    else entries.push([key, encodeStoredValue(value)])
  }
  entries.sort(byKey)
  vaultKeys.sort()
  return { doName, entries, vaultKeys, digest: await entriesDigest(entries) }
}

export interface SettingsImport {
  entries: BackfillEntry[]
  digest: string
}

export interface SettingsBackfillReport {
  apply: boolean
  sourceEntries: number
  /** Entries the target lacks; written only in an apply with no conflicts. */
  copies: string[]
  /** Entries already byte-identical on the target. */
  identical: string[]
  /** Entries the target holds with a different value. Never overwritten. */
  conflicts: string[]
  /** Non-vault entries on the target that the source does not have. */
  targetOnly: string[]
  /** True only after every planned write was read back and matched. */
  verified: boolean
}

interface ImportPlan {
  copies: string[]
  identical: string[]
  conflicts: string[]
  targetOnly: string[]
}

async function planImport(reader: BackfillReader, entries: readonly BackfillEntry[]): Promise<ImportPlan> {
  const target = await listAll(reader)
  const sourceKeys = new Set(entries.map(([key]) => key))
  const plan: ImportPlan = { copies: [], identical: [], conflicts: [], targetOnly: [] }
  for (const [key, json] of entries) {
    if (!target.has(key)) {
      plan.copies.push(key)
      continue
    }
    let stored: string
    try {
      stored = encodeStoredValue(target.get(key))
    } catch {
      plan.conflicts.push(key)
      continue
    }
    ;(stored === json ? plan.identical : plan.conflicts).push(key)
  }
  for (const key of target.keys()) {
    if (!sourceKeys.has(key) && !isVaultKey(key)) plan.targetOnly.push(key)
  }
  plan.targetOnly.sort()
  return plan
}

/**
 * Copy an exported snapshot into the target scope. A target entry that differs
 * is a refusal, not an overwrite; an identical entry is a no-op. With `apply`,
 * the whole copy commits in one transaction and is read back before commit.
 */
export async function importSettingsEntries(
  storage: BackfillStorage,
  payload: SettingsImport,
  options: { apply?: boolean } = {},
): Promise<SettingsBackfillReport> {
  const entries = parseEntries(payload.entries)
  if (!entries) throw new Error("entries must be unique [key, json] pairs")
  if (entries.some(([key]) => isVaultKey(key))) {
    throw new Error("vault records cannot be copied as raw storage; use the vault routes")
  }
  if (payload.digest !== await entriesDigest(entries)) {
    throw new Error("source digest does not match the exported entries")
  }
  const apply = options.apply === true
  const plan = await planImport(storage, entries)
  const report: SettingsBackfillReport = { apply, sourceEntries: entries.length, ...plan, verified: false }
  if (!apply || plan.conflicts.length > 0 || plan.targetOnly.length > 0) return report

  const verified = await storage.transaction(async (transaction) => {
    // Re-plan inside the transaction: a concurrent writer must not be overwritten.
    const current = await planImport(transaction, entries)
    if (current.conflicts.length > 0 || current.targetOnly.length > 0) {
      throw new Error(`target changed during the backfill: ${[...current.conflicts, ...current.targetOnly].join(", ")}`)
    }
    for (const [key, json] of entries) await transaction.put(key, JSON.parse(json) as unknown)
    for (const [key, json] of entries) {
      const readBack = await transaction.get(key)
      if (readBack === undefined || encodeStoredValue(readBack) !== json) {
        throw new Error(`read-back mismatch for ${key}; the transaction was rolled back`)
      }
    }
    return true
  })
  return { ...report, copies: plan.copies, verified }
}

function parseEntries(value: unknown): BackfillEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const seen = new Set<string>()
  const entries: BackfillEntry[] = []
  for (const item of value) {
    if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string" || typeof item[1] !== "string") return undefined
    const [key, json] = item as [string, string]
    if (key.length === 0 || seen.has(key)) return undefined
    try {
      JSON.parse(json)
    } catch {
      return undefined
    }
    seen.add(key)
    entries.push([key, json])
  }
  return entries
}

// ---------------------------------------------------------------------------
// Vault secrets (workspace-bound ciphertext, so they move through the vault)
// ---------------------------------------------------------------------------

export interface SettingsStub {
  fetch(input: string, init?: RequestInit): Promise<Response>
}

export interface SettingsNamespace {
  getByName(name: string): SettingsStub
}

async function settingsJson<T>(stub: SettingsStub, path: string, body?: unknown): Promise<T> {
  const response = await stub.fetch(`https://settings${path}`, body === undefined
    ? {}
    : { method: "POST", body: JSON.stringify(body) })
  if (!response.ok) throw new Error(`settings ${path} failed with ${response.status}`)
  return (await response.json()) as T
}

async function secretKeys(stub: SettingsStub): Promise<string[]> {
  const body = await settingsJson<{ keys?: string[] }>(stub, "/secrets")
  return body.keys ?? []
}

async function readSecret(stub: SettingsStub, key: string): Promise<string | undefined> {
  const body = await settingsJson<{ value?: string | null }>(stub, "/secrets/get", { key })
  return body.value ?? undefined
}

async function writeSecret(stub: SettingsStub, key: string, value: string): Promise<void> {
  await settingsJson(stub, "/secrets/put", { key, value })
}

async function deleteSecret(stub: SettingsStub, key: string): Promise<void> {
  await settingsJson(stub, "/secrets/delete", { key })
}

export interface VaultBackfillReport {
  apply: boolean
  sourceKeys: number
  copies: string[]
  identical: string[]
  conflicts: string[]
  targetOnly: string[]
  verified: boolean
}

/**
 * Re-encrypt every legacy secret into the target agent's vault workspace.
 *
 * The ciphertext is bound to the workspace id, so a storage copy would be
 * unreadable under the new scope. Values are decrypted by the source DO and
 * encrypted by the target DO; they exist in this Worker's memory only for the
 * duration of the call and are never logged or returned.
 */
export async function backfillVaultSecrets(
  source: SettingsStub,
  target: SettingsStub,
  options: { apply?: boolean } = {},
): Promise<VaultBackfillReport> {
  const apply = options.apply === true
  const plan = await planVaultBackfill(source, target)
  const report: VaultBackfillReport = { apply, ...plan, verified: false }
  if (!apply || plan.conflicts.length > 0 || plan.targetOnly.length > 0) return report
  await applyVaultBackfill(source, target, plan.copies)
  return { ...report, verified: true }
}

interface VaultPlan {
  sourceKeys: number
  copies: string[]
  identical: string[]
  conflicts: string[]
  targetOnly: string[]
}

/** An unreadable secret is a conflict named by key, never a silent skip. */
async function readableSecret(stub: SettingsStub, key: string): Promise<string | undefined> {
  try {
    return await readSecret(stub, key)
  } catch {
    return undefined
  }
}

async function planVaultBackfill(source: SettingsStub, target: SettingsStub): Promise<VaultPlan> {
  const sourceKeys = (await secretKeys(source)).sort()
  const remainingTarget = new Set(await secretKeys(target))
  const plan: VaultPlan = { sourceKeys: sourceKeys.length, copies: [], identical: [], conflicts: [], targetOnly: [] }
  for (const key of sourceKeys) {
    const value = await readableSecret(source, key)
    if (value === undefined) plan.conflicts.push(key)
    else if (!remainingTarget.has(key)) plan.copies.push(key)
    else {
      if (await readableSecret(target, key) === value) plan.identical.push(key)
      else plan.conflicts.push(key)
      remainingTarget.delete(key)
    }
  }
  plan.targetOnly = [...remainingTarget].sort()
  return plan
}

async function applyVaultBackfill(source: SettingsStub, target: SettingsStub, copies: readonly string[]): Promise<void> {
  const written: string[] = []
  try {
    for (const key of copies) {
      const value = await readableSecret(source, key)
      if (value === undefined) throw new Error(`source secret ${key} disappeared during the backfill`)
      await writeSecret(target, key, value)
      written.push(key)
    }
    for (const key of copies) {
      const [sourceValue, targetValue] = await Promise.all([readableSecret(source, key), readableSecret(target, key)])
      if (sourceValue === undefined || targetValue !== sourceValue) throw new Error(`read-back mismatch for secret ${key}`)
    }
  } catch (error) {
    // Remove only what this run created; a pre-existing secret is never touched.
    for (const key of written) await deleteSecret(target, key).catch(() => undefined)
    throw error
  }
}

// ---------------------------------------------------------------------------
// Account seed (R2)
// ---------------------------------------------------------------------------

export interface SeedObject {
  arrayBuffer(): Promise<ArrayBuffer>
  httpMetadata?: { contentType?: string }
  customMetadata?: Record<string, string>
}

export interface SeedBucket {
  get(key: string): Promise<SeedObject | null>
  put(key: string, value: ArrayBuffer, options?: {
    httpMetadata?: { contentType?: string }
    customMetadata?: Record<string, string>
  }): Promise<unknown>
  delete(key: string): Promise<void>
}

export interface SeedBackfillReport {
  apply: boolean
  source: "missing" | "present"
  target: "missing" | "identical" | "different"
  sourceSHA256?: string
  targetSHA256?: string
  conflicts: string[]
  copied: boolean
  verified: boolean
}

function seedMetadata(object: SeedObject | null): string {
  if (!object) return ""
  const custom = Object.entries(object.customMetadata ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return JSON.stringify({ contentType: object.httpMetadata?.contentType ?? null, custom })
}

interface SeedInspection {
  source: "missing" | "present"
  target: "missing" | "identical" | "different"
  sourceSHA256?: string
  targetSHA256?: string
  conflicts: string[]
  payload?: ArrayBuffer
  metadata?: {
    httpMetadata?: { contentType?: string }
    customMetadata?: Record<string, string>
  }
}

interface SeedSource {
  payload: ArrayBuffer
  sourceSHA256: string
  metadata: SeedInspection["metadata"]
}

async function inspectSeed(bucket: SeedBucket): Promise<SeedInspection> {
  const source = await bucket.get(SEED_SOURCE_KEY)
  const target = await bucket.get(SEED_TARGET_KEY)
  if (!source) {
    return {
      source: "missing", target: target ? "different" : "missing",
      conflicts: target ? [`target-only:${SEED_TARGET_KEY}`] : [],
    }
  }
  const payload = await source.arrayBuffer()
  const base: SeedSource = {
    payload,
    sourceSHA256: await sha256Hex(new Uint8Array(payload)),
    metadata: {
      ...(source.httpMetadata?.contentType ? { httpMetadata: { contentType: source.httpMetadata.contentType } } : {}),
      ...(source.customMetadata ? { customMetadata: source.customMetadata } : {}),
    },
  }
  if (!target) return { source: "present", target: "missing", ...base, conflicts: [] }
  return compareTargetSeed(source, target, base)
}

async function compareTargetSeed(source: SeedObject, target: SeedObject, base: SeedSource): Promise<SeedInspection> {
  const targetSHA256 = await sha256Hex(new Uint8Array(await target.arrayBuffer()))
  const identical = targetSHA256 === base.sourceSHA256 && seedMetadata(target) === seedMetadata(source)
  return {
    source: "present", target: identical ? "identical" : "different",
    ...base, targetSHA256,
    conflicts: identical ? [] : [`content-mismatch:${SEED_TARGET_KEY}`],
  }
}

/**
 * Copy the provider account snapshot to the default agent's key. Same rules as
 * settings: never overwrite different bytes, treat identical bytes as a no-op,
 * and verify the write before claiming success.
 */
export async function backfillAccountSeed(
  bucket: SeedBucket,
  options: { apply?: boolean } = {},
): Promise<SeedBackfillReport> {
  const apply = options.apply === true
  const { payload, metadata, ...inspection } = await inspectSeed(bucket)
  const report: SeedBackfillReport = { apply, ...inspection, copied: false, verified: false }
  if (!apply || inspection.target !== "missing" || !payload) return report
  await bucket.put(SEED_TARGET_KEY, payload, metadata)
  const written = await bucket.get(SEED_TARGET_KEY)
  const writtenSHA256 = written ? await sha256Hex(new Uint8Array(await written.arrayBuffer())) : undefined
  if (writtenSHA256 !== inspection.sourceSHA256) {
    await bucket.delete(SEED_TARGET_KEY).catch(() => undefined)
    throw new Error("account seed read-back mismatch; the copied object was removed")
  }
  return { ...report, target: "identical", targetSHA256: inspection.sourceSHA256, copied: true, verified: true }
}

// ---------------------------------------------------------------------------
// One run across settings, vault and seed
// ---------------------------------------------------------------------------

export interface TenancyBackfillBindings {
  settings: SettingsNamespace
  checkpoints: SeedBucket
}

export interface TenancyBackfillReport {
  apply: boolean
  /** True when an apply was requested but the plan held conflicts; nothing was written. */
  refused: boolean
  settings: SettingsBackfillReport
  vault: VaultBackfillReport
  seed: SeedBackfillReport
}

function blocked(report: { conflicts: string[]; targetOnly?: string[] }): boolean {
  return report.conflicts.length > 0 || (report.targetOnly?.length ?? 0) > 0
}

/**
 * Plan all three copies first; apply only when the whole plan is clean, so a
 * blocked plan writes nothing. Once applying, each surface is atomic on its
 * own (Settings: one transaction with read-back; vault: compensating deletes;
 * seed: hash-verified and removed on mismatch) - not one cross-surface
 * transaction. A later failure can leave an earlier surface committed; the run
 * is idempotent, so re-running finishes it (identical entries are no-ops and
 * differing entries refuse).
 */
export async function runTenancyBackfill(
  bindings: TenancyBackfillBindings,
  options: { apply?: boolean } = {},
): Promise<TenancyBackfillReport> {
  const apply = options.apply === true
  const source = bindings.settings.getByName(LEGACY_SETTINGS_NAME)
  const target = bindings.settings.getByName(DEFAULT_AGENT_SETTINGS_NAME)
  const exported = await settingsJson<SettingsExport>(source, EXPORT_ROUTE, {})
  const planned = await settingsJson<SettingsBackfillReport>(
    target, IMPORT_ROUTE, { entries: exported.entries, digest: exported.digest, apply: false },
  )
  const vaultPlan = await backfillVaultSecrets(source, target)
  const seedPlan = await backfillAccountSeed(bindings.checkpoints)
  if (!apply || blocked(planned) || blocked(vaultPlan) || blocked(seedPlan)) {
    return { apply, refused: apply, settings: planned, vault: vaultPlan, seed: seedPlan }
  }
  const settings = await settingsJson<SettingsBackfillReport>(
    target, IMPORT_ROUTE, { entries: exported.entries, digest: exported.digest, apply: true },
  )
  const vault = await backfillVaultSecrets(source, target, { apply: true })
  const seed = await backfillAccountSeed(bindings.checkpoints, { apply: true })
  return { apply, refused: false, settings, vault, seed }
}

// ---------------------------------------------------------------------------
// Durable Object routes and the operator entrypoint
// ---------------------------------------------------------------------------

/** Export a Settings scope. Internal route of the temporary cutover build. */
export async function handleSettingsExport(reader: BackfillReader, doName: string): Promise<Response> {
  try {
    return Response.json(await exportSettingsStorage(reader, doName))
  } catch (error) {
    return Response.json({ error: message(error) }, { status: 409 })
  }
}

/** Import a Settings scope. Internal route of the temporary cutover build. */
export async function handleSettingsImport(storage: BackfillStorage, request: Request): Promise<Response> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return Response.json({ error: "valid JSON is required" }, { status: 400 })
  }
  const payload = importPayload(body)
  if (!payload) return Response.json({ error: "entries, a SHA-256 digest and an optional apply flag are required" }, { status: 400 })
  try {
    return Response.json(await importSettingsEntries(storage, payload, { apply: payload.apply }))
  } catch (error) {
    return Response.json({ error: message(error) }, { status: 409 })
  }
}

interface ImportPayload extends SettingsImport {
  apply: boolean
}

function importPayload(value: unknown): ImportPayload | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const body = value as Record<string, unknown>
  const entries = parseEntries(body.entries)
  if (!entries) return undefined
  if (typeof body.digest !== "string" || !/^[a-f0-9]{64}$/.test(body.digest)) return undefined
  if (body.apply !== undefined && typeof body.apply !== "boolean") return undefined
  return { entries, digest: body.digest, apply: body.apply === true }
}

/**
 * The temporary cutover build's Settings class. It extends the shipped one so
 * every ordinary route keeps its exact behaviour, and adds only the two
 * internal storage routes the backfill drives. Those routes are for the
 * quiesced cutover window: the import is one transaction and the export is
 * read-only, so neither can lose a concurrent update.
 */
export class Settings extends BaseSettings {
  override async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (request.method === "POST" && path === EXPORT_ROUTE) {
      return handleSettingsExport(this.ctx.storage, this.ctx.id.name ?? "unnamed")
    }
    if (request.method === "POST" && path === IMPORT_ROUTE) {
      return handleSettingsImport(this.ctx.storage, request)
    }
    return super.fetch(request)
  }
}

async function backfillRoute(request: Request, env: Env): Promise<Response> {
  const denied = authorizeApiToken(request, env)
  if (denied) return denied
  const text = await request.text()
  let body: unknown = {}
  if (text.trim()) {
    try {
      body = JSON.parse(text)
    } catch {
      return Response.json({ error: "body must be valid JSON" }, { status: 400 })
    }
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "body must be a JSON object" }, { status: 400 })
  }
  const apply = (body as Record<string, unknown>).apply
  if (apply !== undefined && typeof apply !== "boolean") {
    return Response.json({ error: "apply must be a boolean" }, { status: 400 })
  }
  try {
    const report = await runTenancyBackfill(
      { settings: env.SETTINGS, checkpoints: env.CHECKPOINTS },
      { apply: apply === true },
    )
    return Response.json(report)
  } catch (error) {
    return Response.json({ error: message(error) }, { status: 500 })
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error"
}

/**
 * Cutover entrypoint: one authenticated backfill route, everything else is the
 * ordinary Worker. Deploy it as a preview, never as the serving version, and
 * remove the session when the receipt is recorded.
 */
export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname !== BACKFILL_ROUTE) return worker.fetch(request, env, ctx)
    if (request.method !== "POST") {
      return Promise.resolve(new Response("method not allowed", { status: 405, headers: { allow: "POST" } }))
    }
    return backfillRoute(request, env)
  },
}