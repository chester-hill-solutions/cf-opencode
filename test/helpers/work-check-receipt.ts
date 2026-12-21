import { env } from "cloudflare:test"
import { expect } from "vitest"
import { parseWorkspaceCheckExecution, parseWorkspaceCheckCollectorCompletion, type WorkspaceCheckCollectorClaim, type WorkspaceCheckCollectorCompletion } from "../../src/workspace-check-dispatch"
import { handleCheckCollector } from "../../src/workspace-check-collector"
import type { Env } from "../../src/env"
import { workspaceCheckObservation } from "../../src/workspace-check"
import { completion } from "./check-completion"

const services = env as typeof env & { WORK_CHECK_IMAGE: string; WORK_CHECK_CASE: string; WORK_CHECK?: Fetcher }
const collectorToken = "test-work-receipt-collector-capability-0123456789"
export const checkerImage = services.WORK_CHECK_IMAGE
export const timeoutCheck = services.WORK_CHECK_CASE === "timeout" || services.WORK_CHECK_CASE === "ambiguous-stop"
export const failedCheck = services.WORK_CHECK_CASE === "failed"
export const cancelledCheck = services.WORK_CHECK_CASE === "cancelled"
export const ambiguousStopCheck = services.WORK_CHECK_CASE === "ambiguous-stop"
export const collectorLoss = services.WORK_CHECK_CASE === "collector-loss"
const interruptedCheck = timeoutCheck || cancelledCheck || collectorLoss
export const checkerFiles: { path: string; data: string }[] = [
  { path: "receipt.test.ts", data: `import { test, expect } from "bun:test"
test("selected revision", async () => {
  expect(await Bun.file("input.txt").text()).toBe("edited")
  const streams = [process.stdout, process.stderr]
  for (const stream of streams) stream.write("private-check-marker")
  ${interruptedCheck ? `const child = Bun.spawn(["/bin/sh", "-c", 'trap "" TERM; exec /bin/sleep 60'])
  await Bun.sleep(750)` : ""}
  for (const stream of streams) stream.write("x".repeat(131072))
  ${failedCheck ? 'expect("intentional repository failure").toBe("pass")' : ""}
  ${interruptedCheck ? "await child.exited" : ""}
}, 65000)` },
  { path: "build-entry.js", data: 'export const commandMatrixBuild = "build-ok"\n' },
]

export async function checkCompletion(claim: WorkspaceCheckCollectorClaim, source: unknown, lost: boolean) {
  if (!checkerImage && lost) return null
  if (!checkerImage) return completion(claim)
  if (!services.WORK_CHECK) throw new Error("Linux collector unavailable")
  const response = await services.WORK_CHECK.fetch("https://fixture/collect", {
    method: "POST", body: JSON.stringify({ claim, source }),
  })
  if (!response.ok) throw new Error("Linux collection failed")
  const result = await response.json() as { completion: unknown }
  if (lost) {
    expect(result).toEqual({ requestID: claim.workspaceCheck.requestID, attemptID: claim.attemptID, lost: true })
    return null
  }
  return parseWorkspaceCheckCollectorCompletion(result.completion)
}

async function cleanupWorkReceipt(requestID: string, attemptID: string) {
  if (!checkerImage || (!ambiguousStopCheck && !collectorLoss) || !services.WORK_CHECK) throw new Error("Linux ambiguous-stop cleanup is unavailable")
  const response = await services.WORK_CHECK.fetch("https://fixture/cleanup", {
    method: "POST", body: JSON.stringify({ requestID, attemptID }),
  })
  if (!response.ok) throw new Error("Linux Work cleanup proof unavailable")
  const proof = await response.json<Record<string, unknown>>()
  expect(proof).toEqual({ requestID, attemptID, sameHandle: true, removed: true, emptyCgroup: true, starts: 1 })
  return proof
}

