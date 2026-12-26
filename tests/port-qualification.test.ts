import { workflowLine } from "../bench/hybrid/conformance/workflow-report"
import { expect, setSystemTime, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs, type StandaloneSessionWake } from "../scripts/standalone-session-jobs"
import { prepareObservation, unresolvedDispatch } from "../scripts/standalone-session-recovery"
import { assertNoAccountingWrite, qualifyReconnect, scopedAccountingRows, approvalLedger, verifyPublicStatus } from "../test/helpers/qualification-ledger"
import type { ReleaseUsageInput } from "../src/settings-reservations"
import { ConversationStore } from "../src/state"
import type { TurnRecord } from "../src/turns"
import { input, sessionRequest } from "./fixtures/fetch-session"
import { accepted, launch, launchBudgetRace, permissionProvider, token } from "./fixtures/port-host"
import { exerciseQueuedCancellation } from "./fixtures/queued-cancel-conformance"
import { exerciseExpiredPermission } from "./fixtures/permission-expired-conformance"
import { exerciseLostAckPermission } from "./fixtures/permission-lost-ack-conformance"
import { exercisePermissionOnce } from "./fixtures/permission-once-conformance"
import { exerciseTurnList } from "./fixtures/turn-list-conformance"
import { exerciseEventReconnect } from "./fixtures/event-reconnect-conformance"
import { exerciseQueueRestartDrain } from "./fixtures/queue-restart-drain-conformance"
import { exerciseBudgetRace } from "./fixtures/budget-race-conformance"

