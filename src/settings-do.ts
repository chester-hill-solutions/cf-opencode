import { resultLedgerPath, resultLedgerRoute } from "./provider-channel/repository-result-ledger"
import { objectiveStore } from "./objective-store"
import { recentIndexPrefix, recentIndexRoute, updateCandidates } from "./recent-request-index"
import { providerAlarm, providerSettingsRoute } from "./provider-channel/jobs"
import { DurableObject } from "cloudflare:workers"
import { defaultSettings, MAX_PERMISSION_PATTERNS, normalizeSettings, validateSettings, type HarnessSettings, type OnboardingState } from "./settings"
import { settingsAgent, settingsVaultWorkspace } from "./vault"
import { updateInternetBounds } from "./agent-internet-route"
import { withAgentBounds, withOperatorBounds } from "./agent-policy"
import { automationSources, pruneRecentConversations } from "./automation-index"
import { conversationRegistry } from "./conversation-registry"
import { providerStoreRoute } from "./agent-provider-store"
import { agentNameQuota } from "./agent-name-suggestion"
import { githubBrokerPrefix } from "./agent-github"
import { githubBroker } from "./agent-github-broker"
import { agentAccessStore } from "./agent-access-store"
import { agentPreferencesRoute } from "./agent-preferences-route"
import { vaultKeysResponse, vaultOrErrorResponse } from "./vault-access"
import { prepareVaultRecords } from "./vault-records"
import { credentialUse, readNamedSecret } from "./settings-credentials"
import {
  isStoredUsageDate as validStoredDate,
  legacyUsageReservationOwner as legacyReservationOwner,
  positiveUsageAmount as finiteAmount,
  reservationRetirementKey as retiredReservationKey,
  usageHasPositiveAmounts as hasPositiveUsage,
  SETTINGS_USAGE_RETENTION_DAYS as RETENTION_DAYS,
  settingsReservationStorage,
  settingsReservationTransaction,
  type ReservationRetirement,
} from "./settings-reservations"
import {
  sha256Hex as sha256,
  usageCutoverReceiptKey as usageCutoverKey,
  validUsageDate,
  handleSettingsAccountingRequest,
  readUsageCutoverSnapshot,
  type OperatorCoverage,
  type UsageAmounts,
  type UsageCutoverReceipt,
  type UsageCutoverRow,
  type UsageHoldRecord as ReservationHold,
  type UsageOpeningBalance,
  type UsageRow, type UsageSource,
} from "./settings-usage-ledger"
import { memoryRoute } from "./memory"
import { canaryThreadRoute } from "./slack-thread-ownership"
import { drainSlackIntake, handleSlackIntake, SLACK_INTAKE_PATH } from "./slack-intake"
import { evaluateAlerts } from "./alerts"
import { WorkspaceCredentialVault, type WorkspaceCredentialOwner } from "./workspace-credential-vault"
import { decideContainerLease } from "./leases"
import type { Env } from "./env"
import { parseCheckCollectorOwner, sameCheckCollectorOwner, type CheckCollectorOwner } from "./workspace-check-collector"
import type { VaultKeyValueStorage } from "@chester-hill-solutions/vault/core"
import { authBindingRouteOrDefault } from "./auth-session"
import {
  operatorCoverageKey,
  hashOperatorQuiescence,
  operatorOwnerKey,
  operatorReceiptKey,
  operatorReconciliationDigest,
  parseOperatorReconciliationProposal, type OperatorReconciliationProposal,
  type OperatorReconciliationReceipt, type OperatorReconciliationSource,
} from "./operator-reconciliation"

const OAUTH_STATE_TTL_MS = 10 * 60_000 // Lifetime of a GitHub OAuth state value.
const LEASE_TTL_MS = 10 * 60_000 // Container lease duration without a heartbeat.
const LEASE_PREFIX = "lease:"
const agentRoutes = new Map([["/agent-internet", updateInternetBounds], ["/agent-providers", providerStoreRoute], ["/agent-name-quota", agentNameQuota], ["/agent-objectives", objectiveStore], [resultLedgerPath, resultLedgerRoute]])
const DAY_PREFIXES = ["metric:", "alert:", "alertMark:", "usage:"] // Pruned by retention day.

export class Settings extends DurableObject<Env> {
  async readSlackWorkspaceCredential(owner: WorkspaceCredentialOwner, workspace: string) {
    return new WorkspaceCredentialVault(this.env, this.ctx).read(owner, workspace)
  }

  async rememberSlackWorkspaceCredential(owner: WorkspaceCredentialOwner, workspace: string, key: string, verifiedAt: number) {
    return new WorkspaceCredentialVault(this.env, this.ctx).remember(owner, workspace, key, verifiedAt)
  }

