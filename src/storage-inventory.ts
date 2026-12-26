/**
 * R1-8c storage-ownership inventory and backfill.
 *
 * Scans the checkpoint R2 bucket for existing checkpoint, source-checkpoint and
 * tenant seed objects, maps each object to its owning tenant/agent/conversation
 * from key prefixes plus an optional conversation registry / manifest index,
 * and plans or applies quota_storage_objects rows (migrations/0006).
 *
 * The tool never deletes R2 objects or D1 rows, never overwrites an existing
 * row owned by a different tenant/agent, and never attributes unowned,
 * ambiguous, foreign or corrupt objects. Every unknown object is reported with
 * a bounded reason so an operator can adjudicate it explicitly.
 */

import { parseConversationKey, validAgentRef, validTenantID, type AgentRef } from "./tenancy"

export const STORAGE_INVENTORY_SCHEMA_VERSION = 1
const MAX_OBJECT_KEY_LENGTH = 512
const DEFAULT_PAGE_LIMIT = 1000
const LEGACY_SEED_KEY = "account/state.tar.gz"
const SEED_KEY = /^tenants\/([^/]+)\/agents\/([^/]+)\/account\/state\.tar\.gz$/
const LEGACY_WORKSPACE = /^workspaces\/([^/]+)\.tar\.gz$/
const SCOPED_WORKSPACE = /^workspaces\/([^/]+)\/(.+)$/
const CHECKPOINT_PART = /^(?:workspace-\d+\.tar\.gz|state-\d+\.tar\.gz)$/
const SOURCE_PART = /^source-[^/]+\.patch$/

export type StorageObjectKind = "checkpoint" | "source" | "seed"
export type EvidenceSource = "key_prefix" | "registry" | "manifest"
export type ExclusionCategory = "unowned" | "ambiguous" | "foreign" | "corrupt"

export interface InventoryAgent {
  id: string
  tenantID: string
}

export interface StorageOwnershipRow {
  objectKey: string
  tenantID: string
  agentID: string
  bytes: number
  updatedAt: number
}

export interface StorageOwnershipChange {
  objectKey: string
  tenantID: string
  agentID: string
  bytes: number
  updatedAt: number
}

export interface InventoryBucketObject {
  key: string
  size: number
  etag?: string
  customMetadata?: Record<string, string>
}

export interface InventoryBucketPage {
  objects: readonly InventoryBucketObject[]
  truncated: boolean
  cursor?: string
}

export interface InventoryBucket {
  list(options?: { limit?: number; cursor?: string; prefix?: string }): Promise<InventoryBucketPage>
}

export interface StorageInventoryDatabase {
  listAgents(): Promise<readonly InventoryAgent[]>
  listStorageRows(): Promise<readonly StorageOwnershipRow[]>
  /** Must apply every change atomically (all or none) and never delete rows. */
  applyStorageChanges(changes: readonly StorageOwnershipChange[]): Promise<void>
}

export interface OwnershipClaim {
  tenantID: string
  agentID: string
}

export type OwnershipHintValue = OwnershipClaim | readonly OwnershipClaim[]
export interface InventoryOwnershipHints {
  /** Keyed by conversation id (or exported conversation key) from the registry. */
  conversationOwners?: Record<string, OwnershipHintValue>
  /** Keyed by full R2 object key from checkpoint/seed manifests. */
  manifests?: Record<string, OwnershipHintValue>
}

export interface StorageInventoryInput {
  bucket: InventoryBucket
  database: StorageInventoryDatabase
  hints?: InventoryOwnershipHints
  apply?: boolean
  now?: number
  pageLimit?: number
}

export interface StorageOwnershipPlan {
  objectKey: string
  kind: StorageObjectKind
  conversationID?: string
  tenantID: string
  agentID: string
  bytes: number
  action: "insert" | "update" | "unchanged"
  evidence: EvidenceSource[]
  previous?: { tenantID: string; agentID: string; bytes: number }
}

export interface OwnershipConflict {
  objectKey: string
  kind: StorageObjectKind
  conversationID?: string
  tenantID: string
  agentID: string
  bytes: number
  existing: StorageOwnershipRow
  reason: "existing_owner_mismatch"
}

