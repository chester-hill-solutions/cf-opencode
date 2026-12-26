import assert from "node:assert/strict"

export type ExpiredPermission = Readonly<{
  id: string
  sessionID: string
  action: string
  resources: readonly string[]
}>

export type ExpiredPermissionSnapshot = Readonly<{
  pending: string | undefined
  receiptsForRequest: number
  blockedNotPendingReceipts: number
  providerPrompts: number
  providerReplies: number
  usageRows: number
  settledReservations: number
  turnSettled: boolean
}>

export type ExpiredPermissionHost = Readonly<{
  identity: Readonly<{ host: "worker" | "bun"; tenant: string; conversationID: string }>
  developerToken: string
  approvalToken: string
  foreignToken: string
  submit(): Promise<Response>
  waitForSdkPolledPermission(): Promise<ExpiredPermission>
  expireProvider(): void | Promise<void>
  approve(id: string, token: string, body: unknown): Promise<Response>
  inspect(requestID: string): Promise<ExpiredPermissionSnapshot>
  restart(): Promise<void>
}>

const refusalStatuses = [401, 403, 404]
const unknownBody = { ok: false, error: "unknown request" }

/** Shared expired-permission contract for deterministic public-route hosts. */
export async function exerciseExpiredPermission(host: ExpiredPermissionHost) {
  const submitted = await host.submit()
  assert.ok(submitted.status === 200 || submitted.status === 202, "original prompt must be accepted")
  await submitted.arrayBuffer()
  const request = await host.waitForSdkPolledPermission()
  assert.ok(request.id && request.sessionID && request.action && request.resources.length > 0,
    "SDK poll must bind the pending request to its session, action and resources")

  const initial = await host.inspect(request.id)
  assert.equal(initial.pending, request.sessionID, "SDK poll must persist pending ownership")
  assert.deepEqual([initial.receiptsForRequest, initial.providerPrompts, initial.providerReplies],
    [0, 1, 0], "new work must start with one prompt, no reply and no decision receipt")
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

  await host.expireProvider()
  const first = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(first.status, 409, "first observed expiry must return conflict")
  const firstBody = await first.json() as { error?: string }
  assert.deepEqual(firstBody, { error: "not_pending" }, "first expiry must report not_pending")
  const expired = await host.inspect(request.id)
  assert.equal(expired.pending, undefined, "typed expiry must clear pending state")
  assert.deepEqual([expired.receiptsForRequest, expired.blockedNotPendingReceipts], [1, 1],
    "first expiry must persist exactly one blocked not_pending receipt")
  assert.deepEqual([expired.providerPrompts, expired.providerReplies], [1, 0],
    "expiry must not reply or send another prompt")
  assert.deepEqual([expired.usageRows, expired.settledReservations, expired.turnSettled], [0, 0, false],
    "expiry must not add usage or settle the turn")

  const retry = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(retry.status, 404, "retry after cleared pending must be unknown")
  const retryBody = await retry.json() as { ok?: boolean; error?: string }
  assert.deepEqual(retryBody, unknownBody, "unknown retry must use the public unknown shape")
  assert.deepEqual(await host.inspect(request.id), expired, "unknown retry must not change receipts, provider or settlement")

  await host.restart()
  const afterRestart = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(afterRestart.status, 404, "retry after restart must be unknown")
  const afterRestartBody = await afterRestart.json() as { ok?: boolean; error?: string }
  assert.deepEqual(afterRestartBody, unknownBody, "restart retry must use the public unknown shape")
  assert.deepEqual(await host.inspect(request.id), expired, "restart retry must preserve the expiry outcome")

  const missing = await host.approve("req_never", host.approvalToken, { decision: "once" })
  assert.equal(missing.status, 404, "never-existing request must be unknown")
  const missingBody = await missing.json() as { ok?: boolean; error?: string }
  assert.deepEqual(missingBody, unknownBody, "never-existing request must use the public unknown shape")
  assert.deepEqual(await host.inspect(request.id), expired,
    "never-existing request must not change the expired request outcome")

  return Object.freeze({
    version: 1,
    scenario: "public-permission-expired-v1",
    identity: host.identity,
    firstStatus: first.status,
    firstError: firstBody.error ?? "",
    pendingCleared: expired.pending === undefined,
    decisionReceipts: expired.receiptsForRequest,
    blockedNotPendingReceipts: expired.blockedNotPendingReceipts,
    providerPrompts: expired.providerPrompts,
    providerReplies: expired.providerReplies,
    usageRows: expired.usageRows,
    settledReservations: expired.settledReservations,
    turnSettled: expired.turnSettled,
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