  /** Serialize read-modify-write routes, including key edits, leases and OAuth consumption. */
  private tail: Promise<unknown> = Promise.resolve()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    // Convert pre-package-swap records, then fail closed on anything unreadable.
    ctx.blockConcurrencyWhile(() => prepareVaultRecords(ctx.storage))
  }

  async fetch(request: Request): Promise<Response> {
    if (this.ctx.id.name?.startsWith(recentIndexPrefix)) return recentIndexRoute(request, this.ctx)
    if (this.ctx.id.name?.startsWith(githubBrokerPrefix)) return githubBroker(request, this.ctx, this.env)
    if (new URL(request.url).pathname === SLACK_INTAKE_PATH) return handleSlackIntake(request, this.ctx.storage)
    const run = this.tail.then(() => new URL(request.url).pathname === "/credentials/use" && request.method === "POST"
      ? credentialUse(request, this.vaultOrError(), settingsVaultWorkspace(this.ctx.id.name), this.ctx)
      : providerSettingsRoute(request, this.ctx, this.env) ?? this.handle(request))
    this.tail = run.then(() => undefined, () => undefined)
    return run
  }

  override async alarm(): Promise<void> {
    if (this.ctx.id.name?.startsWith(recentIndexPrefix)) return updateCandidates(this.ctx.storage)
    if (!await providerAlarm(this.ctx.storage, this.env)) await drainSlackIntake(this.ctx.storage, this.env)
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const accountingResponse = await handleSettingsAccountingRequest(request, settingsReservationStorage(this.ctx.storage), this.env)
    if (accountingResponse) return accountingResponse
    if (url.pathname === "/slack/canary-thread" && request.method === "POST") return canaryThreadRoute(this.ctx.storage, request)
    if (url.pathname === "/check-conversations" && request.method === "GET") {
      const cursor = url.searchParams.get("cursor") ?? ""
      if (cursor && !/^[A-Za-z0-9:.\\_-]{1,256}$/.test(cursor)) return Response.json({ error: "invalid cursor" }, { status: 400 })
      const rows = await this.ctx.storage.list<{ key: string }>({ prefix: "conversation:", limit: 10,
        ...(cursor ? { startAfter: `conversation:${cursor}` } : {}) })
      const conversations = [...rows.values()]
      return Response.json({ conversations, nextCursor: rows.size === 10 ? conversations.at(-1)!.key : null })
    }
    if (url.pathname === "/check-collector-owner" && request.method === "GET") {
      return Response.json({ owner: await this.ctx.storage.get("checkCollectorOwner") ?? null })
    }
    if ((url.pathname === "/check-collector-owner/acquire" || url.pathname === "/check-collector-owner/release") && request.method === "POST") {
      let candidate: CheckCollectorOwner
      try { candidate = parseCheckCollectorOwner(await request.json()) } catch { return Response.json({ error: "invalid owner" }, { status: 400 }) }
      const owner = await this.ctx.storage.get<CheckCollectorOwner>("checkCollectorOwner")
      if (url.pathname.endsWith("/acquire")) {
        if (owner && !sameCheckCollectorOwner(owner, candidate)) return Response.json({ error: "collector owner unresolved" }, { status: 409 })
        if (!owner) await this.ctx.storage.put("checkCollectorOwner", candidate)
        return Response.json({ owner: owner ?? candidate })
      }
      // An old completion can never release another attempt's slot.
      if (owner && sameCheckCollectorOwner(owner, candidate)) await this.ctx.storage.delete("checkCollectorOwner")
      return Response.json({ ok: true })
    }
    if (url.pathname.startsWith("/agent-access/")) return agentAccessStore(request, this.ctx, this.env)
    const agentRoute = agentRoutes.get(url.pathname)
    if (agentRoute) return agentRoute(request, this.ctx, await this.current())
    if (url.pathname === "/get") return Response.json(await this.current())
    if (url.pathname === "/preferences") return agentPreferencesRoute(request, this.ctx.id.name, await this.current(), next => this.ctx.storage.put("settings", next))
    if (`${request.method} ${url.pathname}` === "POST /put") return this.putSettings(request)
    if (url.pathname === "/onboarding" && request.method === "POST") {
      return this.patchOnboarding((await request.json()) as Partial<OnboardingState>)
    }

    // Internal service route only: no public Worker route forwards here.
    if (url.pathname === "/usage/cutover" && request.method === "POST") {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return Response.json({ error: "valid JSON is required" }, { status: 400 })
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return Response.json({ error: "cutover request must be a JSON object" }, { status: 400 })
      }
      const requestBody = body as Record<string, unknown>
      const { conversationID, cutoverID, expectedSnapshotID, sessionID, throughSeq } = requestBody
      if (
        !boundedID(conversationID) || !boundedID(cutoverID) || !boundedID(sessionID) ||
        typeof expectedSnapshotID !== "string" || !/^[a-f0-9]{64}$/.test(expectedSnapshotID) ||
        typeof throughSeq !== "number" || !Number.isSafeInteger(throughSeq) || throughSeq < 0
      ) {
        return Response.json({
          error: "conversationID, cutoverID, sessionID, SHA-256 expectedSnapshotID, and safe nonnegative throughSeq are required",
        }, { status: 400 })
      }
      return this.applyUsageCutover({ conversationID, cutoverID, expectedSnapshotID, sessionID, throughSeq })
    }

    if (url.pathname === "/usage/reconciliation" && request.method === "GET") {
      const conversationID = url.searchParams.get("conversationID")
      const sessionID = url.searchParams.get("sessionID")
      const reservationID = url.searchParams.get("reservationID")
      if (!boundedID(conversationID) || !boundedID(sessionID) || !boundedID(reservationID)) {
        return Response.json({ error: "conversationID, sessionID, and reservationID are required" }, { status: 400 })
      }
      return Response.json(await this.operatorReconciliationSnapshot(conversationID, sessionID, reservationID))
    }

    if (url.pathname === "/usage/reconciliation" && request.method === "POST") {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return Response.json({ error: "valid JSON is required" }, { status: 400 })
      }
      const parsed = parseOperatorReconciliationProposal(body)
      if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 })
      if (await hashOperatorQuiescence(parsed.value.quiescence) !== parsed.value.quiescenceDigest) {
        return Response.json({ error: "quiescenceDigest does not match the supplied proof" }, { status: 400 })
      }
      return this.applyOperatorReconciliation(parsed.value)
    }

    // Internal recovery route: cancel only the captured reservation identity.
    if (url.pathname === "/usage/cancel" && request.method === "POST") {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return Response.json({ error: "valid JSON is required" }, { status: 400 })
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return Response.json({ error: "cancellation request must be a JSON object" }, { status: 400 })
      }
      const { conversationID, reservationID, expectedSnapshotID } = body as Record<string, unknown>
      if (
        !boundedID(conversationID) || !boundedID(reservationID) ||
        typeof expectedSnapshotID !== "string" || !/^[a-f0-9]{64}$/.test(expectedSnapshotID)
      ) {
        return Response.json({
          error: "conversationID, reservationID, and SHA-256 expectedSnapshotID are required",
        }, { status: 400 })
      }
      return this.cancelUsageReservation({ conversationID, reservationID, expectedSnapshotID })
    }

    if (url.pathname === "/usage/today" && request.method === "GET") {
      const currentBasis = await this.currentBudgetBasis()
      const date = currentBasis.date
      const entries = await this.ctx.storage.list<{
        costUSD?: number; reserved?: boolean; input?: number; output?: number; legacyOpening?: UsageAmounts
      }>({
        prefix: `usage:${date}:`,
      })
      const operatorReceipts = await this.ctx.storage.list<OperatorReconciliationReceipt>({
        prefix: "operator-reconciliation:receipt:",
      })
      const operatorWarnings = await this.ctx.storage.list<boolean>({
        prefix: "operator-reconciliation:overlap:",
      })
      let input = 0
      let output = 0
      const conversations = new Set<string>()
      let historicalUsageUnreconciled = false
      for (const [key, entry] of entries) {
        if (legacyReservationOwner(key) !== undefined || entry.reserved === true) continue
        input += finiteAmount(entry.input)
        output += finiteAmount(entry.output)
        if (entry.legacyOpening !== undefined) historicalUsageUnreconciled = true
        conversations.add(key.slice(`usage:${date}:`.length))
      }
      const unknownReconciliationCount = [...operatorReceipts.values()].filter(
        (receipt) => receipt.kind === "acknowledged_unknown",
      ).length
      if (unknownReconciliationCount > 0 || operatorWarnings.size > 0) historicalUsageUnreconciled = true
      return Response.json({
        date,
        costUSD: currentBasis.actualUSD,
        reservedUSD: currentBasis.reservedUSD,
        admittedUSD: currentBasis.admittedUSD,
        input,
        output,
        conversations: conversations.size,
        historicalUsageUnreconciled,
        unknownReconciliationCount,
      })
    }

    // Lightweight counters, bucketed by UTC day. `GET /api/metrics` exposes them
    // for a dashboard or an external scrape.
    if (url.pathname === "/metrics" && request.method === "POST") {
      const body = (await request.json()) as { name?: string; value?: number }
      if (!body.name) return Response.json({ error: "name is required" }, { status: 400 })
      const date = new Date().toISOString().slice(0, 10)
      const key = `metric:${date}:${body.name}`
      const current = (await this.ctx.storage.get<number>(key)) ?? 0
      await this.ctx.storage.put(key, current + (Number(body.value ?? 1) || 1))
      return Response.json({ ok: true })
    }

    if (url.pathname === "/metrics" && request.method === "GET") {
      const date = url.searchParams.get("date") ?? new Date().toISOString().slice(0, 10)
      const prefix = `metric:${date}:`
      const entries = await this.ctx.storage.list<number>({ prefix })
      const metrics: Record<string, number> = {}
      for (const [key, value] of entries) metrics[key.slice(prefix.length)] = value
      return Response.json({ date, metrics })
    }

    // Container leases: a small, TTL-based cap on concurrent conversation
    // containers, replacing the per-application max_instances the
    // durable_object scheduling policy does not support.
    if (url.pathname === "/leases/acquire" && request.method === "POST") {
      const body = (await request.json()) as { id?: string; ttlMs?: number }
      if (!body.id) return Response.json({ error: "id is required" }, { status: 400 })
      return this.acquireLease(body.id, body.ttlMs)
    }

    if (url.pathname === "/leases/release" && request.method === "POST") {
      const body = (await request.json()) as { id?: string }
      if (!body.id) return Response.json({ error: "id is required" }, { status: 400 })
      await this.ctx.storage.delete(`${LEASE_PREFIX}${body.id}`)
      return Response.json({ ok: true })
    }

    if (url.pathname === "/leases" && request.method === "GET") {
      const [cap, active] = await Promise.all([this.current(), this.activeLeases()])
      return Response.json({ cap: cap.maxContainers, active })
    }

    // Alert evaluation: the cron passes today's counters and spend; the DO
    // remembers the high-water mark so each new value is reported once.
    if (url.pathname === "/alerts/check" && request.method === "POST") {
      const body = (await request.json()) as {
        metrics?: Record<string, number>
        spendUSD?: number
        budgetUSD?: number
        leases?: { cap: number; active: number }
      }
      const date = new Date().toISOString().slice(0, 10)
      const prefix = `alertMark:${date}:`
      const marks: Record<string, number> = {}
      const stored = await this.ctx.storage.list<number>({ prefix })
      for (const [key, value] of stored) marks[key.slice(prefix.length)] = value

      const pruned = await this.prune()
      const alerts = evaluateAlerts({
        metrics: body.metrics ?? {},
        spendUSD: Number(body.spendUSD ?? 0) || 0,
        budgetUSD: Number(body.budgetUSD ?? 0) || 0,
        leases: body.leases ?? { cap: 0, active: 0 },
        marks,
      })
      for (const alert of alerts) {
        await this.ctx.storage.put(`alertMark:${date}:${alert.name}`, alert.value)
        await this.ctx.storage.put(`alert:${date}:${alert.name}`, { ...alert, at: Date.now() })
      }
      return Response.json({ date, alerts, pruned })
    }

    if (url.pathname === "/alerts" && request.method === "GET") {
      const date = url.searchParams.get("date") ?? new Date().toISOString().slice(0, 10)
      const prefix = `alert:${date}:`
      const stored = await this.ctx.storage.list<{ name: string; message: string; at: number }>({
        prefix,
      })
      return Response.json({ date, alerts: [...stored.values()] })
    }

    if (url.pathname === "/alerts" && request.method === "DELETE") {
      const date = url.searchParams.get("date") ?? new Date().toISOString().slice(0, 10)
      const prefix = `alert:${date}:`
      const stored = await this.ctx.storage.list({ prefix })
      for (const key of stored.keys()) await this.ctx.storage.delete(key)
      return Response.json({ ok: true })
    }

    if (url.pathname === "/automation-sources") return automationSources(this.ctx.storage, request, url)
    if (["/conversations", "/conversations/delete"].includes(url.pathname)) {
      return conversationRegistry(this.ctx.storage, request, url)
    }

    // Secrets are encrypted with the CHS vault. Values never leave the DO
    // unless a trusted caller asks for a specific key by name.
    if (url.pathname === "/memory") return memoryRoute(this.ctx.storage, request)
    if (url.pathname === "/secrets" && request.method === "GET") {
      const vault = this.vaultOrError()
      if (vault instanceof Response) return vault
      return vaultKeysResponse(vault, settingsVaultWorkspace(this.ctx.id.name))
    }

    if (url.pathname === "/secrets/put" && request.method === "POST") {
      const vault = this.vaultOrError()
      if (vault instanceof Response) return vault
      const body = (await request.json()) as { key?: string; value?: string }
      if (!body.key || typeof body.value !== "string") {
        return Response.json({ error: "key and value are required" }, { status: 400 })
      }
      await vault.setSecret(settingsVaultWorkspace(this.ctx.id.name), body.key, body.value)
      return Response.json({ ok: true })
    }

    if (url.pathname === "/secrets/get" && request.method === "POST") {
      return readNamedSecret(request, settingsVaultWorkspace(this.ctx.id.name), () => this.vaultOrError())
    }

    if (url.pathname === "/secrets/delete" && request.method === "POST") {
      const vault = this.vaultOrError()
      if (vault instanceof Response) return vault
      const body = (await request.json()) as { key?: string }
      if (!body.key) return Response.json({ error: "key is required" }, { status: 400 })
      await vault.deleteSecret(settingsVaultWorkspace(this.ctx.id.name), body.key)
      return Response.json({ ok: true })
    }

    if (url.pathname === "/oauth-state" && request.method === "POST") {
      const body = (await request.json()) as { state?: string }
      if (!body.state) return Response.json({ error: "state is required" }, { status: 400 })
      await this.ctx.storage.put(`oauth:${body.state}`, Date.now() + OAUTH_STATE_TTL_MS)
      return Response.json({ ok: true })
    }

    if (url.pathname === "/oauth-state/consume" && request.method === "POST") {
      const body = (await request.json()) as { state?: string }
      if (!body.state) return Response.json({ error: "state is required" }, { status: 400 })
      const key = `oauth:${body.state}`
      const expires = await this.ctx.storage.get<number>(key)
      await this.ctx.storage.delete(key)
      return Response.json({ valid: typeof expires === "number" && expires > Date.now() })
    }

    // Prefix route: the exact-path table above never claims this surface, so
    // it runs last; the helper supplies the 404 without another branch.
    return authBindingRouteOrDefault(this.ctx.storage, request, url, new Response("not found", { status: 404 }))
  }

  async current(): Promise<HarnessSettings> {
    const stored = await this.ctx.storage.get<HarnessSettings>("settings")
    const normalized = normalizeSettings(stored, defaultSettings(this.env))
    return settingsAgent(this.ctx.id.name) ? withAgentBounds(normalized, stored !== undefined) : normalized
  }

  private async putSettings(request: Request): Promise<Response> {
    const [current, body] = await Promise.all([this.current(), request.json<Record<string, unknown>>()])
    const result = validateSettings(body, current)
    if (!result.ok) return Response.json({ error: result.error }, { status: 400 })
    const settings = withOperatorBounds(result.value, current, body)
    if (Object.values(settings.permissions).some(list => list.length > MAX_PERMISSION_PATTERNS)) {
      return Response.json({ error: `Combined rules exceed ${MAX_PERMISSION_PATTERNS} patterns per list` }, { status: 400 })
    }
    const next = { ...settings, version: current.version + 1, updatedAt: Date.now() }
    await this.ctx.storage.put("settings", next)
    return Response.json(next)
  }

  private async patchOnboarding(patch: Partial<OnboardingState>): Promise<Response> {
    const current = await this.current()
    const onboarding: OnboardingState = { ...current.onboarding, ...patch }
    const next: HarnessSettings = { ...current, onboarding, updatedAt: Date.now() }
    await this.ctx.storage.put("settings", next)
    return Response.json(next)
  }

  /** Active, unexpired leases; expired entries are removed as they are seen. */
  private async activeLeases(): Promise<Array<{ id: string; expiresAt: number }>> {
    const now = Date.now()
    const entries = await this.ctx.storage.list<number>({ prefix: LEASE_PREFIX })
    const active: Array<{ id: string; expiresAt: number }> = []
    for (const [key, expiresAt] of entries) {
      if (expiresAt > now) active.push({ id: key.slice(LEASE_PREFIX.length), expiresAt })
      else await this.ctx.storage.delete(key)
    }
    return active
  }

  /** Shared, read-only current UTC-day budget basis used by usage and review views. */
  private async currentBudgetBasis(): Promise<CurrentBudgetBasis> {
    const date = new Date().toISOString().slice(0, 10)
    const [dayEntries, allUsage, reservations, settings] = await Promise.all([
      this.ctx.storage.list<UsageRow>({ prefix: `usage:${date}:` }),
      this.ctx.storage.list<UsageRow>({ prefix: "usage:" }),
      this.ctx.storage.list<ReservationHold>({ prefix: "reservation:" }),
      this.current(),
    ])
    const blockers: string[] = []
    let actualUSD = 0
    let reservedUSD = 0
    for (const [key, entry] of dayEntries) {
      if (legacyReservationOwner(key) !== undefined || entry.reserved === true) continue
      if (entry.costUSD !== undefined && !validAmount(entry.costUSD)) blockers.push("malformed_current_day_usage")
      actualUSD += finiteAmount(entry.costUSD)
    }
    for (const [key, entry] of allUsage) {
      if (legacyReservationOwner(key) === undefined) continue
      if (entry.costUSD !== undefined && !validAmount(entry.costUSD)) blockers.push("malformed_current_budget_hold")
      reservedUSD += finiteAmount(entry.costUSD)
    }
    for (const entry of reservations.values()) {
      if (entry.costUSD !== undefined && !validAmount(entry.costUSD)) blockers.push("malformed_current_budget_hold")
      reservedUSD += finiteAmount(entry.costUSD)
    }
    const budgetUSD = settings.dailyBudgetUSD
    const admittedUSD = actualUSD + reservedUSD
    return {
      date,
      actualUSD,
      reservedUSD,
      budgetUSD,
      admittedUSD,
      remainingUSD: budgetUSD > 0 ? Math.max(0, budgetUSD - admittedUSD) : null,
      blockers: [...new Set(blockers)].sort(),
    }
  }

  /**
   * Grant or refresh a container lease. Returns 429 with the earliest expiry
   * when the cap is full, so the caller can queue and retry.
   */
  private async acquireLease(id: string, ttlMs?: number): Promise<Response> {
    const settings = await this.current()
    const cap = Math.max(1, settings.maxContainers ?? 2)
    const ttl = Math.min(
      Math.max(Number(ttlMs ?? LEASE_TTL_MS) || LEASE_TTL_MS, 60_000),
      6 * 60 * 60_000,
    )
    const active = await this.activeLeases()
    const decision = decideContainerLease({ leases: active, id, now: Date.now(), ttlMs: ttl, cap })
    if (!decision.grant) {
      return Response.json(
        { ok: false, cap, active: decision.active, retryAt: decision.retryAt },
        { status: 429 },
      )
    }
    await this.ctx.storage.put(`${LEASE_PREFIX}${id}`, decision.expiresAt)
    return Response.json({ ok: true, cap, active: decision.active })
  }

  /** Read-only central authority snapshot for one held reservation and session. */
  /** Session-scoped usage sources, with malformed inventory recorded as blockers. */
  private async operatorSources(conversationID: string, sessionID: string): Promise<{
    sources: OperatorReconciliationSource[]
    sourceBlockers: string[]
  }> {
    const sources: OperatorReconciliationSource[] = []
    const sourceBlockers: string[] = []
    const sourceEntries = await this.ctx.storage.list<UsageSource>({ prefix: "usage-source:" })
    for (const [key, source] of sourceEntries) {
      const parsed = parseOperatorSource(key, source, conversationID, sessionID)
      if (parsed.kind === "malformed") { sourceBlockers.push("malformed_source_inventory"); continue }
      if (parsed.kind === "source") sources.push(parsed.source)
    }
    sources.sort((a, b) => a.date.localeCompare(b.date) || a.sourceID.localeCompare(b.sourceID))
    return { sources, sourceBlockers }
  }

  private async operatorReconciliationSnapshot(
    conversationID: string,
    sessionID: string,
    reservationID: string,
  ): Promise<OperatorReconciliationSnapshot> {
    const ledger = await settingsReservationStorage(this.ctx.storage).transaction(transaction =>
      readUsageCutoverSnapshot(transaction, conversationID, reservationID))
    const hold = await this.ctx.storage.get<ReservationHold>(`reservation:${conversationID}`)
    const ownerReceiptID = await this.ctx.storage.get<string>(operatorOwnerKey(conversationID, reservationID))
    const receipt = ownerReceiptID
      ? await this.ctx.storage.get<OperatorReconciliationReceipt>(operatorReceiptKey(ownerReceiptID))
      : undefined

    const { sources, sourceBlockers } = await this.operatorSources(conversationID, sessionID)

    const originDate = validStoredDate(hold?.date) ? hold.date : null
    let dayActualUSD = 0
    let dayReservedUSD = 0
    const basisBlockers: string[] = []
    if (originDate) {
      const dayEntries = await this.ctx.storage.list<UsageRow>({ prefix: `usage:${originDate}:` })
      for (const [key, row] of dayEntries) {
        const legacyOwner = legacyReservationOwner(key)
        if (legacyOwner !== undefined || row?.reserved === true) {
          if (legacyOwner !== undefined) {
            if (row?.costUSD !== undefined && !validAmount(row.costUSD)) basisBlockers.push("malformed_projected_day_hold")
            dayReservedUSD += finiteAmount(row?.costUSD)
          }
          continue
        }
        if ([row?.costUSD, row?.input, row?.output].some((amount) => amount !== undefined && !validAmount(amount))) {
          basisBlockers.push("malformed_projected_day_usage")
        }
        dayActualUSD += finiteAmount(row?.costUSD)
      }
      const holds = await this.ctx.storage.list<ReservationHold>({ prefix: "reservation:" })
      for (const entry of holds.values()) {
        if (entry.date === originDate) {
          if (entry.costUSD !== undefined && !validAmount(entry.costUSD)) basisBlockers.push("malformed_projected_day_hold")
          dayReservedUSD += finiteAmount(entry.costUSD)
        }
      }
    }
    const projectedDayBasis = {
      basis: "historical_origin_date_attribution" as const,
      date: originDate,
      actualUSD: dayActualUSD,
      reservedUSD: dayReservedUSD,
      attributedUSD: dayActualUSD + dayReservedUSD,
    }
    const currentBudgetBasis = await this.currentBudgetBasis()
    basisBlockers.push(...currentBudgetBasis.blockers)

    const blockers = [...ledger.blockers.flatMap((blocker) => blocker.invalidFields.map((field) =>
      `malformed_ledger:${blocker.date}:${field}`,
    )), ...sourceBlockers, ...basisBlockers]
    const observedActualBlockers: string[] = []
    if (sources.some((source) => hasPositiveUsage(source))) observedActualBlockers.push("existing_positive_session_source")
    for (const row of ledger.rows) {
      if (row.sourced !== true && hasPositiveUsage(row)) {
        observedActualBlockers.push(`uncorrelated_legacy_usage:${row.date}`)
      }
    }
    if (!hold || hold.conversationID !== conversationID || hold.reservationID !== reservationID ||
      !validStoredDate(hold.date) || !validAmount(hold.costUSD)) blockers.push("matching_reservation_missing_or_malformed")
    if (originDate && !validUsageDate(originDate)) blockers.push("reservation_date_outside_retention")
    if (ledger.holds.length !== 1 || ledger.holds[0]?.kind !== "reservation" ||
      ledger.holds[0]?.reservationID !== reservationID) blockers.push("additional_or_legacy_holds_present")
    if (ledger.receipt) blockers.push("existing_cutover_epoch")
    if (receipt && (receipt.conversationID !== conversationID || receipt.sessionID !== sessionID ||
      receipt.reservationID !== reservationID)) blockers.push("existing_receipt_owner_mismatch")

    const canonical = JSON.stringify({
      conversationID,
      sessionID,
      reservationID,
      ledgerSnapshotID: ledger.snapshotID,
      hold: hold ?? null,
      sources,
      sourceBlockers: [...new Set(sourceBlockers)].sort(),
      basisBlockers: [...new Set(basisBlockers)].sort(),
      projectedDayBasis,
      currentBudgetBasis,
      existingReceipt: receipt ?? null,
      ownerReceiptID: ownerReceiptID ?? null,
      blockers: [...new Set(blockers)].sort(),
      observedActualBlockers,
    })
    const snapshotID = await sha256(canonical)
    return {
      conversationID,
      sessionID,
      reservationID,
      originDate,
      snapshotID,
      hold: hold ?? null,
      sessionSources: sources,
      ledgerRows: ledger.rows,
      projectedDayBasis,
      currentBudgetBasis,
      existingReceipt: receipt ?? null,
      blockers: [...new Set(blockers)].sort(),
      observedActualBlockers,
    }
  }

  /** Atomically import one measured turn or acknowledge an unknown amount, then retire its exact hold. */
  private async applyOperatorReconciliation(proposal: OperatorReconciliationProposal): Promise<Response> {
    const requestDigest = await operatorReconciliationDigest(proposal)
    const result = await this.ctx.storage.transaction(async () => {
      const receiptKey = operatorReceiptKey(proposal.receiptID)
      const existingReceipt = await this.ctx.storage.get<OperatorReconciliationReceipt>(receiptKey)
      if (existingReceipt) {
        if (existingReceipt.requestDigest === requestDigest &&
          existingReceipt.conversationID === proposal.conversationID &&
          existingReceipt.reservationID === proposal.reservationID) return { receipt: existingReceipt, replayed: true }
        return { conflict: "receipt-id" as const }
      }
      const ownerKey = operatorOwnerKey(proposal.conversationID, proposal.reservationID)
      const existingOwnerID = await this.ctx.storage.get<string>(ownerKey)
      if (existingOwnerID) {
        const ownerReceipt = await this.ctx.storage.get<OperatorReconciliationReceipt>(operatorReceiptKey(existingOwnerID))
        if (ownerReceipt?.requestDigest === requestDigest && ownerReceipt.receiptID === proposal.receiptID) {
          return { receipt: ownerReceipt, replayed: true }
        }
        return { conflict: "owner-receipt" as const }
      }

      const snapshot = await this.operatorReconciliationSnapshot(
        proposal.conversationID,
        proposal.sessionID,
        proposal.reservationID,
      )
      if (snapshot.snapshotID !== proposal.expectedLedgerSnapshotID) return { conflict: "snapshot" as const }
      if (snapshot.blockers.length > 0) return { conflict: "blocked" as const, blockers: snapshot.blockers }
      if (snapshot.originDate !== proposal.originDate) return { conflict: "date" as const }
      if (proposal.kind === "observed_actual") {
        if (snapshot.observedActualBlockers.length > 0) {
          return { conflict: "session-source" as const, blockers: snapshot.observedActualBlockers }
        }
        if (!proposal.usageDate || !validUsageDate(proposal.usageDate)) return { conflict: "usage-date" as const }
      }

      const holdKey = `reservation:${proposal.conversationID}`
      const hold = await this.ctx.storage.get<ReservationHold>(holdKey)
      if (!hold || hold.conversationID !== proposal.conversationID ||
        hold.reservationID !== proposal.reservationID || hold.date !== proposal.originDate ||
        !validAmount(hold.costUSD)) return { conflict: "hold-owner" as const }
      const retirementKey = retiredReservationKey(proposal.conversationID, proposal.reservationID)
      const priorRetirement = await this.ctx.storage.get<ReservationRetirement>(retirementKey)
      if (priorRetirement) return { conflict: "retired" as const }

      const receipt: OperatorReconciliationReceipt = {
        ...proposal,
        requestDigest,
        createdAt: Date.now(),
      }
      if (proposal.kind === "observed_actual") {
        const usageDate = proposal.usageDate as string
        const aggregateKey = `usage:${usageDate}:${proposal.conversationID}`
        const aggregate = await this.ctx.storage.get<UsageRow>(aggregateKey)
        if (aggregate?.reserved === true) return { conflict: "legacy-source" as const }
        const sourceID = `operator-reconciliation:${proposal.receiptID}`
        const sourceKey = `usage-source:${JSON.stringify([proposal.conversationID, proposal.sessionID, sourceID])}`
        if (await this.ctx.storage.get<UsageSource>(sourceKey)) return { conflict: "source-exists" as const }
        const coverageKey = operatorCoverageKey(
          proposal.conversationID,
          proposal.sessionID,
          proposal.assistantMessageID as string,
        )
        if (await this.ctx.storage.get<OperatorCoverage>(coverageKey)) return { conflict: "coverage-exists" as const }
        const next = {
          ...aggregate,
          costUSD: (aggregate?.costUSD ?? 0) + (proposal.actualCostUSD as number),
          input: (aggregate?.input ?? 0) + (proposal.input as number),
          output: (aggregate?.output ?? 0) + (proposal.output as number),
        }
        if (![next.costUSD, next.input, next.output].every(Number.isFinite)) return { conflict: "overflow" as const }
        const legacyOpening = aggregate?.sourced === true
          ? aggregate.legacyOpening
          : hasPositiveUsage(aggregate) ? {
            costUSD: aggregate?.costUSD ?? 0,
            input: aggregate?.input ?? 0,
            output: aggregate?.output ?? 0,
          } : aggregate?.legacyOpening
        await this.ctx.storage.put(aggregateKey, {
          ...next,
          sourced: true,
          ...(legacyOpening ? { legacyOpening } : {}),
          updatedAt: Date.now(),
        })
        await this.ctx.storage.put(sourceKey, {
          date: usageDate,
          costUSD: proposal.actualCostUSD,
          input: proposal.input,
          output: proposal.output,
          assistantMessageID: proposal.assistantMessageID as string,
          sourceKind: "operator_observed",
          operatorReceiptID: proposal.receiptID,
          updatedAt: Date.now(),
        })
        await this.ctx.storage.put(coverageKey, {
          receiptID: proposal.receiptID,
          conversationID: proposal.conversationID,
          sessionID: proposal.sessionID,
          assistantMessageID: proposal.assistantMessageID as string,
          date: usageDate,
          costUSD: proposal.actualCostUSD as number,
          input: proposal.input as number,
          output: proposal.output as number,
        } satisfies OperatorCoverage)
      }

      const retirement: ReservationRetirement = {
        conversationID: proposal.conversationID,
        reservationID: proposal.reservationID,
        date: proposal.originDate,
        reason: "released",
        retiredAt: Date.now(),
        released: true,
        operatorReceiptID: proposal.receiptID,
      }
      await this.ctx.storage.delete(holdKey)
      await this.ctx.storage.put(retirementKey, retirement)
      await this.ctx.storage.put(receiptKey, receipt)
      await this.ctx.storage.put(ownerKey, proposal.receiptID)
      return { receipt, retirement, replayed: false }
    })
    if ("conflict" in result) {
      const status = result.conflict === "overflow" ? 400 : 409
      return Response.json({
        error: `operator reconciliation conflict: ${result.conflict}`,
        ...(result.conflict === "blocked" || result.conflict === "session-source" ? { blockers: result.blockers } : {}),
      }, { status })
    }
    return Response.json({
      ok: true,
      replayed: result.replayed,
      receipt: result.receipt,
      ...(result.retirement ? { retirement: result.retirement } : {}),
    })
  }

  /** Retire an undispatched ID using the exact hold state captured by preview. */
  private async cancelUsageReservation(input: {
    conversationID: string
    reservationID: string
    expectedSnapshotID: string
  }): Promise<Response> {
    const result = await this.ctx.storage.transaction(async () => {
      const transaction = settingsReservationTransaction(this.ctx.storage)
      const retiredKey = retiredReservationKey(input.conversationID, input.reservationID)
      const priorRetirement = await transaction.get<ReservationRetirement>(retiredKey)
      // Lost acknowledgements are safe to retry even after the snapshot changed.
      if (priorRetirement) return { retirement: priorRetirement, released: priorRetirement.released }

      const snapshot = await readUsageCutoverSnapshot(transaction, input.conversationID, input.reservationID)
      if (snapshot.snapshotID !== input.expectedSnapshotID) return { conflict: "changed" as const }
      if (snapshot.holds.some((hold) => hold.kind !== "reservation")) {
        return { conflict: "unsupported-hold" as const }
      }

      const holdKey = `reservation:${input.conversationID}`
      const hold = await transaction.get<ReservationHold>(holdKey)
      if (hold) {
        if (
          hold.conversationID !== input.conversationID || hold.reservationID !== input.reservationID ||
          !validStoredDate(hold.date) || !validAmount(hold.costUSD)
        ) return { conflict: "mismatch" as const }
      }
      if (snapshot.holds.length > (hold ? 1 : 0)) return { conflict: "unsupported-hold" as const }

      const retirement: ReservationRetirement = {
        conversationID: input.conversationID,
        reservationID: input.reservationID,
        ...(hold ? { date: hold.date as string } : {}),
        reason: "cancelled_before_dispatch",
        retiredAt: Date.now(),
        released: Boolean(hold),
      }
      if (hold) await transaction.delete(holdKey)
      await transaction.put(retiredKey, retirement)
      return { retirement, released: Boolean(hold) }
    })
    if ("conflict" in result) {
      const error = result.conflict === "changed"
        ? "reservation snapshot changed after preview"
        : result.conflict === "unsupported-hold"
          ? "legacy or unrelated holds prevent cancellation"
          : "reservation ownership or fields do not match"
      return Response.json({ error }, { status: 409 })
    }
    return Response.json({ ok: true, retirement: result.retirement, released: result.released })
  }

  /** Apply one reviewed opening-balance cutover without releasing holds. */
  private async applyUsageCutover(input: {
    conversationID: string
    cutoverID: string
    expectedSnapshotID: string
    sessionID: string
    throughSeq: number
  }): Promise<Response> {
    const result = await this.ctx.storage.transaction(async () => {
      const transaction = settingsReservationTransaction(this.ctx.storage)
      const key = usageCutoverKey(input.conversationID)
      const existing = await transaction.get<UsageCutoverReceipt>(key)
      if (existing) {
        if (
          existing.cutoverID === input.cutoverID && existing.sessionID === input.sessionID &&
          existing.throughSeq === input.throughSeq &&
          existing.expectedSnapshotID === input.expectedSnapshotID
        ) return { receipt: existing }
        return { conflict: "existing" as const }
      }

      const snapshot = await readUsageCutoverSnapshot(transaction, input.conversationID)
      if (snapshot.snapshotID !== input.expectedSnapshotID) return { conflict: "changed" as const }
      if (snapshot.blockers.length > 0) return { conflict: "blockers" as const }
      if (snapshot.holds.length > 0) return { conflict: "holds" as const }

      const openingBalances: UsageOpeningBalance[] = []
      for (const row of snapshot.rows) {
        if (row.sourced === true) continue
        const opening = {
          costUSD: row.costUSD as number,
          input: row.input as number,
          output: row.output as number,
        }
        openingBalances.push({ date: row.date, ...opening })
        const stored = await transaction.get<UsageRow>(`usage:${row.date}:${input.conversationID}`)
        await transaction.put(`usage:${row.date}:${input.conversationID}`, {
          ...stored,
          ...opening,
          sourced: true,
          legacyOpening: opening,
          cutoverID: input.cutoverID,
          updatedAt: Date.now(),
        })
      }
      const receipt: UsageCutoverReceipt = {
        cutoverID: input.cutoverID,
        sessionID: input.sessionID,
        throughSeq: input.throughSeq,
        expectedSnapshotID: input.expectedSnapshotID,
        openingBalances,
        createdAt: Date.now(),
        historicalUsageUnreconciled: true,
      }
      await transaction.put(key, receipt)
      return { receipt }
    })
    if ("conflict" in result) {
      const error = result.conflict === "changed"
        ? "usage ledger changed after cutover preview"
        : result.conflict === "blockers"
          ? "malformed legacy usage rows prevent cutover"
        : result.conflict === "holds"
          ? "unresolved reservations prevent usage cutover"
          : "a different usage cutover receipt already exists"
      return Response.json({ error }, { status: 409 })
    }
    return Response.json({ ok: true, ...result.receipt })
  }

  /**
   * Drop per-day counters, alerts and usage entries older than the retention
   * window, and registry entries that have not been touched. Runs with the
   * alert check (every 15 minutes), so storage stops growing forever.
   */
  private async prune(): Promise<number> {
    const now = Date.now()
    const cutoffMs = now - RETENTION_DAYS * 86_400_000
    const cutoffDate = new Date(cutoffMs).toISOString().slice(0, 10)
    let removed = 0

    for (const prefix of DAY_PREFIXES) {
      const entries = await this.ctx.storage.list<{ reserved?: boolean }>({ prefix })
      for (const [key, value] of entries) {
        const day = key.slice(prefix.length, prefix.length + 10)
        if (
          /^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoffDate &&
          !(prefix === "usage:" && value?.reserved === true)
        ) {
          await this.ctx.storage.delete(key)
          removed++
        }
      }
    }

    const usageSources = await this.ctx.storage.list<UsageSource>({ prefix: "usage-source:" })
    for (const [key, value] of usageSources) {
      if (validStoredDate(value?.date) && value.date < cutoffDate) {
        await this.ctx.storage.delete(key)
        removed++
      }
    }

    removed += await pruneRecentConversations(this.ctx.storage, cutoffMs)

    // OAuth state values are short-lived and are deleted on use.
    const oauth = await this.ctx.storage.list<number>({ prefix: "oauth:" })
    for (const [key, expiresAt] of oauth) {
      if (typeof expiresAt === "number" && expiresAt < now) {
        await this.ctx.storage.delete(key)
        removed++
      }
    }

    return removed
  }

  private vaultOrError() {
    return vaultOrErrorResponse(this.env, this.ctx.storage as unknown as VaultKeyValueStorage)
  }
}