export interface ExcludedStorageObject {
  objectKey: string
  kind?: StorageObjectKind
  conversationID?: string
  size?: number
  reason: string
  candidates?: Array<{ tenantID: string; agentID: string; sources: EvidenceSource[] }>
}

export interface StorageOwnerTotal {
  tenantID: string
  agentID: string
  objects: number
  bytes: number
}

export interface StorageInventoryReport {
  schemaVersion: typeof STORAGE_INVENTORY_SCHEMA_VERSION
  mode: "dry-run" | "apply"
  generatedAt: number
  scanned: { pages: number; objects: number; agents: number; existingRows: number }
  planned: { inserts: StorageOwnershipPlan[]; updates: StorageOwnershipPlan[] }
  unchanged: StorageOwnershipPlan[]
  conflicts: OwnershipConflict[]
  excluded: Record<ExclusionCategory, ExcludedStorageObject[]>
  orphanedRows: StorageOwnershipRow[]
  ownerTotals: StorageOwnerTotal[]
  summary: {
    known: number
    inserts: number
    updates: number
    unchanged: number
    conflicts: number
    unowned: number
    ambiguous: number
    foreign: number
    corrupt: number
    orphanedRows: number
  }
  apply: {
    requested: boolean
    committed: boolean
    written: number
    verified: boolean
    error?: string
  }
}

type ParsedStorageKey =
  | { ok: true; kind: StorageObjectKind; conversationID?: string; owner?: AgentRef; legacySeed?: boolean }
  | { ok: false; category: "foreign" | "corrupt"; reason: string }

interface OwnerClaim {
  agent: AgentRef
  source: EvidenceSource
}

interface ScanState {
  pages: number
  objects: number
  valid: Map<string, InventoryBucketObject>
  corrupt: Map<string, ExcludedStorageObject>
  invalidKeys: ExcludedStorageObject[]
}

function parseSeedKey(key: string): ParsedStorageKey | undefined {
  if (key === LEGACY_SEED_KEY) return { ok: true, kind: "seed", legacySeed: true }
  if (!key.startsWith("tenants/")) return undefined
  const match = SEED_KEY.exec(key)
  if (!match) return { ok: false, category: "foreign", reason: "unsupported_key_layout" }
  const tenantID = match[1]
  const agentID = match[2]
  if (!tenantID || !agentID || !validTenantID(tenantID) || !validAgentRef({ tenantID, agentID })) {
    return { ok: false, category: "corrupt", reason: "invalid_owner_id" }
  }
  return { ok: true, kind: "seed", owner: { tenantID, agentID } }
}

function parseWorkspaceKey(key: string): ParsedStorageKey | undefined {
  if (!key.startsWith("workspaces/")) return undefined
  const legacy = LEGACY_WORKSPACE.exec(key)
  if (legacy?.[1]) return { ok: true, kind: "checkpoint", conversationID: legacy[1] }
  const scoped = SCOPED_WORKSPACE.exec(key)
  const conversationID = scoped?.[1]
  const name = scoped?.[2]
  if (!conversationID || !name) return { ok: false, category: "foreign", reason: "unsupported_key_layout" }
  if (CHECKPOINT_PART.test(name)) return { ok: true, kind: "checkpoint", conversationID }
  if (SOURCE_PART.test(name)) return { ok: true, kind: "source", conversationID }
  return { ok: false, category: "foreign", reason: "out_of_scope_workspace_object" }
}

