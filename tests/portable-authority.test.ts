import { expect, test } from "bun:test"
import { checkpoint, inspect, preflight, type Episode, type Trusted } from "../bench/hybrid/authority/contract"
import { fixture } from "../bench/hybrid/authority/episode"

type Edit = (item: Episode[0], current: Trusted) => void
const denials: [string, Edit][] = [
  ["forged director", item => { item.instruction.principal = "other" }],
  ["substituted direction", item => { item.instruction.event = "different" }],
  ["substituted approval", item => { item.approval.event = "different" }],
  ["model claims approval", item => { item.approval.principal = item.actor }],
  ["actor swap", item => { item.actor = "other" }],
  ["forged authorizer", item => { item.grant.authority = "other" }],
  ["different tenant", item => { item.pin.tenant = "other" }],
  ["foreign scope", (_, { facts }) => { facts.actor.tenantID = "other" }],
  ["expanded capability", (_, { facts }) => { facts.grant.operations.push("publish") }],
  ["extra delegation", item => { Object.assign(item.grant, { depth: 2 }) }],
  ["wrong parent", item => { item.grant.parent = "other" }],
  ["expired lease", (_, { facts }) => { facts.now = facts.grant.expiresAt }],
  ["revoked grant", (_, { facts }) => { facts.grant.revoked = true }],
  ["revoked parent", (_, { facts }) => { facts.parent.revoked = true }],
  ["different audience", item => { item.grant.audience = "other" }],
  ["new policy revision", (_, { facts }) => { facts.policyRevision = "v2" }],
  ["stale revision", item => { item.pin.revision-- }],
  ["wrong resource", item => { item.grant.resource = "e".repeat(64) }],
  ["changed input", item => { item.pin.payload = "e".repeat(64) }],
  ["insufficient budget", (_, { facts }) => { facts.budget.reservedUSD = 0.1 }],
]

function request(item: Episode[0]) {
  const copy = structuredClone(item)
  copy.result = { callback: copy.pin, effect: "requested", usage: "held", output: null, check: null, review: null }
  return copy
}

for (const [name, edit] of denials) {
  test("deny " + name + " before simulated dispatch", async () => {
    const { rows, history } = await fixture()
    const next = request(rows[0])
    edit(next, history.trusted)
    await expect(preflight(next, history.trusted, { status: "new" })).rejects.toThrow()
  })
}

test("only the exact pending request is eligible for a new operation", async () => {
  const { rows: [prior], history } = await fixture()
  const next = request(prior)
  const evaluate = (patch: Partial<Episode[0]["result"]>) =>
    preflight({ ...next, result: { ...next.result, ...patch } }, history.trusted, { status: "new" })
  expect(await evaluate({})).toBe("eligible")
  const invalid: Partial<Episode[0]["result"]>[] = [
    { callback: { ...next.pin, generation: "late" } },
    { usage: "unknown" }, { usage: "settled" }, { effect: "unknown" }, { effect: "observed" },
    { output: prior.result.output }, { check: prior.result.check }, { review: prior.result.review },
  ]
  for (const patch of invalid) await expect(evaluate(patch)).rejects.toThrow("Expected a pending request")
})

test("same original intent only dispatches once, uncertain effects stay unresolved", async () => {
  const { rows: [prior], history } = await fixture()
  const next = request(prior)
  const evaluate = (lookup: Parameters<typeof preflight>[2]) => preflight(next, history.trusted, lookup)
  const decisions = [await evaluate({ status: "new" }), await evaluate({ status: "retained", prior })]
  expect(decisions).toEqual(["eligible", "replay"])
  expect(await evaluate({ status: "unknown" })).toBe("reconcile")
  const pending = request(prior)
  pending.result.effect = "unknown"
  expect(await evaluate({ status: "retained", prior: pending })).toBe("reconcile")
  const unpriced = structuredClone(prior)
  unpriced.result.usage = "unknown"
  unpriced.result.review = null
  expect(await evaluate({ status: "retained", prior: unpriced })).toBe("reconcile")
  const forged = structuredClone(prior)
  forged.result.review = null
  forged.result.output = "a".repeat(64)
  await expect(evaluate({ status: "retained", prior: forged })).rejects.toThrow("Unverified result")
  const delayed = structuredClone(prior)
  delayed.result.callback.generation = "stale"
  await expect(evaluate({ status: "retained", prior: delayed })).rejects.toThrow("Conflicting retry")
  pending.pin.generation = "other"
  await expect(evaluate({ status: "retained", prior: pending })).rejects.toThrow("Conflicting retry")
})

const invalid: [string, (rows: Episode) => void][] = [
  ["foreign unrelated attempt", ([, , other]) => { other.tenant = "other" }],
  ["alias of original attempt", ([item, , other]) => { other.attempt = item.pin.attempt }],
  ["substituted steer", ([, later]) => { later.event = "other" }],
  ["substituted rationale", ([item]) => { if (item.result.review) item.result.review.rationaleRef = "other" }],
  ["approval reused for steering", ([item, later]) => { later.event = item.approval.event }],
  ["review reused for steering", ([item, later]) => { if (item.result.review) later.event = item.result.review.event }],
  ["stale callback", ([item]) => { item.result.callback.generation = "late" }],
  ["sibling result", ([item, , sibling]) => { item.result.callback = sibling }],
  ["steer retargeted", ([, later]) => { later.parent = "other" }],
  ["wrong reviewer", ([item]) => { if (item.result.review) item.result.review.principal = item.actor }],
  ["stale output", ([item]) => { item.result.output = "e".repeat(64) }],
  ["other check", ([item]) => { item.result.check = "e".repeat(64) }],
  ["unsettled review", ([item]) => { item.result.usage = "held" }],
  ["claimed success", ([item]) => { item.result.effect = "unknown" }],
]