type OperatorReconciliationSnapshot = {
  conversationID: string
  sessionID: string
  reservationID: string
  originDate: string | null
  snapshotID: string
  hold: ReservationHold | null
  sessionSources: OperatorReconciliationSource[]
  ledgerRows: UsageCutoverRow[]
  projectedDayBasis: {
    basis: "historical_origin_date_attribution"
    date: string | null
    actualUSD: number
    reservedUSD: number
    attributedUSD: number
  }
  currentBudgetBasis: CurrentBudgetBasis
  existingReceipt: OperatorReconciliationReceipt | null
  blockers: string[]
  observedActualBlockers: string[]
}
type CurrentBudgetBasis = {
  date: string
  actualUSD: number
  reservedUSD: number
  budgetUSD: number
  admittedUSD: number
  remainingUSD: number | null
  blockers: string[]
}

function validAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function boundedID(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256
}

/** The usage-source key carries `[owner, session, sourceID]`; anything else is malformed. */
function sourceIdentity(key: string): [string, string, string] | undefined {
  let identity: unknown
  try {
    identity = JSON.parse(key.slice("usage-source:".length))
  } catch {
    return undefined
  }
  if (!Array.isArray(identity) || identity.length !== 3 || !identity.every((part) => typeof part === "string")) {
    return undefined
  }
  return identity as [string, string, string]
}