function parseStorageKey(key: string): ParsedStorageKey {
  return parseSeedKey(key) ?? parseWorkspaceKey(key) ?? { ok: false, category: "foreign", reason: "unsupported_key_layout" }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function parseClaim(value: unknown): AgentRef | undefined {
  if (!isRecord(value)) return undefined
  const { tenantID, agentID } = value
  if (typeof tenantID !== "string" || typeof agentID !== "string") return undefined
  const agent = { tenantID, agentID }
  return validAgentRef(agent) ? agent : undefined
}

interface HintClaims {
  claims: AgentRef[]
  invalid: boolean
}

function readHintClaims(hints: Record<string, OwnershipHintValue> | undefined, key: string): HintClaims | undefined {
  if (!hints || !Object.hasOwn(hints, key)) return undefined
  const value = hints[key]
  const list = Array.isArray(value) ? value : [value]
  if (list.length === 0) return { claims: [], invalid: true }
  const claims: AgentRef[] = []
  for (const item of list) {
    const claim = parseClaim(item)
    if (!claim) return { claims: [], invalid: true }
    claims.push(claim)
  }
  return { claims, invalid: false }
}

function appendHintClaims(
  target: OwnerClaim[],
  hints: Record<string, OwnershipHintValue> | undefined,
  key: string,
  source: EvidenceSource,
): boolean {
  const hint = readHintClaims(hints, key)
  if (hint?.invalid) return false
  for (const agent of hint?.claims ?? []) target.push({ agent, source })
  return true
}

function addHintClaims(
  target: OwnerClaim[],
  hints: InventoryOwnershipHints,
  keys: { registryKey?: string; manifestKey: string },
): boolean {
  const registryOk = keys.registryKey === undefined
    || appendHintClaims(target, hints.conversationOwners, keys.registryKey, "registry")
  if (!registryOk) return false
  return appendHintClaims(target, hints.manifests, keys.manifestKey, "manifest")
}

function collectClaims(parsed: Extract<ParsedStorageKey, { ok: true }>, objectKey: string, hints: InventoryOwnershipHints) {
  const raw: OwnerClaim[] = []
  if (parsed.owner) raw.push({ agent: parsed.owner, source: "key_prefix" })
  else if (parsed.conversationID) {
    const prefixAgent = parseConversationKey(parsed.conversationID)
    if (prefixAgent) raw.push({ agent: prefixAgent, source: "key_prefix" })
  }
  const validHints = addHintClaims(raw, hints, {
    ...(parsed.conversationID === undefined ? {} : { registryKey: parsed.conversationID }),
    manifestKey: objectKey,
  })
  return { raw, validHints }
}

interface OwnerCandidate {
  tenantID: string
  agentID: string
  sources: EvidenceSource[]
}

function mergeClaims(raw: readonly OwnerClaim[]): OwnerCandidate[] {
  const grouped = new Map<string, { agent: AgentRef; sources: Set<EvidenceSource> }>()
  for (const claim of raw) {
    const key = `${claim.agent.tenantID}:${claim.agent.agentID}`
    const existing = grouped.get(key) ?? { agent: claim.agent, sources: new Set<EvidenceSource>() }
    existing.sources.add(claim.source)
    grouped.set(key, existing)
  }
  return [...grouped.values()]
    .map(({ agent, sources }) => ({
      tenantID: agent.tenantID,
      agentID: agent.agentID,
      sources: [...sources].sort(),
    }))
    .sort((left, right) => `${left.tenantID}:${left.agentID}`.localeCompare(`${right.tenantID}:${right.agentID}`))
}

function baseExcluded(
  object: { key: string; size?: number },
  parsed: ParsedStorageKey | undefined,
  reason: string,
): ExcludedStorageObject {
  return {
    objectKey: object.key,
    ...(parsed?.ok ? { kind: parsed.kind } : {}),
    ...(parsed?.ok && parsed.conversationID !== undefined ? { conversationID: parsed.conversationID } : {}),
    ...(object.size === undefined ? {} : { size: object.size }),
    reason,
  }
}

function validateObjectMeta(object: InventoryBucketObject): ExcludedStorageObject | undefined {
  if (typeof object.key !== "string" || object.key.length === 0) {
    return { objectKey: typeof object.key === "string" ? object.key : "", reason: "invalid_object_key" }
  }
  if (object.key.length > MAX_OBJECT_KEY_LENGTH || object.key.includes("\u0000")) {
    return { objectKey: object.key, reason: "invalid_object_key" }
  }
  if (typeof object.size !== "number" || !Number.isSafeInteger(object.size) || object.size < 0) {
    return { objectKey: object.key, size: object.size, reason: "invalid_size" }
  }
  if (object.size === 0) return { objectKey: object.key, size: object.size, reason: "empty_object" }
  return undefined
}

type ResolvedOwner =
  | { kind: "ready"; owner: AgentRef; evidence: EvidenceSource[] }
  | { kind: "ambiguous"; candidates: OwnerCandidate[] }
  | { kind: "unowned" }
  | { kind: "foreign"; reason: string; candidates?: OwnerCandidate[] }
  | { kind: "corrupt"; reason: string }

function resolveOwner(
  parsed: Extract<ParsedStorageKey, { ok: true }>,
  objectKey: string,
  hints: InventoryOwnershipHints,
  agents: ReadonlyMap<string, AgentRef>,
): ResolvedOwner {
  const { raw, validHints } = collectClaims(parsed, objectKey, hints)
  if (!validHints) return { kind: "corrupt", reason: "invalid_ownership_hint" }
  const candidates = mergeClaims(raw)
  if (candidates.length === 0) return { kind: "unowned" }
  if (candidates.length > 1) return { kind: "ambiguous", candidates }
  const candidate = candidates[0]
  if (!candidate) return { kind: "unowned" }
  const owner = { tenantID: candidate.tenantID, agentID: candidate.agentID }
  const registered = agents.get(candidate.agentID)
  if (!registered || registered.tenantID !== candidate.tenantID) {
    return { kind: "foreign", reason: "agent_not_registered", candidates }
  }
  return { kind: "ready", owner, evidence: candidate.sources }
}

type Evaluation =
  | { category: "planned"; plan: StorageOwnershipPlan; change: StorageOwnershipChange }
  | { category: "unchanged"; plan: StorageOwnershipPlan }
  | { category: "conflict"; conflict: OwnershipConflict }
  | { category: "excluded"; bucket: ExclusionCategory; entry: ExcludedStorageObject }

interface PlanContext {
  agents: ReadonlyMap<string, AgentRef>
  existing: ReadonlyMap<string, StorageOwnershipRow>
  hints: InventoryOwnershipHints
  updatedAt: number
}

function existingToConflict(plan: StorageOwnershipPlan, existing: StorageOwnershipRow): OwnershipConflict {
  return {
    objectKey: plan.objectKey,
    kind: plan.kind,
    ...(plan.conversationID === undefined ? {} : { conversationID: plan.conversationID }),
    tenantID: plan.tenantID,
    agentID: plan.agentID,
    bytes: plan.bytes,
    existing,
    reason: "existing_owner_mismatch",
  }
}

function evaluateOwnedObject(
  ctx: PlanContext,
  parsed: Extract<ParsedStorageKey, { ok: true }>,
  object: InventoryBucketObject,
  resolved: Extract<ResolvedOwner, { kind: "ready" }>,
): Evaluation {
  const existing = ctx.existing.get(object.key)
  const base: StorageOwnershipPlan = {
    objectKey: object.key,
    kind: parsed.kind,
    ...(parsed.conversationID === undefined ? {} : { conversationID: parsed.conversationID }),
    tenantID: resolved.owner.tenantID,
    agentID: resolved.owner.agentID,
    bytes: object.size,
    action: "insert",
    evidence: resolved.evidence,
  }
  if (!existing) {
    return {
      category: "planned",
      plan: base,
      change: {
        objectKey: object.key,
        tenantID: base.tenantID,
        agentID: base.agentID,
        bytes: object.size,
        updatedAt: ctx.updatedAt,
      },
    }
  }
  if (existing.tenantID !== base.tenantID || existing.agentID !== base.agentID) {
    return { category: "conflict", conflict: existingToConflict(base, existing) }
  }
  const previous = { tenantID: existing.tenantID, agentID: existing.agentID, bytes: existing.bytes }
  if (existing.bytes === object.size) return { category: "unchanged", plan: { ...base, action: "unchanged", previous } }
  const plan: StorageOwnershipPlan = { ...base, action: "update", previous }
  return {
    category: "planned",
    plan,
    change: { objectKey: object.key, tenantID: base.tenantID, agentID: base.agentID, bytes: object.size, updatedAt: ctx.updatedAt },
  }
}

function evaluateExcluded(
  parsed: ParsedStorageKey,
  object: InventoryBucketObject,
  resolved: Exclude<ResolvedOwner, { kind: "ready" }>,
): Evaluation {
  if (resolved.kind === "ambiguous") {
    return {
      category: "excluded",
      bucket: "ambiguous",
      entry: { ...baseExcluded(object, parsed, "conflicting_ownership_evidence"), candidates: resolved.candidates },
    }
  }
  if (resolved.kind === "unowned") {
    return { category: "excluded", bucket: "unowned", entry: baseExcluded(object, parsed, "no_ownership_evidence") }
  }
  if (resolved.kind === "foreign") {
    return {
      category: "excluded",
      bucket: "foreign",
      entry: {
        ...baseExcluded(object, parsed, resolved.reason),
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      },
    }
  }
  return { category: "excluded", bucket: "corrupt", entry: baseExcluded(object, parsed, resolved.reason) }
}

function evaluateObject(ctx: PlanContext, object: InventoryBucketObject): Evaluation {
  const invalid = validateObjectMeta(object)
  if (invalid) return { category: "excluded", bucket: "corrupt", entry: invalid }
  const parsed = parseStorageKey(object.key)
  if (!parsed.ok) return { category: "excluded", bucket: parsed.category, entry: baseExcluded(object, parsed, parsed.reason) }
  const resolved = resolveOwner(parsed, object.key, ctx.hints, ctx.agents)
  if (resolved.kind === "ready") return evaluateOwnedObject(ctx, parsed, object, resolved)
  return evaluateExcluded(parsed, object, resolved)
}

function recordPage(state: ScanState, objects: readonly InventoryBucketObject[]): void {
  for (const object of objects) {
    state.objects += 1
    if (!isRecord(object) || typeof object.key !== "string" || object.key.length === 0) {
      state.invalidKeys.push({ objectKey: isRecord(object) && typeof object.key === "string" ? object.key : "", reason: "invalid_object_key" })
      continue
    }
    const key = object.key
    if (state.corrupt.has(key)) continue
    const existing = state.valid.get(key)
    if (!existing) {
      state.valid.set(key, object)
      continue
    }
    if (existing.size !== object.size) {
      state.valid.delete(key)
      state.corrupt.set(key, { objectKey: key, size: existing.size, reason: "duplicate_conflicting_size" })
    }
  }
}

async function scanNextPage(input: {
  bucket: InventoryBucket
  pageLimit: number
  cursor?: string
  seenCursors: ReadonlySet<string>
  state: ScanState
}): Promise<ScanState> {
  const page = await input.bucket.list({
    limit: input.pageLimit,
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  })
  input.state.pages += 1
  recordPage(input.state, page.objects)
  if (!page.truncated) return input.state
  if (!page.cursor || input.seenCursors.has(page.cursor)) {
    throw new Error("R2 listing did not advance cursor; refusing to continue")
  }
  const seen = new Set(input.seenCursors)
  seen.add(page.cursor)
  return scanNextPage({
    bucket: input.bucket, pageLimit: input.pageLimit, cursor: page.cursor, seenCursors: seen, state: input.state,
  })
}

async function scanBucket(bucket: InventoryBucket, pageLimit: number): Promise<ScanState> {
  return scanNextPage({
    bucket,
    pageLimit,
    seenCursors: new Set(),
    state: { pages: 0, objects: 0, valid: new Map(), corrupt: new Map(), invalidKeys: [] },
  })
}

function recordEvaluation(evaluation: Evaluation, buckets: EvaluationBuckets): void {
  if (evaluation.category === "planned") {
    if (evaluation.plan.action === "insert") buckets.inserts.push(evaluation.plan)
    else buckets.updates.push(evaluation.plan)
    buckets.changes.push(evaluation.change)
    return
  }
  if (evaluation.category === "unchanged") buckets.unchanged.push(evaluation.plan)
  else if (evaluation.category === "conflict") buckets.conflicts.push(evaluation.conflict)
  else buckets.excluded[evaluation.bucket].push(evaluation.entry)
}

interface EvaluationBuckets {
  inserts: StorageOwnershipPlan[]
  updates: StorageOwnershipPlan[]
  unchanged: StorageOwnershipPlan[]
  changes: StorageOwnershipChange[]
  conflicts: OwnershipConflict[]
  excluded: Record<ExclusionCategory, ExcludedStorageObject[]>
}

function emptyBuckets(): EvaluationBuckets {
  return {
    inserts: [], updates: [], unchanged: [], changes: [], conflicts: [],
    excluded: { unowned: [], ambiguous: [], foreign: [], corrupt: [] },
  }
}

function byObjectKey<T extends { objectKey: string }>(left: T, right: T): number {
  return left.objectKey.localeCompare(right.objectKey)
}

function sortBuckets(buckets: EvaluationBuckets): void {
  buckets.inserts.sort(byObjectKey)
  buckets.updates.sort(byObjectKey)
  buckets.unchanged.sort(byObjectKey)
  buckets.conflicts.sort(byObjectKey)
  for (const list of Object.values(buckets.excluded)) list.sort(byObjectKey)
}

function ownerTotals(plans: readonly StorageOwnershipPlan[]): StorageOwnerTotal[] {
  const totals = new Map<string, StorageOwnerTotal>()
  for (const plan of plans) {
    const key = `${plan.tenantID}:${plan.agentID}`
    const current = totals.get(key) ?? { tenantID: plan.tenantID, agentID: plan.agentID, objects: 0, bytes: 0 }
    current.objects += 1
    current.bytes += plan.bytes
    totals.set(key, current)
  }
  return [...totals.values()].sort((left, right) => `${left.tenantID}:${left.agentID}`.localeCompare(`${right.tenantID}:${right.agentID}`))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function verifyApplied(rows: readonly StorageOwnershipRow[], changes: readonly StorageOwnershipChange[]): string | undefined {
  const byKey = new Map(rows.map(row => [row.objectKey, row]))
  for (const change of changes) {
    const row = byKey.get(change.objectKey)
    if (!row || row.tenantID !== change.tenantID || row.agentID !== change.agentID || row.bytes !== change.bytes) {
      return change.objectKey
    }
  }
  return undefined
}

async function applyChanges(input: {
  database: StorageInventoryDatabase
  changes: readonly StorageOwnershipChange[]
  report: StorageInventoryReport
}): Promise<StorageInventoryReport> {
  const { database, changes, report } = input
  if (!report.apply.requested) return report
  if (changes.length === 0) return { ...report, apply: { requested: true, committed: true, written: 0, verified: true } }
  try {
    await database.applyStorageChanges(changes)
  } catch (error) {
    return {
      ...report,
      apply: { requested: true, committed: false, written: 0, verified: false, error: errorMessage(error) },
    }
  }
  try {
    const rows = await database.listStorageRows()
    const mismatch = verifyApplied(rows, changes)
    if (mismatch) {
      return {
        ...report,
        apply: { requested: true, committed: true, written: changes.length, verified: false, error: `read-back mismatch for ${mismatch}` },
      }
    }
    return { ...report, apply: { requested: true, committed: true, written: changes.length, verified: true } }
  } catch (error) {
    return {
      ...report,
      apply: { requested: true, committed: true, written: changes.length, verified: false, error: errorMessage(error) },
    }
  }
}

function buildReport(input: {
  apply: boolean
  now: number
  scan: ScanState
  agents: number
  existingRows: readonly StorageOwnershipRow[]
  buckets: EvaluationBuckets
}): StorageInventoryReport {
  const { apply, now, scan, agents, existingRows, buckets } = input
  const knownPlans = [...buckets.inserts, ...buckets.updates, ...buckets.unchanged]
  const scannedKeys = new Set([...scan.valid.keys(), ...scan.corrupt.keys(), ...scan.invalidKeys.map(entry => entry.objectKey)])
  const orphanedRows = existingRows.filter(row => !scannedKeys.has(row.objectKey)).sort(byObjectKey)
  const known = knownPlans.length
  return {
    schemaVersion: STORAGE_INVENTORY_SCHEMA_VERSION,
    mode: apply ? "apply" : "dry-run",
    generatedAt: now,
    scanned: { pages: scan.pages, objects: scan.objects, agents, existingRows: existingRows.length },
    planned: { inserts: buckets.inserts, updates: buckets.updates },
    unchanged: buckets.unchanged,
    conflicts: buckets.conflicts,
    excluded: buckets.excluded,
    orphanedRows,
    ownerTotals: ownerTotals(knownPlans),
    summary: {
      known,
      inserts: buckets.inserts.length,
      updates: buckets.updates.length,
      unchanged: buckets.unchanged.length,
      conflicts: buckets.conflicts.length,
      unowned: buckets.excluded.unowned.length,
      ambiguous: buckets.excluded.ambiguous.length,
      foreign: buckets.excluded.foreign.length,
      corrupt: buckets.excluded.corrupt.length,
      orphanedRows: orphanedRows.length,
    },
    apply: { requested: apply, committed: false, written: 0, verified: false },
  }
}

function readAgents(rows: readonly InventoryAgent[]): Map<string, AgentRef> {
  const agents = new Map<string, AgentRef>()
  for (const row of rows) {
    if (typeof row.id !== "string" || typeof row.tenantID !== "string") continue
    const agent = { tenantID: row.tenantID, agentID: row.id }
    if (validAgentRef(agent)) agents.set(agent.agentID, agent)
  }
  return agents
}

function parseRunOptions(input: StorageInventoryInput): { now: number; pageLimit: number; apply: boolean } {
  const now = input.now ?? Date.now()
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("now must be a non-negative safe integer")
  const pageLimit = input.pageLimit ?? DEFAULT_PAGE_LIMIT
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1) throw new Error("pageLimit must be a positive safe integer")
  return { now, pageLimit, apply: input.apply === true }
}

function planBuckets(scan: ScanState, ctx: PlanContext): EvaluationBuckets {
  const buckets = emptyBuckets()
  buckets.excluded.corrupt.push(...scan.invalidKeys, ...scan.corrupt.values())
  for (const object of scan.valid.values()) recordEvaluation(evaluateObject(ctx, object), buckets)
  sortBuckets(buckets)
  return buckets
}

/** Build the ownership plan, and only apply it when requested and the scan was complete. */
export async function runStorageInventory(input: StorageInventoryInput): Promise<StorageInventoryReport> {
  const { now, pageLimit, apply } = parseRunOptions(input)
  const [agentRows, existingRows, scan] = await Promise.all([
    input.database.listAgents(),
    input.database.listStorageRows(),
    scanBucket(input.bucket, pageLimit),
  ])
  const agents = readAgents(agentRows)
  const existing = new Map(existingRows.map(row => [row.objectKey, row]))
  const ctx: PlanContext = { agents, existing, hints: input.hints ?? {}, updatedAt: now }
  const buckets = planBuckets(scan, ctx)
  const report = buildReport({ apply, now, scan, agents: agents.size, existingRows, buckets })
  return applyChanges({ database: input.database, changes: buckets.changes, report })
}

/** Adapter from the Worker D1 binding to the inventory database port. */
export const QUOTA_STORAGE_UPSERT_SQL = `INSERT INTO quota_storage_objects (object_key, tenant_id, agent_id, bytes, updated_at)
VALUES (?1, ?2, ?3, ?4, ?5)
ON CONFLICT(object_key) DO UPDATE SET
  bytes = excluded.bytes,
  updated_at = excluded.updated_at
WHERE quota_storage_objects.tenant_id = excluded.tenant_id
  AND quota_storage_objects.agent_id = excluded.agent_id`

export interface D1InventoryStatement {
  bind(...values: unknown[]): D1InventoryStatement
  all<T = unknown>(): Promise<{ results: T[] }>
}

export interface D1InventoryDatabase {
  prepare(query: string): D1InventoryStatement
  batch(statements: D1InventoryStatement[]): Promise<unknown>
}

export function d1StorageInventoryDatabase(database: D1InventoryDatabase): StorageInventoryDatabase {
  return {
    async listAgents() {
      const { results } = await database.prepare("SELECT id, tenant_id AS tenantID FROM agents ORDER BY id")
        .bind().all<InventoryAgent>()
      return results
    },
    async listStorageRows() {
      const { results } = await database.prepare(
        "SELECT object_key AS objectKey, tenant_id AS tenantID, agent_id AS agentID, bytes, updated_at AS updatedAt FROM quota_storage_objects ORDER BY object_key",
      ).bind().all<StorageOwnershipRow>()
      return results
    },
    async applyStorageChanges(changes) {
      if (changes.length === 0) return
      const statements = changes.map(change => database.prepare(QUOTA_STORAGE_UPSERT_SQL).bind(
        change.objectKey, change.tenantID, change.agentID, change.bytes, change.updatedAt,
      ))
      await database.batch(statements)
    },
  }
}