for (const [name, edit] of invalid) {
  test("even a matching commitment cannot validate " + name, async () => {
    const { rows, history, access } = await fixture()
    edit(rows)
    history.anchor = checkpoint(rows)
    await expect(inspect(rows, history, access, "inspect")).rejects.toThrow()
  })
}

test("anchor rejects rewriting, truncation and reordering after restart", async () => {
  const { rows, history, access } = await fixture()
  const read = (input: Episode) => inspect(input, history, access, "inspect")
  expect(await read(rows)).toMatchObject({ historicalVerdict: "accept", grantsAuthority: false })
  rows[1].event = "substituted"
  await expect(read(rows)).rejects.toThrow("commitment")
  rows.reverse()
  await expect(read(rows)).rejects.toThrow("Invalid episode")
  rows.pop()
  await expect(read(rows)).rejects.toThrow("Invalid episode")
})

test("read and export are separately authorized and do not re-open an expired or revoked grant", async () => {
  const { rows, history, access } = await fixture()
  await expect(inspect(rows, history, { ...access, inspect: false }, "inspect")).rejects.toThrow("Access denied")
  await expect(inspect(rows, history, { ...access, tenant: "other" }, "inspect")).rejects.toThrow("Access denied")
  await expect(inspect(rows, history, access, "export")).rejects.toThrow("Access denied")
  const current = structuredClone(history.trusted)
  current.facts.grant.revoked = true
  await expect(preflight(request(rows[0]), current, { status: "new" })).rejects.toThrow("Authority denied")
  for (const content of ["deleted", "redacted"] as const) {
    const exported = await inspect(rows, history, { ...access, export: true, content }, "export")
    expect(exported).toMatchObject({ historicalVerdict: "accept", canRecheckContent: false, grantsAuthority: false })
    for (const value of [rows[0].pin.payload, rows[0].pin.turn, rows[0].grant.decision, "decision-a"]) {
      expect(JSON.stringify(exported)).not.toContain(value)
    }
  }
})

test("a refusal identifies the reviewer but establishes no acceptance", async () => {
  const { rows, history, access } = await fixture()
  if (!rows[0].result.review) throw new Error("Missing review")
  rows[0].result.review.verdict = "refuse"
  history.trusted.events.verdict = "refuse"
  history.anchor = checkpoint(rows)
  expect(await inspect(rows, history, access, "inspect")).toMatchObject({
    historicalVerdict: "refuse", attribution: { reviewer: "fixture-reviewer", acceptor: "unknown" },
  })
  rows[0].result.review.verdict = "accept"
  history.anchor = checkpoint(rows)
  await expect(inspect(rows, history, access, "inspect")).rejects.toThrow("Reviewer mismatch")
})

test("a malformed retention label or private payload cannot reach the export", async () => {
  const { rows, history, access } = await fixture()
  const permission = { ...access, export: true }
  const malformed = Object.assign({}, permission, { content: "private-marker" })
  await expect(inspect(rows, history, malformed, "export")).rejects.toThrow(/^Access denied$/)
  Object.assign(rows[0].instruction, { prompt: "private-marker" })
  await expect(inspect(rows, history, permission, "export")).rejects.toThrow(/^Invalid episode$/)
})

test("an unresolved attempt has no implicit reviewer or settlement", async () => {
  const { rows, history, access } = await fixture()
  rows[0] = request(rows[0])
  rows[0].result.effect = "unknown"
  history.anchor = checkpoint(rows)
  expect(await inspect(rows, history, access, "inspect")).toMatchObject({
    historicalVerdict: "unreviewed", effect: "unknown", usage: "held", attribution: { executor: "unknown", reviewer: "unknown", acceptor: "unknown" },
  })
})

test("qualification reports incomplete attribution separately from the proposed example", () => {
  const command = [process.execPath, "--no-env-file", "bench/hybrid/authority/check.ts"]
  const run = Bun.spawnSync([...command, "--qualify", "--json"])
  expect(run.exitCode).toBe(1)
  expect(JSON.parse(run.stdout.toString())).toMatchObject({ currentHost: { qualified: false }, reference: { grantsAuthority: false } })
  expect(run.stderr.toString()).toContain("#502")
  expect(run.stderr.toString()).not.toContain(" at ")
  const rejected = Bun.spawnSync([...command, "never-echo-private-input"])
  expect(rejected.exitCode).toBe(2)
  expect(rejected.stderr.toString() + rejected.stdout.toString()).not.toContain("never-echo-private-input")
})

test("verified identities sharing roles keep a single alias and unknown identities never leak", async () => {
  const { rows, history, access } = await fixture()
  const review = rows[0].result.review
  if (!review) throw new Error("Missing review")
  history.trusted.reviewer = review.principal = rows[0].approval.principal
  history.anchor = checkpoint(rows)
  const report = await inspect(rows, history, access, "inspect")
  expect(report.attribution).toMatchObject({
    approver: "fixture-approver", reviewer: "fixture-approver", acceptor: "fixture-approver",
  })
  history.trusted.reviewer = review.principal = "private-marker"
  history.anchor = checkpoint(rows)
  await expect(inspect(rows, history, access, "export")).rejects.toThrow("Access denied")
  await expect(inspect(rows, history, access, "inspect")).rejects.toThrow(/^Unknown fixture principal$/)
})