test("private Fetch: shared Settings budget admits one concurrent conversation and refuses the other", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-budget-race-"))
  let host: Awaited<ReturnType<typeof launchBudgetRace>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launchBudgetRace(directory)
    const result = await exerciseBudgetRace(host)
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, result))
    expect(result.identity).toEqual(host.identity)
  } finally {
    if (host) await host.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("private Fetch: shared control-only queued cancellation survives restart without dispatch or spend", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-cancel-"))
  let host: Awaited<ReturnType<typeof launch>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launch(directory, "submit")
    let scope = host.scopes[0]
    if (!scope) throw new Error("Missing cancellation fixture scope")
    const tenant = scope.tenant
    const conversationID = scope.address
    const developerToken = token(tenant)
    const readerToken = scope.binding.readerToken ?? ""
    const activeHost = () => {
      if (!host) throw new Error("Cancellation fixture is closed")
      return host
    }
    const activeScope = () => {
      const current = activeHost().scopes.find(item => item.tenant === tenant)
      if (!current) throw new Error("Missing reopened cancellation scope")
      return current
    }
    const result = await exerciseQueuedCancellation({
      identity: { host: "bun", tenant, conversationID },
      developerToken, readerToken,
      get controlToken() { return activeScope().binding.controlToken ?? "" },
      submit: () => activeHost().fetch(sessionRequest(tenant, developerToken, "messages", { body: input })),
      cancel: (turnID, credential) => activeHost().fetch(sessionRequest(tenant, credential,
        `turns/${turnID}/cancel`, { body: {} })),
      inspect: async turnID => {
        const current = activeScope()
        scope = current
        const state = await new ConversationStore(current.actor.storage).get()
        const jobs = await current.actor.transaction(tx => standaloneSessionJobs(tx).pending())
        const inventory = await current.ledger.transaction(tx => tx.list({ limit: 1000 }))
        const accountingRows = scopedAccountingRows(inventory, current.address).size
        const prompts = await Bun.file(accepted(directory, current.tenant)).exists()
          ? (await readFile(accepted(directory, current.tenant), "utf8")).trim().split("\n").filter(Boolean).length : 0
        return {
          turnState: state.turns?.find(turn => turn.id === turnID)?.state,
          queueTurnIDs: (state.queue ?? []).flatMap(entry => entry.turnID ? [entry.turnID] : []),
          admissionWake: jobs.some(job => job.kind === "admission:retry"),
          accountingRows,
          providerPrompts: prompts,
        }
      },
      async restart() {
        await activeHost().close()
        host = await launch(directory, "submit")
      },
    })
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, result))
    expect(result.identity).toEqual({ host: "bun", tenant, conversationID })
  } finally {
    if (host) await host.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("private Fetch: shared keyed queue drains from durable wake after reopen once per tenant", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-queue-drain-"))
  let host: Awaited<ReturnType<typeof launch>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launch(directory, "queue-capacity")
    const tenants = ["default", "second"] as const
    const hostRef = () => {
      if (!host) throw new Error("Queue drain fixture is closed")
      return host
    }
    const scope = (tenant: string) => {
      const found = hostRef().scopes.find(item => item.tenant === tenant)
      if (!found) throw new Error("Missing queue drain scope")
      return found
    }
    const inspect = async (tenant: string, turnID: string) => {
      const current = scope(tenant)
      const state = await new ConversationStore(current.actor.storage).get()
      const turn = state.turns?.find(item => item.id === turnID)
      const jobs = await current.actor.transaction(tx => standaloneSessionJobs(tx).pending())
      const rows = await current.ledger.transaction(tx => tx.list({ limit: 1000 }))
      const path = accepted(directory, tenant)
      const promptIDs = await Bun.file(path).exists()
        ? (await readFile(path, "utf8")).trim().split("\n").filter(Boolean) : []
      return {
        turn: turn ? {
          id: turn.id, state: turn.state, digest: turn.digest, queueID: turn.queueID,
          reservationID: turn.reservationID, sessionID: turn.sessionID,
        } : undefined,
        queueTurnIDs: (state.queue ?? []).flatMap(entry => entry.turnID ? [entry.turnID] : []),
        admissionWake: jobs.some(job => job.kind === "admission:retry"),
        promptIDs,
        rows,
      }
    }
    const drained = async () => {
      for (const tenant of tenants) {
        const current = scope(tenant)
        const state = await new ConversationStore(current.actor.storage).get()
        const jobs = await current.actor.transaction(tx => standaloneSessionJobs(tx).pending())
        if ((state.queue?.length ?? 0) > 0 || state.turns?.[0]?.state !== "completed") return false
        if (jobs.some(job => job.kind === "admission:retry" || job.kind === "turn:observe")) return false
      }
      return true
    }
    const result = await exerciseQueueRestartDrain({
      identity: { host: "bun", tenant: "default", conversationID: scope("default").address },
      tenants,
      conversationID: tenant => scope(tenant).address,
      credentials: tenant => ({
        developer: scope(tenant).binding.developerToken,
        reader: scope(tenant).binding.readerToken ?? "",
        foreign: scope(tenant === "default" ? "second" : "default").binding.developerToken,
      }),
      submit: (tenant, body) => hostRef().fetch(sessionRequest(tenant,
        scope(tenant).binding.developerToken, "messages", { body })),
      inspect,
      turn: (tenant, turnID, credential) => hostRef().fetch(sessionRequest(tenant, credential,
        "turns/" + encodeURIComponent(turnID))),
      replay: (tenant, credential, body) => hostRef().fetch(sessionRequest(tenant, credential,
        "messages/replay", { body })),
      retry: (tenant, credential, body) => hostRef().fetch(sessionRequest(tenant, credential,
        "messages", { body })),
      events: (tenant, credential) => hostRef().fetch(sessionRequest(tenant, credential,
        "events", { headers: { "last-event-id": "0" } })),
      async restart() {
        await hostRef().close()
        setSystemTime(new Date(Date.now() + 6000))
        host = await launch(directory, "queue-drain")
      },
      async drive() {
        setSystemTime(new Date(Date.now() + 6000))
        const deadline = performance.now() + 6000
        while (performance.now() < deadline) {
          if (await drained()) return
          await Bun.sleep(25)
        }
        throw new Error("Bun durable wake loop did not drain queued work")
      },
    })
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, result))
    expect(result.identity).toEqual({ host: "bun", tenant: "default", conversationID: scope("default").address })
  } finally {
    if (host) await host.close()
    setSystemTime()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("private Fetch: shared public one-time approval uses SDK polling and settles original prompt after restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-permission-once-"))
  const provider = permissionProvider()
  let host: Awaited<ReturnType<typeof launch>> | undefined
  let turnID = ""
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launch(directory, "approval", provider)
    const scope = host.scopes.find(item => item.tenant === "default")
    if (!scope) throw new Error("Missing approval fixture scope")
    const developerToken = scope.binding.developerToken
    const approvalToken = scope.binding.permissionToken
    if (!approvalToken) throw new Error("Missing separately bound permission token")
    const currentScope = () => {
      const found = host?.scopes.find(item => item.tenant === "default")
      if (!found) throw new Error("Missing reopened approval fixture scope")
      return found
    }
    const hostRef = () => {
      if (!host) throw new Error("Approval fixture is closed")
      return host
    }
    const inspect = async () => {
      const current = currentScope()
      const state = await new ConversationStore(current.actor.storage).get()
      const ledger = await current.ledger.transaction(tx => tx.list({ limit: 1000 }))
      const receipts = await current.actor.transaction(tx => tx.list({ prefix: "permissionDecision:", limit: 1000 }))
      const turn = state.turns?.find(item => item.id === turnID)
      if (turn?.state !== "completed") return
      expect([...receipts.values()]).toMatchObject([{
        turnID, requestID: "req_once", sessionID: "ses_default", decision: "allow_once", outcome: "sent",
      }])
      return {
        turnState: turn.state, ...approvalLedger(ledger, current.address, turn),
        decisionReceipts: receipts.size,
        providerPrompts: provider.prompts, replies: provider.replies, liveGets: provider.liveGets,
      }
    }
    const evidence = await exercisePermissionOnce({
      readerToken: provider.readerToken, foreignToken: token("second"),
      reply: credential => hostRef().fetch(sessionRequest(scope.tenant, credential, "turns/" + encodeURIComponent(turnID) + "/reply")),
      identity: { host: "bun", tenant: scope.tenant, conversationID: scope.address },
      developerToken, approvalToken,
      submit: async () => {
        const response = await hostRef().fetch(sessionRequest(scope.tenant, developerToken, "messages", { body: input }))
        const receipt = await response.clone().json() as { turn?: { id?: string } }
        turnID = receipt.turn?.id ?? ""
        return response
      },
      async waitForSdkPolledPermission() {
        for (let attempt = 0; attempt < 200; attempt++) {
          const state = await new ConversationStore(currentScope().actor.storage).get()
          if (state.pending?.req_once === "ses_default") return {
            id: "req_once", sessionID: "ses_default", action: "fixture.read", resources: [input.text],
          }
          await Bun.sleep(50)
        }
        throw new Error("SDK permission polling did not persist the live request")
      },
      approve: (id, credential, body) => hostRef().fetch(sessionRequest(scope.tenant, credential,
        `permissions/${id}`, { body })),
      async waitForSettledUsage() {
        for (let attempt = 0; attempt < 300; attempt++) {
          const result = await inspect()
          if (result) return result
          await Bun.sleep(50)
        }
        throw new Error("Approved original prompt did not settle")
      },
      async restart() {
        await hostRef().close()
        host = await launch(directory, "approval", provider)
      },
      async inspectAfterRestart() {
        await verifyPublicStatus(turnID, "settled", await hostRef().fetch(sessionRequest(scope.tenant, developerToken, "turns/" + turnID)))
        const recovered = await inspect()
        if (!recovered) throw new Error("Missing completed turn after restart")
        return recovered
      },
    })
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, evidence))
    expect(evidence.identity).toEqual({ host: "bun", tenant: scope.tenant, conversationID: scope.address })
  } finally {
    if (host) await host.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("private Fetch: shared expired permission clears pending then returns unknown without reply or settlement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-permission-expired-"))
  const provider = permissionProvider()
  let host: Awaited<ReturnType<typeof launch>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launch(directory, "approval", provider)
    const scope = host.scopes.find(item => item.tenant === "default")
    if (!scope) throw new Error("Missing expired permission fixture scope")
    const developerToken = scope.binding.developerToken
    const approvalToken = scope.binding.permissionToken
    if (!approvalToken) throw new Error("Missing separately bound permission token")
    const currentScope = () => {
      const found = host?.scopes.find(item => item.tenant === "default")
      if (!found) throw new Error("Missing reopened expired permission fixture scope")
      return found
    }
    const hostRef = () => {
      if (!host) throw new Error("Expired permission fixture is closed")
      return host
    }
    const result = await exerciseExpiredPermission({
      identity: { host: "bun", tenant: scope.tenant, conversationID: scope.address },
      developerToken, approvalToken,
      foreignToken: token("second"),
      submit: () => hostRef().fetch(sessionRequest(scope.tenant, developerToken, "messages", { body: input })),
      async waitForSdkPolledPermission() {
        for (let attempt = 0; attempt < 200; attempt++) {
          const state = await new ConversationStore(currentScope().actor.storage).get()
          if (state.pending?.req_once === "ses_default") {
            return { id: "req_once", sessionID: "ses_default", action: "fixture.read", resources: [input.text] }
          }
          await Bun.sleep(50)
        }
        throw new Error("SDK permission polling did not persist the live request")
      },
      expireProvider: () => { provider.expired = true },
      approve: (id, credential, body) => hostRef().fetch(sessionRequest(scope.tenant, credential,
        `permissions/${id}`, { body })),
      async inspect(requestID) {
        const current = currentScope()
        const state = await new ConversationStore(current.actor.storage).get()
        const ledger = await current.ledger.transaction(tx => tx.list({ limit: 1000 }))
        const scoped = scopedAccountingRows(ledger, current.address)
        const receipts = await current.actor.transaction(tx => tx.list({ prefix: "permissionDecision:", limit: 1000 }))
        const matching = [...receipts.values()].filter(value => {
          if (!value || typeof value !== "object" || !("requestID" in value)) return false
          return value.requestID === requestID
        })
        return {
          pending: state.pending?.[requestID],
          receiptsForRequest: matching.length,
          blockedNotPendingReceipts: matching.filter(value =>
            !!value && typeof value === "object" && "outcome" in value && value.outcome === "blocked" &&
            "reasonCode" in value && value.reasonCode === "not_pending").length,
          providerPrompts: provider.prompts,
          providerReplies: provider.replies,
          usageRows: [...scoped.keys()].filter(key => key.startsWith("usage:")).length,
          settledReservations: [...scoped.keys()].filter(key => key.startsWith("reservation-retired:")).length,
          turnSettled: state.turns?.some(turn => turn.state === "completed") ?? false,
        }
      },
      async restart() {
        await hostRef().close()
        host = await launch(directory, "approval", provider)
      },
    })
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, result))
    expect(result.identity).toEqual({ host: "bun", tenant: scope.tenant, conversationID: scope.address })
  } finally {
    if (host) await host.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("private Fetch: shared lost approval acknowledgement clears pending on typed-missing duplicate", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-permission-lost-ack-"))
  const provider = { ...permissionProvider(), lostReply: true }
  let host: Awaited<ReturnType<typeof launch>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launch(directory, "approval", provider)
    const scope = host.scopes.find(item => item.tenant === "default")
    if (!scope) throw new Error("Missing lost-ack permission fixture scope")
    const developerToken = scope.binding.developerToken
    const approvalToken = scope.binding.permissionToken
    if (!approvalToken) throw new Error("Missing separately bound permission token")
    const currentScope = () => {
      const found = host?.scopes.find(item => item.tenant === "default")
      if (!found) throw new Error("Missing reopened lost-ack permission fixture scope")
      return found
    }
    const hostRef = () => {
      if (!host) throw new Error("Lost-ack permission fixture is closed")
      return host
    }
    const result = await exerciseLostAckPermission({
      identity: { host: "bun", tenant: scope.tenant, conversationID: scope.address },
      developerToken, approvalToken,
      foreignToken: token("second"),
      submit: () => hostRef().fetch(sessionRequest(scope.tenant, developerToken, "messages", { body: input })),
      async waitForSdkPolledPermission() {
        for (let attempt = 0; attempt < 200; attempt++) {
          const state = await new ConversationStore(currentScope().actor.storage).get()
          if (state.pending?.req_once === "ses_default") {
            return { id: "req_once", sessionID: "ses_default", action: "fixture.read", resources: [input.text] }
          }
          await Bun.sleep(50)
        }
        throw new Error("SDK permission polling did not persist the live request")
      },
      approve: (id, credential, body) => hostRef().fetch(sessionRequest(scope.tenant, credential,
        `permissions/${id}`, { body })),
      async inspect(requestID) {
        const current = currentScope()
        const state = await new ConversationStore(current.actor.storage).get()
        const ledger = await current.ledger.transaction(tx => tx.list({ limit: 1000 }))
        const scoped = scopedAccountingRows(ledger, current.address)
        const receipts = await current.actor.transaction(tx => tx.list({ prefix: "permissionDecision:", limit: 1000 }))
        const matching = [...receipts.values()].filter(value => {
          if (!value || typeof value !== "object" || !("requestID" in value)) return false
          return value.requestID === requestID
        })
        return {
          pending: state.pending?.[requestID],
          receiptsForRequest: matching.length,
          unknownDispatchReceipts: matching.filter(value =>
            !!value && typeof value === "object" && "outcome" in value && value.outcome === "unknown" &&
            "reasonCode" in value && value.reasonCode === "dispatch_unknown").length,
          blockedNotPendingReceipts: matching.filter(value =>
            !!value && typeof value === "object" && "outcome" in value && value.outcome === "blocked" &&
            "reasonCode" in value && value.reasonCode === "not_pending").length,
          providerPrompts: provider.prompts,
          providerReplies: provider.replies,
          usageRows: [...scoped.keys()].filter(key => key.startsWith("usage:")).length,
          settledReservations: [...scoped.keys()].filter(key => key.startsWith("reservation-retired:")).length,
          turnSettled: state.turns?.some(turn => turn.state === "completed") ?? false,
        }
      },
      async restart() {
        await hostRef().close()
        host = await launch(directory, "approval", provider)
      },
    })
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, result))
    expect(result.identity).toEqual({ host: "bun", tenant: scope.tenant, conversationID: scope.address })
  } finally {
    if (host) await host.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("private Fetch: shared SSE reconnect preserves exact replay, retention reset and read isolation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-event-reconnect-"))
  const provider = permissionProvider()
  let host: Awaited<ReturnType<typeof launch>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launch(directory, "approval", provider)
    const scope = host.scopes.find(item => item.tenant === "default")
    if (!scope) throw new Error("Missing event reconnect fixture scope")
    const identity = { host: "bun" as const, tenant: scope.tenant, conversationID: scope.address }
    const active = () => {
      if (!host) throw new Error("Event reconnect fixture is closed")
      return host
    }
    const result = await exerciseEventReconnect({
      identity,
      developerToken: token(scope.tenant),
      readerToken: scope.binding.readerToken ?? "",
      foreignToken: token("second"),
      submit: () => active().fetch(sessionRequest(scope.tenant, token(scope.tenant), "messages", { body: input })),
      emit: async events => {
        for (const event of events) await active().emit(scope.tenant, event)
      },
      events: (credential, cursor) => active().fetch(sessionRequest(scope.tenant, credential, "events", {
        headers: cursor === undefined ? undefined : { "last-event-id": cursor },
      })),
      async restart() {
        await active().close()
        host = await launch(directory, "approval", provider)
      },
      inspect: async () => {
        const current = active().scopes.find(item => item.tenant === scope.tenant)
        if (!current) throw new Error("Missing reopened event reconnect scope")
        const ledger = await current.ledger.transaction(tx => tx.list({ limit: 1000 }))
        const scoped = scopedAccountingRows(ledger, current.address)
        return {
          providerPrompts: provider.prompts,
          accounting: JSON.stringify([...scoped.entries()].sort(([left], [right]) => left.localeCompare(right))),
        }
      },
    })
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, result))
    expect(result.identity).toEqual(identity)
  } finally {
    if (host) await host.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 30_000)

