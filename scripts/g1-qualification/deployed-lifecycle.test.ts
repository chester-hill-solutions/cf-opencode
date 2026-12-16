import { describe, expect, test } from "bun:test"
import { createDeployedLifecycle } from "./deployed-lifecycle"
import { CfCliR2Mutation, r2ObjectDeleteArgs, r2ObjectsListArgs } from "./deployed-lifecycle-storage"
import { HttpClient } from "./http"
import {
  checkpointDiagnosticFields, checkpointRecorded, historyPreserved, safeErrorReason, safeResponseDiagnostic,
  turnAccepted, turnView,
} from "./lifecycle-mutation"
import { OBSERVED_KEY_ALLOWLIST } from "./receipt"
import type { SuiteContext } from "./runner"

const fixture = {
  runID: "g1q-testrun",
  tenants: { a: { id: "ta", slackTeamID: "TA" }, b: { id: "tb", slackTeamID: "TB" } },
  agents: { a1: { tenantID: "ta", agentID: "a1" } },
} as unknown as SuiteContext["fixture"]

function fakeHttp(handler: (request: Request) => Response): HttpClient {
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(new Request(input, init))) as typeof fetch
  return new HttpClient({ baseUrl: "https://staging.example.test", fetchImpl })
}

describe("deployed lifecycle mutation seams", () => {
  test("settles a provider-free turn through product turns APIs", async () => {
    const bodies: unknown[] = []
    const client = fakeHttp(request => {
      const url = new URL(request.url)
      if (request.method === "POST" && url.pathname.endsWith("/messages")) {
        bodies.push(request.clone().json())
        return Response.json({ ok: true, queued: true, turn: { id: "turn_settled" } }, { status: 202 })
      }
      if (url.pathname.endsWith("/turns/turn_settled")) {
        return Response.json({ turn: { id: "turn_settled", state: "completed", sessionID: "ses_one" } })
      }
      if (url.pathname.endsWith("/turns")) {
        return Response.json({ phase: "idle", activeTurnID: null, queueDepth: 0, sessionID: "ses_one", turns: [] })
      }
      return Response.json({ error: "not found" }, { status: 404 })
    })
    const lifecycle = createDeployedLifecycle({
      client, operatorToken: "operator", fixture, settleMaxWaitMs: 2_000, pollMs: 1, idleCloseMaxWaitMs: 50,
    })
    const result = await lifecycle.settleIdleTurn?.("tenant:ta:agent:a1:CG1A1:test", {
      token: "tenant", text: "marker", idempotencyKey: "g1q-test-settle",
    })
    expect(result).toEqual({ status: 202, turnID: "turn_settled", sessionID: "ses_one", state: "completed" })
    expect(bodies).toHaveLength(1)
    const body = await (bodies[0] as Promise<Record<string, unknown>>)
    expect(body).toMatchObject({ delivery: "queue", idempotencyKey: "g1q-test-settle" })
    // Uses the staging-configured default (preflight pins it to the #642 fixture model).
    expect(body).not.toHaveProperty("model")
  })

  test("fails fast with bounded diagnostics when a settled turn did not complete", async () => {
    const client = fakeHttp(request => {
      const url = new URL(request.url)
      if (url.pathname.endsWith("/messages")) {
        return Response.json({ ok: true, queued: true, turn: { id: "turn_failed" } }, { status: 202 })
      }
      if (url.pathname.endsWith("/turns/turn_failed")) {
        return Response.json({ turn: {
          id: "turn_failed", state: "failed", admissionFailure: "model_unavailable",
          recovery: { available: false, fromTurnID: null, restored: false },
        } })
      }
      return Response.json({ phase: "idle", activeTurnID: null, queueDepth: 0, turns: [] })
    })
    const lifecycle = createDeployedLifecycle({ client, operatorToken: "operator", fixture, pollMs: 1 })
    const result = await lifecycle.settleIdleTurn?.("tenant:ta:agent:a1:CG1A1:test", {
      token: "tenant", text: "marker", idempotencyKey: "g1q-test-failed",
    })
    expect(result).toMatchObject({
      code: "turn_failed", reason: "model_unavailable", state: "failed", turnID: "turn_failed",
    })
  })

  test("maps failure responses to allowlisted tokens without raw bodies", () => {
    const diagnostic = safeResponseDiagnostic({
      status: 503, ok: false, headers: {}, latencyMs: 1, attempts: 1,
      json: { ok: false, error: "checkpoint failed; not recycling" },
    }, "recycle_restart")
    expect(diagnostic).toEqual({
      status: 503, code: "http_503", reason: "checkpoint_failed", stage: "recycle_restart",
    })
    const unresolved = safeResponseDiagnostic({
      status: 409, ok: false, headers: {}, latencyMs: 1, attempts: 1,
      json: { ok: false, error: "conversation has unresolved work; wait for it to settle before reset or delete" },
    }, "recycle_stop")
    expect(unresolved).toEqual({
      status: 409, code: "http_409", reason: "unresolved_work", stage: "recycle_stop",
    })
    expect(safeErrorReason(new Error("idle_close_timeout"))).toBe("timeout")
    const checkpoint = checkpointDiagnosticFields({
      status: 200, ok: true, headers: {}, latencyMs: 1, attempts: 1,
      json: { sourceRecovery: { checkpointPending: true, workspaceFailure: { phase: "state", reason: "quota" } } },
    })
    expect(checkpoint).toEqual({
      checkpointPending: true, checkpointFailurePhase: "state", checkpointFailureReason: "quota",
    })
    for (const key of ["checkpointPending", "checkpointFailurePhase", "checkpointFailureReason"]) {
      expect(OBSERVED_KEY_ALLOWLIST.has(key)).toBe(true)
    }
  })

  test("reports a bounded settle timeout instead of hanging", async () => {
    const client = fakeHttp(request => {
      const url = new URL(request.url)
      if (url.pathname.endsWith("/messages")) {
        return Response.json({ ok: true, queued: true, turn: { id: "turn_slow" } }, { status: 202 })
      }
      if (url.pathname.endsWith("/turns/turn_slow")) {
        return Response.json({ turn: { id: "turn_slow", state: "running" } })
      }
      return Response.json({ phase: "running", activeTurnID: "turn_slow", queueDepth: 0, turns: [] })
    })
    const lifecycle = createDeployedLifecycle({
      client, operatorToken: "operator", fixture, settleMaxWaitMs: 5, pollMs: 1,
    })
    const result = await lifecycle.settleIdleTurn?.("tenant:ta:agent:a1:CG1A1:test", {
      token: "tenant", text: "marker", idempotencyKey: "g1q-test-timeout",
    })
    expect(result?.code).toBe("turn_settle_timeout")
    expect(result?.state).toBe("running")
    expect(turnAccepted({ status: 202, turnID: "turn_slow", code: "turn_settle_timeout" })).toBe(false)
    expect(turnAccepted({ status: 200, turnID: "turn_done" })).toBe(true)
  })

  test("removes conversation checkpoint archives with the pinned cf CLI shape", async () => {
    expect(r2ObjectsListArgs("bucket", "workspaces/id/")).toEqual([
      "r2", "objects", "list", "--bucket-name", "bucket", "--prefix", "workspaces/id/",
    ])
    expect(r2ObjectDeleteArgs("bucket", "workspaces/id/workspace-1.tar.gz")).toEqual([
      "r2", "objects", "delete", "workspaces/id/workspace-1.tar.gz", "--bucket-name", "bucket", "--force",
    ])
    const calls: string[][] = []
    const cf = async (args: string[]): Promise<string> => {
      calls.push(args)
      if (args[2] === "list") {
        return JSON.stringify({ result: [
          { key: "workspaces/do-id/workspace-1.tar.gz" },
          { key: "workspaces/do-id/state-1.tar.gz" },
        ] })
      }
      return ""
    }
    const client = fakeHttp(request => {
      expect(new URL(request.url).pathname).toContain("/recovery")
      return Response.json({ conversationID: "do-id" })
    })
    const lifecycle = createDeployedLifecycle({
      client, operatorToken: "operator", fixture, r2Bucket: "g1q-test-bucket", cfStorage: cf,
    })
    const result = await lifecycle.removeCheckpointArchives?.("tenant:ta:agent:a1:CG1A1:test")
    expect(result).toEqual({ removed: 2, conversationID: "do-id" })
    expect(calls.map(args => args.slice(0, 3))).toEqual([
      ["r2", "objects", "list"], ["r2", "objects", "delete"], ["r2", "objects", "delete"],
    ])
  })

  test("R2 mutation adapter parses list output and rejects command failures", async () => {
    const mutation = new CfCliR2Mutation("bucket", async args => {
      if (args[2] === "list") return JSON.stringify([{ name: "workspaces/id/a" }])
      return ""
    })
    expect(await mutation.list("workspaces/id/")).toEqual(["workspaces/id/a"])
    expect(await mutation.remove(["workspaces/id/a"])).toBe(1)
    const failing = new CfCliR2Mutation("bucket", async () => { throw new Error("failed") })
    await expect(failing.list("prefix")).rejects.toThrow("failed")
  })

  test("turn history and turn status helpers use public /turns shapes", () => {
    expect(historyPreserved(["turn_b", "turn_a"], ["turn_c", "turn_b", "turn_a"])).toBe(true)
    expect(historyPreserved(["turn_b", "turn_a"], ["turn_c", "turn_a"])).toBe(false)
    expect(checkpointRecorded(undefined, 10)).toBe(true)
    expect(checkpointRecorded(10, 10)).toBe(true)
    expect(checkpointRecorded(10, 9)).toBe(false)
    const view = turnView({ json: { turn: {
      id: "turn_a", state: "running", sessionID: "ses_a", runtimeGeneration: "gen_a",
      accounting: { state: "held" }, cancellation: { requested: false, observedStop: false, settled: false },
      recovery: { available: false, fromTurnID: null, restored: false },
    } } })
    expect(view).toMatchObject({
      id: "turn_a", state: "running", sessionID: "ses_a", runtimeGeneration: "gen_a",
      accountingState: "held", recoveryReadable: true, recoveryRestored: false,
    })
  })
})
