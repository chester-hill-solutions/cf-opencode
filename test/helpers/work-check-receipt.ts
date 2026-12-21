import { env } from "cloudflare:test"
import { expect } from "vitest"
import { parseWorkspaceCheckCollectorCompletion, type WorkspaceCheckCollectorClaim } from "../../src/workspace-check-dispatch"
import { workspaceCheckObservation } from "../../src/workspace-check"
import { completion } from "./check-completion"

const services = env as typeof env & { WORK_CHECK_IMAGE: string; WORK_CHECK_CASE: string; WORK_CHECK?: Fetcher }
export const checkerImage = services.WORK_CHECK_IMAGE
export const timeoutCheck = services.WORK_CHECK_CASE === "timeout"
export const failedCheck = services.WORK_CHECK_CASE === "failed"
export const cancelledCheck = services.WORK_CHECK_CASE === "cancelled"
const interruptedCheck = timeoutCheck || cancelledCheck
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

export async function checkCompletion(claim: WorkspaceCheckCollectorClaim, source: unknown) {
  if (!checkerImage) return completion(claim)
  if (!services.WORK_CHECK) throw new Error("Linux collector unavailable")
  const response = await services.WORK_CHECK.fetch("https://fixture/collect", {
    method: "POST", body: JSON.stringify({ claim, source }),
  })
  if (!response.ok) throw new Error("Linux collection failed")
  return parseWorkspaceCheckCollectorCompletion(await response.json())
}

export async function verifyWorkReceipt(stub: DurableObjectStub, original: string, successor: string,
  complete: Awaited<ReturnType<typeof checkCompletion>>) {
  const read = async (id: string) => {
    const response = await stub.fetch(`https://fixture/turns/${id}`)
    expect(response.status).toBe(200)
    return (await response.json<{ turn: { workspaceCheck?: unknown } }>()).turn
  }
  const turn = await read(original)
  const observed = workspaceCheckObservation(complete.receipt)
  expect(turn.workspaceCheck).toEqual(observed)
  expect(turn).toMatchObject({ accounting: { nativeExecution: { state: "pending" } } })
  expect(JSON.stringify(turn)).not.toContain("private-check-marker")
  expect((await read(successor)).workspaceCheck).toBeUndefined()
  if (checkerImage) console.log("Linux Work receipt", JSON.stringify({ original, successor, attemptID: complete.attemptID,
    requestID: observed.request.requestID, streams: observed.streams, outcome: observed.outcome, cleanup: observed.cleanup,
    exitCode: observed.exitCode, output: observed.output, nativeUsage: "pending" }))
}
