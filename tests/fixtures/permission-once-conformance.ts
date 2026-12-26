import { WORK_REPLY_CURSOR_HEADER } from "../../src/events"
import assert from "node:assert/strict"

export type OncePermission = Readonly<{
  id: string
  sessionID: string
  action: string
  resources: readonly string[]
}>

type Settlement = {
  turnState: string
  usageRows: number
  settledReservations: number
  decisionReceipts: number
  providerPrompts: number
  replies: number
  liveGets: number
}

export type OncePermissionHost = Readonly<{
  identity: Readonly<{ host: "worker" | "bun"; tenant: string; conversationID: string }>
  developerToken: string
  approvalToken: string
  readerToken: string
  foreignToken: string
  reply(token: string): Promise<Response>
  submit(): Promise<Response>
  waitForSdkPolledPermission(): Promise<OncePermission>
  approve(id: string, token: string, body: unknown): Promise<Response>
  waitForSettledUsage(): Promise<Settlement>
  restart(): Promise<void>
  inspectAfterRestart(): Promise<Settlement>
}>

async function retainedReply(host: OncePermissionHost) {
  const response = await host.reply(host.readerToken)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("cache-control"), "no-store")
  const cursor = response.headers.get(WORK_REPLY_CURSOR_HEADER)
  assert.ok(cursor && /^\d+$/.test(cursor), "retained reply needs a replay cursor")
  const body = await response.json() as { reply?: string }
  assert.equal(body.reply, host.identity.tenant + " final", "original assistant reply must be retained")
  const denied = await host.reply(host.foreignToken)
  assert.ok([401, 403, 404].includes(denied.status), "another tenant cannot read the original reply")
  assert.ok(!(await denied.text()).includes(host.identity.tenant + " final"))
  return Number(cursor)
}

/** Shared public-route one-time approval contract for deterministic hosts. */
export async function exercisePermissionOnce(host: OncePermissionHost) {
  const submitted = await host.submit()
  assert.ok(submitted.status === 200 || submitted.status === 202, "original prompt must be accepted")
  await submitted.arrayBuffer()
  const request = await host.waitForSdkPolledPermission()
  assert.ok(request.id && request.sessionID && request.action && request.resources.length > 0,
    "SDK poll must bind the pending request to its session, action and resources")

  const denied = await host.approve(request.id, host.developerToken, { decision: "once" })
  assert.ok([403, 404].includes(denied.status), "submitter credentials must not authorize approval")
  await denied.arrayBuffer()
  const invalid = await host.approve(request.id, host.approvalToken, { decision: "invalid" })
  assert.equal(invalid.status, 400, "unsupported permission decisions must be rejected")
  await invalid.arrayBuffer()
  const approved = await host.approve(request.id, host.approvalToken, { decision: "once" })
  assert.equal(approved.status, 200, "one-time approval must use the public route")
  await approved.arrayBuffer()

  const settled = await host.waitForSettledUsage()
  assert.equal(settled.turnState, "completed", "the original turn must finish after approval")
  assert.equal(settled.usageRows, 1, "the original prompt must settle exactly one usage row")
  assert.equal(settled.settledReservations, 1, "the original hold must retire exactly once")
  assert.equal(settled.decisionReceipts, 1, "the one-time decision must be recorded exactly once")
  assert.equal(settled.providerPrompts, 1, "the original prompt must be dispatched exactly once")
  assert.equal(settled.replies, 1, "the provider must receive exactly one approval reply")
  assert.equal(settled.liveGets, 1, "approval must validate the live SDK permission request")
  const cursor = await retainedReply(host)
  await host.restart()
  assert.ok(await retainedReply(host) >= cursor, "reply cursor regressed after restart")
  const recovered = await host.inspectAfterRestart()
  assert.deepEqual(recovered, settled, "terminal usage and one-time approval must survive restart")
  return Object.freeze({ version: 1, scenario: "public-permission-once-v2", retainedReply: true, foreignReplyDenied: true, identity: host.identity, ...recovered })
}
