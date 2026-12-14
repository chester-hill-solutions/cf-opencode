import { env } from "cloudflare:test"
import { expect } from "vitest"
import { sha256Hex } from "../../src/control-auth"
import type { ObjectiveRecord, ObjectiveWrite } from "../../src/objective-record"
import type { AgentRef } from "../../src/tenancy"
import { agentSettingsName } from "../../src/vault"
import { orders } from "../../integrations/harness/objective-spec"

/** Save through the same Settings transaction as the signed-in Objective route. */
export async function saveRepositoryGoal(actor: AgentRef, owner: { userID: string; hash: string },
  objectiveID: string, spendCeilingUSD: number) {
  const { tenantID, agentID } = actor
  const subject = await sha256Hex(JSON.stringify(["objective-owner-v1", tenantID, agentID, owner.userID]))
  const settings = () => env.SETTINGS.getByName(agentSettingsName(actor))
  const store = (input: { write?: ObjectiveWrite; action?: object } = {}) => settings().fetch("https://settings/agent-objectives", {
    method: "POST", body: JSON.stringify({ tenantID, agentID, objectiveID, subject, writerHash: owner.hash, ...input }),
  })
  const write: ObjectiveWrite = { schemaVersion: 1, expectedRevision: 0, workOrder: orders.contract, spendCeilingUSD, unresolvedDecisions: [] }
  const saved = await store({ write })
  expect(saved.status).toBe(201)
  const { record } = await saved.json<{ record: ObjectiveRecord }>()
  expect(record.current).toMatchObject({ revision: 1, spendCeilingUSD, workOrder: write.workOrder })
  return { record, store, write, settings }
}
