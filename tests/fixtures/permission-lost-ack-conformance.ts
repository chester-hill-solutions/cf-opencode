import assert from "node:assert/strict"

export type LostAckPermission = Readonly<{
  id: string
  sessionID: string
  action: string
  resources: readonly string[]
}>

export type LostAckPermissionSnapshot = Readonly<{
  pending: string | undefined
  receiptsForRequest: number
  unknownDispatchReceipts: number
  blockedNotPendingReceipts: number
  providerPrompts: number
  providerReplies: number
  usageRows: number
  settledReservations: number
  turnSettled: boolean
}>

export type LostAckPermissionHost = Readonly<{
  identity: Readonly<{ host: "worker" | "bun"; tenant: string; conversationID: string }>
  developerToken: string
  approvalToken: string
  foreignToken: string
  submit(): Promise<Response>
  waitForSdkPolledPermission(): Promise<LostAckPermission>
  approve(id: string, token: string, body: unknown): Promise<Response>
  inspect(requestID: string): Promise<LostAckPermissionSnapshot>
  restart(): Promise<void>
}>

const refusalStatuses = [401, 403, 404]
const unknownBody = { ok: false, error: "unknown request" }

/** Shared lost-acknowledgement permission contract for deterministic public-route hosts. */
export async function exerciseLostAckPermission(host: LostAckPermissionHost) {
  const submitted = await host.submit()
  assert.ok(submitted.status === 200 || submitted.status === 202, "original prompt must be accepted")
  await submitted.arrayBuffer()
  const request = await host.waitForSdkPolledPermission()
  assert.ok(request.id && request.sessionID && request.action && request.resources.length > 0,
    "SDK poll must bind the pending request to its session, action and resources")

  const initial = await host.inspect(request.id)
  assert.equal(initial.pending, request.sessionID, "SDK poll must persist pending ownership")
  assert.deepEqual([initial.receiptsForRequest, initial.unknownDispatchReceipts, initial.blockedNotPendingReceipts],
    [0, 0, 0], "new work must start with no decision receipt")
  assert.deepEqual([initial.providerPrompts, initial.providerReplies], [1, 0],
    "new work must start with one prompt and no reply")
  assert.deepEqual([initial.usageRows, initial.settledReservations, initial.turnSettled],
    [0, 0, false], "waiting permission work must remain unsettled")

  const authDenied = await host.approve(request.id, host.developerToken, { decision: "once" })
  assert.ok(refusalStatuses.includes(authDenied.status), "submitter credentials must not authorize approval")
  await authDenied.arrayBuffer()
  assert.deepEqual(await host.inspect(request.id), initial, "auth refusal must have no durable or provider effect")

  const invalid = await host.approve(request.id, host.approvalToken, { decision: "invalid" })
  assert.equal(invalid.status, 400, "unsupported permission decisions must be rejected")
  await invalid.arrayBuffer()
  assert.deepEqual(await host.inspect(request.id), initial, "body refusal must have no durable or provider effect")

  const foreign = await host.approve(request.id, host.foreignToken, { decision: "once" })
  assert.ok(refusalStatuses.includes(foreign.status), "another tenant must not authorize approval")
  await foreign.arrayBuffer()
  assert.deepEqual(await host.inspect(request.id), initial, "cross-tenant refusal must have no durable or provider effect")

  const lost = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(lost.status, 503, "lost reply acknowledgement must report dispatch unknown")
  const lostBody = await lost.json() as { error?: string }
  assert.deepEqual(lostBody, { error: "permission_dispatch_unknown" }, "lost acknowledgement must not report success or refusal")
  const afterLost = await host.inspect(request.id)
  assert.equal(afterLost.pending, request.sessionID, "lost acknowledgement must retain pending ownership")
  assert.deepEqual([afterLost.receiptsForRequest, afterLost.unknownDispatchReceipts, afterLost.blockedNotPendingReceipts],
    [1, 1, 0], "lost acknowledgement must persist exactly one unknown dispatch receipt")
  assert.deepEqual([afterLost.providerPrompts, afterLost.providerReplies], [1, 1],
    "lost acknowledgement must send one prompt and one reply")
  assert.deepEqual([afterLost.usageRows, afterLost.settledReservations, afterLost.turnSettled],
    [0, 0, false], "lost acknowledgement must not infer usage or settlement")

  const duplicate = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(duplicate.status, 409, "typed-missing duplicate must clear pending as conflict")
  const duplicateBody = await duplicate.json() as { error?: string }
  assert.deepEqual(duplicateBody, { error: "not_pending" }, "typed-missing duplicate must report not_pending")
  const cleared = await host.inspect(request.id)
  assert.equal(cleared.pending, undefined, "authoritative typed missing must clear pending state")
  assert.deepEqual([cleared.receiptsForRequest, cleared.unknownDispatchReceipts, cleared.blockedNotPendingReceipts],
    [1, 1, 0], "first-write-wins must retain exactly one unknown dispatch receipt")
  assert.deepEqual([cleared.providerPrompts, cleared.providerReplies], [1, 1],
    "duplicate cleanup must not prompt or reply again")
  assert.deepEqual([cleared.usageRows, cleared.settledReservations, cleared.turnSettled],
    [0, 0, false], "duplicate cleanup must not add usage or settle the turn")

  const retry = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(retry.status, 404, "retry after cleared pending must be unknown")
  const retryBody = await retry.json() as { ok?: boolean; error?: string }
  assert.deepEqual(retryBody, unknownBody, "unknown retry must use the public unknown shape")
  assert.deepEqual(await host.inspect(request.id), cleared, "unknown retry must not change receipts, provider or settlement")

  await host.restart()
  const afterRestart = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(afterRestart.status, 404, "retry after restart must be unknown")
  const afterRestartBody = await afterRestart.json() as { ok?: boolean; error?: string }
  assert.deepEqual(afterRestartBody, unknownBody, "restart retry must use the public unknown shape")
  assert.deepEqual(await host.inspect(request.id), cleared, "restart retry must preserve the cleared outcome")

  const missing = await host.approve("req_never", host.approvalToken, { decision: "once" })
  assert.equal(missing.status, 404, "never-existing request must be unknown")
  const missingBody = await missing.json() as { ok?: boolean; error?: string }
  assert.deepEqual(missingBody, unknownBody, "never-existing request must use the public unknown shape")
  assert.deepEqual(await host.inspect(request.id), cleared,
    "never-existing request must not change the lost-ack request outcome")

  return Object.freeze({
    version: 1,
    scenario: "public-permission-lost-ack-v1",
    identity: host.identity,
    firstStatus: lost.status,
    firstError: lostBody.error ?? "",
    pendingRetainedAfterLost: afterLost.pending !== undefined,
    unknownDispatchReceipts: cleared.unknownDispatchReceipts,
    duplicateStatus: duplicate.status,
    duplicateError: duplicateBody.error ?? "",
    pendingCleared: cleared.pending === undefined,
    decisionReceipts: cleared.receiptsForRequest,
    blockedNotPendingReceipts: cleared.blockedNotPendingReceipts,
    providerPrompts: cleared.providerPrompts,
    providerReplies: cleared.providerReplies,
    usageRows: cleared.usageRows,
    settledReservations: cleared.settledReservations,
    turnSettled: cleared.turnSettled,
    retryStatus: retry.status,
    retryError: retryBody.error ?? "",
    restartRetryStatus: afterRestart.status,
    restartRetryError: afterRestartBody.error ?? "",
    missingStatus: missing.status,
    missingError: missingBody.error ?? "",
    authRefused: refusalStatuses.includes(authDenied.status),
    bodyRefused: invalid.status === 400,
    foreignRefused: refusalStatuses.includes(foreign.status),
  })
}
