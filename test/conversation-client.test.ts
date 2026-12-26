import { expect, test } from "vitest"
import { ClientError } from "@opencode/client"
import { AccountingPolicyError } from "../src/accounting-policy.js"
import { countFailure, decide, imageBinding, pendingSync, recycleClient, releaseStopped, Step, syncBlocked } from "../src/blood/conversation-client.js"
import { IdleClosePendingError } from "../src/conversation/idle-close.js"
import { ProviderRepairError } from "../src/conversation/provider-repair.js"
import { WorkspaceMaintenanceError } from "../src/conversation/workspace-lifecycle.js"
import { WorkspaceRepositoryConflictError } from "../src/workspace-repository.js"

function unexpected(): never { throw new Error("unexpected read") }

test("policy errors skip message inspection; lookalikes do not qualify", () => {
  for (const error of [new AccountingPolicyError("x"), new IdleClosePendingError(), new WorkspaceRepositoryConflictError(),
    new ProviderRepairError("x"), new WorkspaceMaintenanceError()]) {
    Object.defineProperty(error, "message", { get: unexpected })
    expect(countFailure(error, true)).toBe(false)
  }
  expect(countFailure({ name: "ProviderRepairError", get message() { return unexpected() } }, true)).toBe(true)
  expect(countFailure({ reason: "Transport" }, false)).toBe(false)
})

test("transport is inspected only on opt-out, then slow readiness is exempt", () => {
  const error = new ClientError("Transport")
  expect(countFailure(error, false)).toBe(true)
  error.message = "container did not become ready yet"
  expect(countFailure(error, false)).toBe(false)
  Object.defineProperty(error, "reason", { get: unexpected })
  expect(countFailure(error, true)).toBe(false)
  expect(() => countFailure(error, false)).toThrow("unexpected read")
  const rejected = new ClientError("UnexpectedStatus")
  Object.defineProperty(rejected, "message", { get: unexpected })
  expect(countFailure(rejected, false)).toBe(false)
})

test("recycle threshold and replacement runtime guards", () => {
  expect([1, 2, 3].map(recycleClient)).toEqual([false, true, true])
  expect(decide(Step.Port, false)).toBe(Step.Refuse)
  expect(decide(Step.Port, true)).toBe(Step.Generation)
  expect(decide(Step.Generation, false)).toBe(Step.Refuse)
  expect(decide(Step.Generation, true)).toBe(Step.Invalidate)
  expect([false, true].map(releaseStopped)).toEqual([false, true])
})

test("image selection rejects unknown stored values without coercion", () => {
  expect([undefined, "evented", null, { toString: unexpected }].map(imageBinding))
    .toEqual([Step.Prepare, Step.Bind, Step.Refuse, Step.Refuse])
})

test("sync skips later getters when blocked and considers each pending result", () => {
  const state = { seen: [], pending: {} }
  expect(syncBlocked({ ...state, phase: "running", get queue() { return unexpected() } }, unexpected)).toBe(true)
  expect(syncBlocked(state, () => false)).toBe(false)
  for (let i = 0; i < 4; i++) expect(pendingSync([i === 0, i === 1, i === 2])).toBe(i < 3)
})