export function workCollector(conversationID: string, claim: { collectorID: string; imageID: string }) {
  const configured = Object.assign(Object.create(env), {
    CHECK_COLLECTOR_TOKEN: collectorToken, OPERATOR_TOKEN: "different-test-operator-capability",
    CHECK_COLLECTOR_ID: claim.collectorID, CHECK_RUNNER_IMAGE_ID: claim.imageID,
    CHECK_RUNNER_TIMEOUT_MS: timeoutCheck ? "15000" : "30000", CHECK_RUNNER_PLATFORM: "linux/amd64",
  }) as Env
  return async (path: string, body: unknown) => {
    const url = "https://fixture/api/check-collector/conversations/" + encodeURIComponent(conversationID) + "/" + path
    const response = await handleCheckCollector(new Request(url, {
      method: "POST", headers: { authorization: `Bearer ${collectorToken}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }), configured)
    expect(response.status).toBe(200)
    return response.json<Record<string, unknown>>()
  }
}

export async function verifyWorkFence(claim: WorkspaceCheckCollectorClaim, complete: WorkspaceCheckCollectorCompletion | null,
  accepted: unknown, post: ReturnType<typeof workCollector>) {
  const { conversationKey, collectorID, claimRequestID, imageID, attemptID } = claim
  const { requestID } = claim.workspaceCheck
  if (complete) expect(complete.receipt).toMatchObject({ outcome: "cleanup_unknown", cleanupConfirmed: false, exitCode: null })
  const settings = env.SETTINGS.getByName("global")
  const url = "https://settings/check-collector-owner"
  const owner = async () => (await settings.fetch(url)).json<{ owner: unknown }>()
  const successor = { conversationKey, collectorID, claimRequestID: crypto.randomUUID(), imageID, claimedAt: Date.now() }
  const acquire = () => settings.fetch(url + "/acquire", { method: "POST", body: JSON.stringify(successor) })
  const held = await owner()
  expect(held).toMatchObject({ owner: { conversationKey, collectorID, claimRequestID, imageID } })
  expect((await acquire()).status).toBe(409)
  expect(await owner()).toEqual(held)

  const proof = checkerImage ? await cleanupWorkReceipt(requestID, attemptID) : undefined
  expect(await owner()).toEqual(held)
  const route = `attempts/${attemptID}`
  const reconcile = () => post(route + "/reconcile", { collectorID, claimRequestID, attemptID, cleanupConfirmed: true })
  const reconciled = await reconcile()
  expect(reconciled.execution).toEqual({ ...parseWorkspaceCheckExecution(accepted), cleanupReconciledAt: expect.any(Number) })
  expect(await owner()).toEqual({ owner: null })

  // A late original callback cannot release the next claim in the same conversation.
  expect((await acquire()).status).toBe(200)
  if (complete) {
    expect(await post(route + "/complete", complete)).toEqual(reconciled)
    expect(await owner()).toEqual({ owner: successor })
  }
  expect(await reconcile()).toEqual(reconciled)
  expect(await owner()).toEqual({ owner: successor })
  return proof
}

export async function verifyWorkReceipt(stub: DurableObjectStub, { original, successor }: { original: string; successor: string },
  claim: WorkspaceCheckCollectorClaim, complete: WorkspaceCheckCollectorCompletion | null) {
  const read = async (id: string) => {
    const response = await stub.fetch(`https://fixture/turns/${id}`)
    expect(response.status).toBe(200)
    return (await response.json<{ turn: { workspaceCheck?: unknown } }>()).turn
  }
  const turn = await read(original)
  const { requestID, expectedBindingID, commitOID, target } = claim.workspaceCheck
  const observed = complete ? workspaceCheckObservation(complete.receipt) : {
    request: { requestID, bindingID: expectedBindingID, commitOID, ...(target ? { target } : {}) },
    outcome: "unknown", exitCode: null, cleanup: "confirmed", streams: null, argv: "withheld", output: "redacted",
  }
  expect(turn.workspaceCheck).toEqual(observed)
  expect(turn).toMatchObject({ accounting: { nativeExecution: { state: "pending" } } })
  expect(JSON.stringify(turn)).not.toContain("private-check-marker")
  expect((await read(successor)).workspaceCheck).toBeUndefined()
  if (checkerImage) console.log("Linux Work receipt", JSON.stringify({ original, successor, attemptID: claim.attemptID,
    requestID: observed.request.requestID, streams: observed.streams, outcome: observed.outcome, cleanup: observed.cleanup,
    exitCode: observed.exitCode, output: observed.output, nativeUsage: "pending" }))
}