test("private Fetch: shared authenticated read-only turn list survives restart without dispatch", async () => {
  const directory = await mkdtemp(join(tmpdir(), "port-turn-list-"))
  const provider = permissionProvider()
  let host: Awaited<ReturnType<typeof launch>> | undefined
  try {
    await provisionStandaloneConversationStorage(directory)
    host = await launch(directory, "approval", provider)
    const scope = host.scopes.find(item => item.tenant === "default")
    if (!scope) throw new Error("Missing turn-list fixture scope")
    const identity = { host: "bun" as const, tenant: scope.tenant, conversationID: scope.address }
    const result = await exerciseTurnList({
      identity,
      developerToken: token(scope.tenant),
      readerToken: scope.binding.readerToken ?? "",
      foreignToken: token("second"),
      submit: () => active().fetch(sessionRequest(scope.tenant, token(scope.tenant), "messages", { body: input })),
      list: credential => active().fetch(sessionRequest(scope.tenant, credential, "turns")),
      missing: () => active().fetch(sessionRequest(scope.tenant, scope.binding.readerToken ?? "", "turns/not-a-turn")),
      async restart() {
        await active().close()
        host = await launch(directory, "approval", provider)
      },
      prompts: () => provider.prompts,
    })
    const run = process.env.CONFORMANCE_RUN
    if (run) console.log(workflowLine(run, result))
    expect(result.identity).toEqual(identity)
  } finally {
    if (host) await host.close()
    await rm(directory, { recursive: true, force: true })
  }

  function active() {
    if (!host) throw new Error("Turn-list fixture is closed")
    return host
  }
})

