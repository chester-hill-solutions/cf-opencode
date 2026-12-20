import { expect, test } from "bun:test"
import { checkpoint, inspect, type Episode } from "./contract"
import { fixture } from "./episode"

test("reconstructs a retained direction, authority, execution, steer, and independent review", async () => {
  const { rows, history, access } = await fixture()

  expect(await inspect(rows, history, access, "inspect")).toMatchObject({
    historicalVerdict: "accept",
    effect: "observed",
    usage: "settled",
    turnID: rows[0].pin.turn,
    policyRevision: history.trusted.facts.policyRevision,
    grantsAuthority: false,
    attribution: {
      director: "fixture-director",
      authorizer: "fixture-owner",
      approver: "fixture-approver",
      executor: "fixture-builder",
      steering: "fixture-editor",
      reviewer: "fixture-reviewer",
      acceptor: "fixture-reviewer",
    },
  })
})

test("rechecks current access for each read of the same retained receipt", async () => {
  const { rows, history, access } = await fixture()

  expect(await inspect(rows, history, access, "inspect")).toMatchObject({ historicalVerdict: "accept" })
  await expect(inspect(rows, history, { ...access, inspect: false }, "inspect")).rejects.toThrow("Access denied")
  await expect(inspect(rows, history, access, "export")).rejects.toThrow("Access denied")
  expect(await inspect(rows, history, { ...access, export: true }, "export")).toMatchObject({ historicalVerdict: "accept" })
  await expect(inspect(rows, history, { ...access, tenant: "other" }, "inspect")).rejects.toThrow("Access denied")
})

test("rejects a changed or missing retained steer even when the review remains intact", async () => {
  const { rows, history, access } = await fixture()
  const changed = structuredClone(rows) as Episode
  changed[1].principal = "other"
  const changedHistory = { ...history, anchor: checkpoint(changed) }
  await expect(inspect(changed, changedHistory, access, "inspect")).rejects.toThrow("Unrelated event")

  const missing = structuredClone(rows) as unknown[]
  missing.splice(1, 1)
  await expect(inspect(missing as Episode, history, access, "inspect")).rejects.toThrow()
})

test("rejects a changed retained review despite a refreshed fixture commitment", async () => {
  const { rows, history, access } = await fixture()
  const changed = structuredClone(rows) as Episode
  const changedReview = changed[0].result.review
  if (!changedReview) throw new Error("Fixture review is missing")
  changedReview.principal = "builder"
  const changedHistory = { ...history, anchor: checkpoint(changed) }

  await expect(inspect(changed, changedHistory, access, "inspect")).rejects.toThrow("Reviewer mismatch")
})

test("rejects stale authority facts and a receipt changed after retention", async () => {
  const { rows, history, access } = await fixture()
  const stale = structuredClone(history)
  stale.trusted.facts.now = stale.trusted.facts.grant.expiresAt
  await expect(inspect(rows, stale, access, "inspect")).rejects.toThrow("Authority denied")

  const mutated = structuredClone(rows) as Episode
  const retainedReview = mutated[0].result.review
  if (!retainedReview) throw new Error("Fixture review is missing")
  retainedReview.verdict = "refuse"
  await expect(inspect(mutated, history, access, "inspect")).rejects.toThrow("Receipt commitment mismatch")
})
