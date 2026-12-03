import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test"
import { expect } from "vitest"
import { bytesToHex } from "../../src/control-auth"
import type { Env } from "../../src/env"
import worker from "../../src/index"
import type { WorkspaceCheckLocalReceipt } from "../../src/workspace-check"
import { parseWorkspaceCheckCollectorClaim, parseWorkspaceCheckExecution } from "../../src/workspace-check-dispatch"
import { verifyWorkspaceCheckSnapshot, type VerifiedWorkspaceCheckSnapshot } from "../../src/workspace-check-snapshot"

export function reviewedCheckConfiguration(channel: string) {
  return {
    CHECK_COLLECTOR_TOKEN: "synthetic-reviewed-check-collector-token",
    CHECK_COLLECTOR_ID: "2a6d1eee-e97f-44c7-a4d1-324caca03d73",
    CHECK_RUNNER_IMAGE_ID: `sha256:${"1".repeat(64)}`,
    CHECK_RUNNER_PLATFORM: "linux/amd64" as const,
    CHECK_RUNNER_TIMEOUT_MS: "1000",
    CHECK_SLACK_CHANNEL_ID: channel,
  }
}

/** Run the fixture oracle over what the actual collector route exported, then submit the evidence through that route. */
export async function completeReviewedCheck(input: {
  env: Env
  conversation: string
  channel: string
  commit: string
  tree: string
  verify(snapshot: VerifiedWorkspaceCheckSnapshot): void | Promise<void>
}) {
  const config = reviewedCheckConfiguration(input.channel)
  const origin = `https://harness.test/api/check-collector/conversations/${encodeURIComponent(input.conversation)}`

  async function call(path: string, body?: unknown): Promise<Response> {
    const context = createExecutionContext()
    const response = await worker.fetch(new Request(`${origin}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${config.CHECK_COLLECTOR_TOKEN}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), { ...input.env, ...config }, context)
    await waitOnExecutionContext(context)
    return response
  }

  const claimed = await call("/claim", {
    collectorID: config.CHECK_COLLECTOR_ID, claimRequestID: crypto.randomUUID(), imageID: config.CHECK_RUNNER_IMAGE_ID,
  })
  expect(claimed.status).toBe(200)
  const { claim } = await claimed.json<{ claim: unknown }>()
  const { attemptID, claimRequestID, collectorID, workspaceCheck: intent } = parseWorkspaceCheckCollectorClaim(claim)
  expect(intent).toMatchObject({ commitOID: input.commit, source: { treeOID: input.tree } })
  const attempt = `/attempts/${attemptID}`

  async function assertFresh() {
    const response = await call(`${attempt}/freshness`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ status: "current", observedCommitOID: input.commit, observedTreeOID: input.tree })
  }

  const source = await call(`${attempt}/source`)
  expect(source.status).toBe(200)
  const snapshot = await verifyWorkspaceCheckSnapshot(await source.json())
  expect(snapshot).toMatchObject({ commit: input.commit, tree: input.tree, snapshotSHA256: intent.source?.sourceSHA256,
    workspaceRepository: intent.binding })
  await assertFresh()
  const startedAt = Date.now()
  await input.verify(snapshot)
  const finishedAt = Date.now()
  await assertFresh()

  const emptyLog = { sha256: bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array()))),
    bytes: 0, capturedBytes: 0, truncated: false }
  const { requestID, expectedBindingID, commitOID, argv, imageID, timeoutMs } = intent
  const receipt: WorkspaceCheckLocalReceipt = {
    schemaVersion: 1, mode: "committed_only", provenance: "local_operator",
    request: { requestID, expectedBindingID, commitOID, argv, imageID, timeoutMs },
    binding: intent.binding, treeOID: snapshot.tree, sourceSHA256: snapshot.snapshotSHA256,
    platform: config.CHECK_RUNNER_PLATFORM, startedAt, finishedAt, outcome: "passed", exitCode: 0,
    cleanupConfirmed: true, freshness: { before: "matched", after: "matched" },
    worktreeChanges: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated",
    logs: { stdout: emptyLog, stderr: emptyLog },
  }
  const completed = await call(`${attempt}/complete`, {
    collectorID, claimRequestID, attemptID, receipt, logs: { stdoutBase64: "", stderrBase64: "" },
  })
  expect(completed.status).toBe(200)
  const { execution } = await completed.json<{ execution: unknown }>()
  expect(parseWorkspaceCheckExecution(execution)).toMatchObject({ requestID, status: "completed" })
  return requestID
}