async function interrupt(directory: string, mode: "submit" | "interrupt") {
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install",
    join(import.meta.dir, "fixtures/port-host.ts"), directory, mode], { env: {}, stderr: "inherit", stdout: "ignore" })
  const timeout = setTimeout(() => child.kill("SIGTERM"), 15_000)
  try {
    await child.exited
    expect(child.signalCode).toBe("SIGKILL")
  } finally { clearTimeout(timeout) }
}

type Scope = Awaited<ReturnType<typeof launch>>["scopes"][number]

async function waitForOutcome(store: ConversationStore, actor: Scope["actor"], mode: "unknown" | "settle") {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    const state = await store.get()
    if (mode === "settle" && state.turns?.[0]?.state === "completed" && !state.budgetReservation) return state
    if (mode === "unknown" && unresolvedDispatch(state)) {
      const jobs = await actor.transaction(tx => standaloneSessionJobs(tx).pending())
      if (jobs.some(job => job.payload.reason === "dispatch-outcome-unknown")) return state
    }
    await Bun.sleep(50)
  }
  throw new Error("No autonomous " + mode + " outcome: " + JSON.stringify(await store.get()))
}

for (const mode of ["settle", "unknown"] as const) {
  test("private Fetch: committed queue → process loss → autonomous " + mode + " → reconnect", async () => {
    const directory = await mkdtemp(join(tmpdir(), "port-join-"))
    let host
    try {
      await provisionStandaloneConversationStorage(directory)
      await interrupt(directory, "submit")
      for (const tenant of ["default", "second"]) {
        expect(await Bun.file(accepted(directory, tenant)).exists()).toBe(false)
      }
      if (mode === "unknown") await interrupt(directory, "interrupt")
      const current = host = await launch(directory, mode)
      // Read-only witnesses. Neither actor gets traffic until both outcomes exist.
      const outcomes = await Promise.all(current.scopes.map(async scope => {
        const { tenant, actor } = scope
        const { turn, wake } = JSON.parse(await readFile(join(directory, tenant + ".receipt"), "utf8")) as {
          turn: TurnRecord; wake: StandaloneSessionWake
        }
        const store = new ConversationStore(actor.storage)
        const state = await waitForOutcome(store, actor, mode)
        expect(state.turns).toHaveLength(1)
        expect(state.turns?.[0]).toMatchObject({ id: turn.id, digest: turn.digest })
        const owner = JSON.parse(await readFile(join(directory, tenant + ".reserved"), "utf8")) as ReleaseUsageInput
        const operation = owner.reservationID
        expect(owner.conversationID).toBe(scope.address)
        expect(state.turns?.[0]?.reservationID).toBe(operation)
        const observation = JSON.parse(await readFile(join(directory, tenant + ".observation"), "utf8")) as StandaloneSessionWake
        expect(observation.payload.reservationID).toBe(operation)
        expect(await readFile(accepted(directory, tenant), "utf8")).toBe("msg_" + operation + "\n")
        if (mode === "unknown") {
          expect(unresolvedDispatch(state)).toMatchObject({ operationID: operation, outcome: "unknown" })
        } else {
          expect((await store.readTurnOutput(turn.id))?.reply).toBe(tenant + " final")
        }
        return { ...scope, turn, wake, operation, owner, observation, currentTurn: state.turns?.[0] }
      }))
      expect(new Set(outcomes.map(o => o.turn.id)).size).toBe(2)
      expect(new Set(outcomes.map(o => o.operation)).size).toBe(2)
      for (const { tenant, actor, ledger, turn, wake, operation, owner, observation, currentTurn } of outcomes) {
        const other = tenant === "default" ? "second" : "default"
        const send = (action: string, body?: unknown) =>
          current.fetch(sessionRequest(tenant, token(tenant), action, { body, headers: { "last-event-id": "0" } }))
        expect((await current.fetch(sessionRequest(tenant, token(other), "turns/" + turn.id))).status).toBe(401)
        const peer = await current.fetch(sessionRequest(tenant, token(other), "messages/replay", { body: input }))
        expect(peer.status).toBe(401)
        const rows = () => ledger.transaction(tx => tx.list({ limit: 1000 }))
        const inventory = await rows()
        const phase = mode === "settle" ? "settled" : "held"
        expect(Date.now()).toBeGreaterThanOrEqual(observation.time)
        const delayed = prepareObservation({ ...actor.storage, transaction: actor.transaction }, observation,
          async sessionID => [{ sessionID, type: "user", id: "msg_" + operation }], new AbortController().signal)
        const late = actor.transaction(async tx => {
          const jobs = standaloneSessionJobs(tx)
          const before = await jobs.pending()
          expect(await jobs.acknowledge(wake.kind, wake.token)).toBe(false)
          expect(await jobs.pending()).toEqual(before)
        })
        const [replay, retry, events] = await Promise.all([send("messages/replay", input), send("messages", input), send("events"), late])
        const prompts = (await readFile(accepted(directory, tenant), "utf8")).trim().split("\n")
        const text = await qualifyReconnect({
          queued: turn, current: currentTurn, owner, prompts, phase, inventory, peer, replay, retry,
          status: await send("turns/" + turn.id),
          events,
        })
        expect(await delayed).toBe("stale")
        assertNoAccountingWrite(inventory, await rows())
        expect(text).not.toContain(other + " final")
        if (mode === "settle") {
          expect(text.match(/event: settled/g)).toHaveLength(1)
          expect(text).toContain(turn.id)
          expect(text).toContain(tenant + " final")
        } else {
          expect(text).not.toContain("event: settled")
        }
        expect(await readFile(accepted(directory, tenant), "utf8")).toBe("msg_" + operation + "\n")
        expect(await readFile(join(directory, tenant + ".reserved"), "utf8")).toBe(JSON.stringify(owner) + "\n")
      }
    } finally {
      await host?.close()
      await rm(directory, { recursive: true, force: true })
    }
  }, 35_000)
}