function validOperatorSource(sourceID: string, source: UsageSource | undefined): boolean {
  return boundedID(sourceID) && validOperatorAmounts(source) && validOperatorReferences(source)
}

function validOperatorAmounts(source: UsageSource | undefined): boolean {
  return validStoredDate(source?.date) && [source?.costUSD, source?.input, source?.output].every(validAmount)
}

function validOperatorReferences(source: UsageSource | undefined): boolean {
  return (source?.assistantMessageID === undefined || boundedID(source.assistantMessageID)) &&
    (source?.sourceKind === undefined || source.sourceKind === "native" || source.sourceKind === "operator_observed") &&
    (source?.operatorReceiptID === undefined || boundedID(source.operatorReceiptID))
}

type ParsedOperatorSource =
  | { kind: "foreign" }
  | { kind: "malformed" }
  | { kind: "source"; source: OperatorReconciliationSource }

/** Reject malformed inventory but keep other sessions' sources out of this snapshot. */
function parseOperatorSource(
  key: string,
  source: UsageSource | undefined,
  conversationID: string,
  sessionID: string,
): ParsedOperatorSource {
  const identity = sourceIdentity(key)
  if (!identity) return { kind: "malformed" }
  const [owner, sourceSessionID, sourceID] = identity
  if (owner !== conversationID || sourceSessionID !== sessionID) return { kind: "foreign" }
  if (!source || !validOperatorSource(sourceID, source)) return { kind: "malformed" }
  return {
    kind: "source",
    source: {
      sourceID,
      date: source.date,
      costUSD: source.costUSD,
      input: source.input,
      output: source.output,
      ...(source.assistantMessageID ? { assistantMessageID: source.assistantMessageID } : {}),
      ...(source.sourceKind ? { sourceKind: source.sourceKind } : {}),
      ...(source.operatorReceiptID ? { operatorReceiptID: source.operatorReceiptID } : {}),
    },
  }
}
