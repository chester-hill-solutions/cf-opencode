import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openObjectiveReader, openObjectiveStow } from "../bench/hybrid/storage/objective-stow.mjs"
import { openContinuity } from "../scripts/repository-runtime/continuity"
import {
  admitObjectiveStore, objectiveStoreMapLimit, provisionObjectiveStore, readStoreAssociations,
  replaceObjectiveStore, resolveObjectiveStore, storeBinding,
} from "../scripts/repository-runtime/store-map"

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
type Row = Record<string, unknown>
// The written envelope hashes entries in the schema's field order.
const canonicalEntry = (entry: Row) => ({
  state: entry.state, identity: entry.identity, binding: entry.binding, storeID: entry.storeID,
  recordedAt: entry.recordedAt, associationSHA256: entry.associationSHA256,
  replaces: entry.replaces, replacedBy: entry.replacedBy,
})
const envelope = (sequence: number, entries: Row[]) =>
  digest(["objective-store-map-v1", sequence, entries.map(canonicalEntry)])
const refused = /Objective store unavailable/
const encoder = new TextEncoder()
const files = [
  { path: "consumer.json", mode: 0o644, data: encoder.encode('{"divisor":100}\n') },
  { path: "contract.json", mode: 0o644, data: encoder.encode('{"mills":1000}\n') },
]
const before = files.map(file => ({ ...file, data: encoder.encode(file.path === "contract.json" ? '{"cent":100}\n' : '{"divisor":100}\n') }))

const identity = (overrides: Record<string, string> = {}) => ({
  key: "tenant:runtime:agent:bound:contract",
  tenantID: "runtime",
  agentID: "bound",
  ownerHash: digest("owner"),
  objectiveID: crypto.randomUUID(),
  turnID: "turn_" + crypto.randomUUID(),
  approvalSHA256: digest("approval"),
  ...overrides,
})
const binding = (overrides: Record<string, string | null> = {}) => ({
  bindingID: crypto.randomUUID(),
  repository: "github.com/example/fixture",
  baseBranch: "main",
  workingBranch: "fixture/contract",
  baseCommit: "a".repeat(40),
  expectedBaseCommit: null,
  ...overrides,
})
const repository = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1 as const,
  bindingID: crypto.randomUUID(),
  status: "bound" as const,
  repository: "https://github.com/example/fixture",
  baseBranch: "main",
  workingBranch: "fixture/contract",
  baseCommit: "a".repeat(40),
  expectedBaseCommit: "a".repeat(40),
  ...overrides,
})
const planFor = (who: ReturnType<typeof identity>, receipt: ReturnType<typeof repository>) => ({
  tenantID: who.tenantID, agentID: who.agentID, key: who.key, ownerHash: who.ownerHash,
  runID: who.objectiveID, turnID: who.turnID, approvalSHA256: who.approvalSHA256,
  objectiveRevision: 1, branch: receipt.workingBranch, goal: digest("goal"),
  assignment: digest("assignment"), criteria: digest("criteria"), repository: receipt,
})
const planIdentity = (plan: ReturnType<typeof planFor>) => ({
  key: plan.key, tenantID: plan.tenantID, agentID: plan.agentID, ownerHash: plan.ownerHash,
  objectiveID: plan.runID, turnID: plan.turnID, approvalSHA256: plan.approvalSHA256,
})
async function sourceRun(run: string) {
  await mkdir(join(run, "source"), { recursive: true, mode: 0o700 })
  for (const file of files) await writeFile(join(run, "source", file.path), file.data, { mode: file.mode })
}
const associationDigest = (record: { identity: Row; binding: Row; storeID: string; recordedAt: number; replaces: null }) =>
  digest(["objective-store-association-v1", record.identity, record.binding, record.storeID, record.recordedAt, record.replaces])


async function controllerFixture(run: (controller: string) => Promise<void>) {
  const controller = await mkdtemp(join(tmpdir(), "objective-controller-"))
  try { await run(controller) } finally { await rm(controller, { recursive: true, force: true }) }
}

// A store prepared outside the mapping for an explicit replacement.
async function prepareStore(controller: string) {
  const storeID = crypto.randomUUID()
  const directory = join(controller, "stores", storeID)
  await mkdir(directory, { mode: 0o700, recursive: true })
  const store = await openObjectiveStow(directory, storeID)
  return { storeID, directory, store }
}

test("associates one retained Objective store with the verified identity and binding", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { storeID, store } = await provisionObjectiveStore(controller, who, bound)
  const parent = await store.seed(before)
  const operation = who.turnID + ":patch_contract"
  const selected = await store.edit(operation, parent.revisionID, files)
  await store.close()

  // A fresh resolution uses only the verified identity and binding, read-only.
  const resolved = await resolveObjectiveStore(controller, who, bound)
  expect(resolved.storeID).toBe(storeID)
  expect(resolved.directory).toBe(join(controller, "stores", storeID))
  const reader = await openObjectiveReader(resolved.directory, resolved.storeID)
  try {
    expect(await reader.lookup(operation)).toEqual({
      operationID: operation, parentRevision: parent.revisionID, revisionID: selected.revisionID, status: "committed",
    })
    expect(await reader.writes()).toBe(0)
  } finally { await reader.close() }
  expect((await readStoreAssociations(controller)).entries).toHaveLength(1)
}), 20_000)

test("refuses absent, unregistered and mismatched associations without effects", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is absent/)
  expect(await readdir(controller)).toEqual([])

  const { storeID, store } = await provisionObjectiveStore(controller, who, bound)
  await store.seed(before)
  await store.close()
  const mapBefore = await readFile(join(controller, "store-map.json"), "utf8")
  for (const change of [
    { key: "tenant:other:agent:bound:x" }, { tenantID: "other" }, { agentID: "other" },
    { ownerHash: digest("other") }, { objectiveID: crypto.randomUUID() },
    { turnID: "turn_other" }, { approvalSHA256: digest("other") },
  ]) {
    await expect(resolveObjectiveStore(controller, { ...who, ...change }, bound)).rejects.toThrow(/mapping is absent/)
  }
  for (const change of [{ bindingID: crypto.randomUUID() }, { baseCommit: "b".repeat(40) }, { baseBranch: "other" },
    { expectedBaseCommit: "b".repeat(40) }, { workingBranch: "other" }, { repository: "github.com/example/other" }]) {
    await expect(resolveObjectiveStore(controller, who, { ...bound, ...change })).rejects.toThrow(/mapping is absent/)
  }
  // An existing but unregistered legacy store is neither scanned nor adopted.
  const legacyID = crypto.randomUUID()
  const legacy = await openObjectiveStow(join(controller, "stores", legacyID), legacyID)
  await legacy.close()
  await expect(resolveObjectiveStore(controller, identity(), bound)).rejects.toThrow(/mapping is absent/)
  await expect(resolveObjectiveStore(controller, who, bound)).resolves.toMatchObject({ storeID })
  expect(await readFile(join(controller, "store-map.json"), "utf8")).toBe(mapBefore)
  const reopened = await openObjectiveReader(join(controller, "stores", legacyID), legacyID)
  expect(await reopened.writes()).toBe(0)
  await reopened.close()
}), 20_000)

test("refuses a tampered, malformed or substituted mapping record", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  const path = join(controller, "store-map.json")
  const record = JSON.parse(await readFile(path, "utf8")) as { sequence: number; entries: Record<string, unknown>[]; entriesSHA256: string }
  const original = record.entries[0]
  if (!original) throw new Error("Missing association")

  const altered = { ...original, storeID: crypto.randomUUID() }
  await writeFile(path, JSON.stringify({ ...record, entries: [altered] }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping digest changed/)

  await writeFile(path, JSON.stringify({ ...record, entries: [altered], entriesSHA256: envelope(record.sequence, [altered]) }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping digest changed/)

  const rebound = { ...original, binding: { ...(original.binding as object), baseCommit: "b".repeat(40) } }
  await writeFile(path, JSON.stringify({ ...record, entries: [rebound], entriesSHA256: envelope(record.sequence, [rebound]) }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping digest changed/)

  await writeFile(path, "{")
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is malformed/)
  await writeFile(path, JSON.stringify({ ...record, entries: [original, { ...original }] }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(refused)
}), 20_000)

test("refuses ambiguous current associations", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  const path = join(controller, "store-map.json")
  const record = JSON.parse(await readFile(path, "utf8")) as { sequence: number; entries: Record<string, unknown>[]; entriesSHA256: string }
  const first = record.entries[0]
  if (!first) throw new Error("Missing association")
  const secondStore = crypto.randomUUID()
  const directory = join(controller, "stores", secondStore)
  await mkdir(directory, { mode: 0o700 })
  await (await openObjectiveStow(directory, secondStore)).close()
  const recorded = {
    identity: first.identity, binding: first.binding, storeID: secondStore, recordedAt: Number(first.recordedAt), replaces: null,
  }
  const second = {
    ...first, ...recorded, state: "current", replacedBy: null,
    associationSHA256: digest(["objective-store-association-v1", recorded.identity, recorded.binding, recorded.storeID, recorded.recordedAt, recorded.replaces]),
  }
  const entries = [first, second]
  await writeFile(path, JSON.stringify({
    schemaVersion: 1, sequence: record.sequence, entries, entriesSHA256: envelope(record.sequence, entries),
  }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is ambiguous/)
}), 20_000)

test("refuses conflicting operation evidence across two stores and a substituted selection", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const first = await provisionObjectiveStore(controller, who, bound)
  const operation = who.turnID + ":patch_contract"
  const parentA = await first.store.seed(before)
  const selectedA = await first.store.edit(operation, parentA.revisionID, files)
  await first.store.close()

  // A second, independently provisioned store commits the same operation ID to a different pair.
  const other = identity()
  const second = await provisionObjectiveStore(controller, other, bound)
  const parentB = await second.store.seed(before)
  const selectedB = await second.store.edit(operation, parentB.revisionID, files)
  expect(selectedB.revisionID).not.toBe(selectedA.revisionID)
  expect(selectedB.parentRevision).not.toBe(selectedA.parentRevision)
  await second.store.close()

  const resolved = await resolveObjectiveStore(controller, who, bound)
  expect(resolved.storeID).toBe(first.storeID)
  const reader = await openObjectiveReader(resolved.directory, resolved.storeID)
  try {
    expect(await reader.lookup(operation)).toEqual({
      operationID: operation, parentRevision: parentA.revisionID, revisionID: selectedA.revisionID, status: "committed",
    })
    expect(await reader.writes()).toBe(0)
  } finally { await reader.close() }

  // The substituted store holds a valid but different committed pair for that operation.
  const substituted = await openObjectiveReader(join(controller, "stores", second.storeID), second.storeID)
  try {
    const outcome = await substituted.lookup(operation)
    expect(outcome).toEqual({ operationID: operation, parentRevision: parentB.revisionID, revisionID: selectedB.revisionID, status: "committed" })
    expect(outcome).not.toEqual({ operationID: operation, parentRevision: parentA.revisionID, revisionID: selectedA.revisionID, status: "committed" })
    expect(await substituted.writes()).toBe(0)
  } finally { await substituted.close() }
  // One store cannot be reassigned to another association.
  const current = await resolveObjectiveStore(controller, who, bound)
  await expect(replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: second.storeID, authorization: { associationSHA256: current.associationSHA256 },
  })).rejects.toThrow(/store already belongs to another association/)
  expect((await resolveObjectiveStore(controller, who, bound)).storeID).toBe(first.storeID)
}), 20_000)

test("requires explicit authorization for replacement and retains the prior association", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { storeID: firstID, store } = await provisionObjectiveStore(controller, who, bound)
  await store.seed(before)
  await store.close()
  const current = await resolveObjectiveStore(controller, who, bound)
  const replacement = await prepareStore(controller)
  await replacement.store.close()

  for (const authorization of [
    { associationSHA256: digest("wrong") }, { associationSHA256: "" }, {},
  ]) {
    await expect(replaceObjectiveStore(controller, {
      identity: who, binding: bound, storeID: replacement.storeID, authorization,
    })).rejects.toThrow(refused)
  }
  await expect(replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: firstID, authorization: { associationSHA256: current.associationSHA256 },
  })).rejects.toThrow(/repeats the current store/)
  await expect(replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: crypto.randomUUID(), authorization: { associationSHA256: current.associationSHA256 },
  })).rejects.toThrow(/store is missing/)
  expect((await resolveObjectiveStore(controller, who, bound)).storeID).toBe(firstID)

  const replaced = await replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: replacement.storeID, authorization: { associationSHA256: current.associationSHA256 },
  })
  expect(replaced).toMatchObject({ storeID: replacement.storeID, priorAssociationSHA256: current.associationSHA256 })
  expect((await resolveObjectiveStore(controller, who, bound)).storeID).toBe(replacement.storeID)

  const history = await readStoreAssociations(controller)
  expect(history.sequence).toBe(2)
  expect(history.entries).toHaveLength(2)
  expect(history.entries[0]).toMatchObject({ storeID: firstID, state: "replaced", replacedBy: replaced.associationSHA256 })
  expect(history.entries[1]).toMatchObject({
    storeID: replacement.storeID, state: "current", replaces: current.associationSHA256, replacedBy: null,
  })

  // The prior store is retained and still readable for audit; it is no longer selected.
  const prior = await openObjectiveReader(join(controller, "stores", firstID), firstID)
  try { expect(await prior.writes()).toBe(0) } finally { await prior.close() }

  // Replaying the same authorization or resurrecting the prior store refuses.
  await expect(replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: replacement.storeID, authorization: { associationSHA256: current.associationSHA256 },
  })).rejects.toThrow(/replacement is not authorized/)
  await expect(replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: firstID, authorization: { associationSHA256: replaced.associationSHA256 },
  })).rejects.toThrow(/store already belongs to another association/)
  expect((await resolveObjectiveStore(controller, who, bound)).storeID).toBe(replacement.storeID)
}), 20_000)

test("serializes racing replacements and duplicate associations", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { storeID: firstID, store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  const current = await resolveObjectiveStore(controller, who, bound)
  const [left, right] = await Promise.all([prepareStore(controller), prepareStore(controller)])
  await left.store.close()
  await right.store.close()
  const raced = await Promise.allSettled([
    replaceObjectiveStore(controller, { identity: who, binding: bound, storeID: left.storeID, authorization: { associationSHA256: current.associationSHA256 } }),
    replaceObjectiveStore(controller, { identity: who, binding: bound, storeID: right.storeID, authorization: { associationSHA256: current.associationSHA256 } }),
  ])
  expect(raced.filter(result => result.status === "fulfilled")).toHaveLength(1)
  expect(raced.filter(result => result.status === "rejected")).toHaveLength(1)
  const winner = await resolveObjectiveStore(controller, who, bound)
  expect([left.storeID as string, right.storeID as string]).toContain(winner.storeID)
  const history = await readStoreAssociations(controller)
  expect(history.sequence).toBe(2)
  expect(history.entries.filter(entry => entry.state === "current")).toHaveLength(1)
  expect(history.entries.filter(entry => entry.state === "replaced").map(entry => entry.storeID)).toEqual([firstID])

  const [otherWho, otherBound] = [identity(), binding()]
  const racing = await Promise.allSettled([
    provisionObjectiveStore(controller, otherWho, otherBound),
    provisionObjectiveStore(controller, otherWho, otherBound),
  ])
  const fulfilled = racing.filter(result => result.status === "fulfilled")
  expect(fulfilled).toHaveLength(1)
  expect(racing.filter(result => result.status === "rejected")).toHaveLength(1)
  for (const result of fulfilled) await result.value.store.close()
  expect((await resolveObjectiveStore(controller, otherWho, otherBound)).storeID).toBe(fulfilled[0]?.status === "fulfilled" ? fulfilled[0].value.storeID : "")
  expect((await readStoreAssociations(controller)).entries.filter(entry => entry.state === "current")).toHaveLength(2)
}), 30_000)

test("refuses a swapped store directory whose owner marker names another association", () => controllerFixture(async controller => {
  const [firstIdentity, secondIdentity] = [identity(), identity()]
  const bound = binding()
  const first = await provisionObjectiveStore(controller, firstIdentity, bound)
  const second = await provisionObjectiveStore(controller, secondIdentity, bound)
  await first.store.close()
  await second.store.close()
  const firstOwner = join(controller, "stores", first.storeID, "objective-owner", "owner.json")
  const secondOwner = join(controller, "stores", second.storeID, "objective-owner", "owner.json")
  const original = await readFile(firstOwner, "utf8")
  await writeFile(firstOwner, await readFile(secondOwner, "utf8"))
  await expect(resolveObjectiveStore(controller, firstIdentity, bound)).rejects.toThrow(/store owner does not match/)
  // The other association still resolves to its own store with zero writes.
  const resolved = await resolveObjectiveStore(controller, secondIdentity, bound)
  expect(resolved.storeID).not.toBe(first.storeID)
  await writeFile(firstOwner, original)
  await expect(resolveObjectiveStore(controller, firstIdentity, bound)).resolves.toMatchObject({ storeID: first.storeID })
}), 20_000)

test("allows chained authorized replacements without corrupting the map", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const first = await provisionObjectiveStore(controller, who, bound)
  await first.store.seed(before)
  await first.store.close()
  const [second, third] = [await prepareStore(controller), await prepareStore(controller)]
  await second.store.close()
  await third.store.close()
  const current = await resolveObjectiveStore(controller, who, bound)
  const firstReplacement = await replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: second.storeID, authorization: { associationSHA256: current.associationSHA256 },
  })
  const secondReplacement = await replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: third.storeID, authorization: { associationSHA256: firstReplacement.associationSHA256 },
  })
  expect(await resolveObjectiveStore(controller, who, bound)).toMatchObject({ storeID: third.storeID })
  const history = await readStoreAssociations(controller)
  expect(history.sequence).toBe(3)
  expect(history.entries.map(entry => entry.storeID)).toEqual([first.storeID, second.storeID, third.storeID])
  expect(history.entries.map(entry => entry.state)).toEqual(["replaced", "replaced", "current"])
  expect(history.entries[0]?.replacedBy).toBe(firstReplacement.associationSHA256)
  expect(history.entries[1]?.replacedBy).toBe(secondReplacement.associationSHA256)
  expect(history.entries[2]?.replaces).toBe(firstReplacement.associationSHA256)
  for (const prior of [first.storeID, second.storeID]) {
    const reader = await openObjectiveReader(join(controller, "stores", prior), prior)
    try { expect(await reader.writes()).toBe(0) } finally { await reader.close() }
  }
  // Stale authorization and resurrecting either prior store refuse against the current chain.
  await expect(replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: first.storeID, authorization: { associationSHA256: current.associationSHA256 },
  })).rejects.toThrow(refused)
  await expect(replaceObjectiveStore(controller, {
    identity: who, binding: bound, storeID: second.storeID, authorization: { associationSHA256: secondReplacement.associationSHA256 },
  })).rejects.toThrow(/store already belongs to another association/)
  expect(await resolveObjectiveStore(controller, who, bound)).toMatchObject({ storeID: third.storeID })
}), 30_000)

test("refuses capacity overflow before writing the map or creating a store", () => controllerFixture(async controller => {
  const firstWho = identity({ objectiveID: "objective_0", turnID: "turn_fixture0" })
  const firstBound = binding()
  const entries = Array.from({ length: objectiveStoreMapLimit }, (_, index) => {
    const who = index === 0 ? firstWho : identity({ objectiveID: "objective_" + index, turnID: "turn_fixture" + index })
    const bound = index === 0 ? firstBound : binding()
    const storeID = crypto.randomUUID()
    const recorded = { identity: who, binding: bound, storeID, recordedAt: 1, replaces: null }
    return { ...recorded, state: "current", associationSHA256: associationDigest(recorded), replacedBy: null }
  })
  const map = { schemaVersion: 1, sequence: objectiveStoreMapLimit, entries,
    entriesSHA256: envelope(objectiveStoreMapLimit, entries) }
  const mapFile = join(controller, "store-map.json")
  await writeFile(mapFile, JSON.stringify(map))
  const beforeMap = await readFile(mapFile, "utf8")
  await expect(provisionObjectiveStore(controller, identity(), binding())).rejects.toThrow(/mapping capacity reached/)
  await expect(admitObjectiveStore(controller, { identity: identity(), repository: repository() }))
    .rejects.toThrow(/mapping capacity reached/)
  expect(await readdir(controller)).toEqual(["store-map.json"])
  expect(await readFile(mapFile, "utf8")).toBe(beforeMap)
  // Replacement at the cap also refuses before writing.
  const targetID = crypto.randomUUID()
  const targetDirectory = join(controller, "stores", targetID)
  await mkdir(targetDirectory, { recursive: true, mode: 0o700 })
  await (await openObjectiveStow(targetDirectory, targetID)).close()
  const firstEntry = entries[0]
  if (!firstEntry) throw new Error("Missing first association")
  await expect(replaceObjectiveStore(controller, {
    identity: firstWho, binding: firstBound, storeID: targetID,
    authorization: { associationSHA256: firstEntry.associationSHA256 },
  })).rejects.toThrow(/mapping capacity reached/)
  expect(await readFile(mapFile, "utf8")).toBe(beforeMap)
  expect(await readStoreAssociations(controller)).toMatchObject({ sequence: objectiveStoreMapLimit })
}), 30_000)

test("records admission once and fails closed when continuity has no registered association", () => controllerFixture(async controller => {
  const [who, receipt] = [identity(), repository()]
  const plan = planFor(who, receipt)
  const run = join(controller, "run")
  await sourceRun(run)
  // Continuity never provisions: an absent mapping refuses without creating state.
  await expect(openContinuity(controller, run, plan, true)).rejects.toThrow(/mapping is absent/)
  expect(await readdir(controller)).toEqual(["run"])
  await expect(admitObjectiveStore(controller, { identity: who, repository: { ...receipt, status: "pending", baseCommit: null } }))
    .rejects.toThrow(/repository binding is malformed/)
  expect(await readdir(controller)).toEqual(["run"])

  // The approval/admission boundary records exactly one association.
  const first = await admitObjectiveStore(controller, { identity: who, repository: receipt })
  expect(first.created).toBe(true)
  expect(first.associationSHA256).toMatch(/^[0-9a-f]{64}$/)
  const duplicate = await admitObjectiveStore(controller, { identity: who, repository: receipt })
  expect(duplicate).toEqual({ ...first, created: false })
  expect((await readStoreAssociations(controller)).entries).toHaveLength(1)
  expect(await readdir(join(controller, "stores"))).toEqual([first.storeID])

  // Continuity resolves only the registered identity and binding; lookalikes refuse without effects.
  const mapFile = join(controller, "store-map.json")
  const mapBefore = await readFile(mapFile, "utf8")
  const reader = await openObjectiveReader(join(controller, "stores", first.storeID), first.storeID)
  try {
    await expect(openContinuity(controller, run, { ...plan, turnID: "turn_other" }, true)).rejects.toThrow(/mapping is absent/)
    await expect(openContinuity(controller, run, {
      ...plan, repository: { ...receipt, bindingID: crypto.randomUUID() },
    }, true)).rejects.toThrow(/mapping is absent/)
    expect(await reader.writes()).toBe(0)
  } finally { await reader.close() }
  expect(await readFile(mapFile, "utf8")).toBe(mapBefore)
  expect(await readdir(join(controller, "stores"))).toEqual([first.storeID])

  const opened = await openContinuity(controller, run, plan, true)
  await opened.close()
  expect(await readFile(mapFile, "utf8")).toBe(mapBefore)
  expect((await readStoreAssociations(controller)).entries).toHaveLength(1)
}), 30_000)

test("refuses a store whose owner marker is missing and resumes only the same association", () => controllerFixture(async controller => {
  const [who, receipt] = [identity(), repository()]
  const first = await admitObjectiveStore(controller, { identity: who, repository: receipt })
  expect(first.created).toBe(true)
  const duplicate = await admitObjectiveStore(controller, { identity: who, repository: receipt })
  expect(duplicate).toEqual({ ...first, created: false })
  const bound = storeBinding(receipt)
  const resolved = await resolveObjectiveStore(controller, who, bound)
  expect(resolved).toMatchObject({ storeID: first.storeID, associationSHA256: first.associationSHA256 })
  const store = await openObjectiveStow(resolved.directory, resolved.storeID)
  await store.seed(before)
  await store.close()
  const other = await admitObjectiveStore(controller, { identity: identity(), repository: receipt })
  expect(other.created).toBe(true)
  expect(other.storeID).not.toBe(first.storeID)
  const marker = join(controller, "stores", first.storeID, "objective-owner", "owner.json")
  await rm(marker)
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/store owner does not match/)
  await expect(openObjectiveReader(join(controller, "stores", first.storeID), first.storeID))
    .rejects.toThrow(/Objective store owner missing/)
}), 20_000)

test("openContinuity resumes the same association and seed after a restart", () => controllerFixture(async controller => {
  const [who, receipt] = [identity(), repository()]
  const plan = planFor(who, receipt)
  const run = join(controller, "run")
  await sourceRun(run)
  await admitObjectiveStore(controller, { identity: planIdentity(plan), repository: plan.repository })
  const first = await openContinuity(controller, run, plan, true)
  await first.close()
  // A different source tree under the same association refuses.
  const otherRun = join(controller, "run-other")
  await mkdir(join(otherRun, "source"), { recursive: true, mode: 0o700 })
  for (const file of files) {
    const data = file.path === "contract.json" ? encoder.encode('{"cent":100}\n') : file.data
    await writeFile(join(otherRun, "source", file.path), data, { mode: file.mode })
  }
  await expect(openContinuity(controller, otherRun, plan, true)).rejects.toThrow(/already holds different files/)
  const reopened = await openContinuity(controller, run, plan, true)
  await reopened.close()
  expect((await readStoreAssociations(controller)).entries).toHaveLength(1)
  // An advanced HEAD refuses even when its files still match the source.
  const entry = (await readStoreAssociations(controller)).entries[0]
  if (!entry) throw new Error("Missing association")
  const store = await openObjectiveStow(join(controller, "stores", entry.storeID), entry.storeID)
  try {
    const head = await store.head()
    const revision = await store.read(head)
    await store.edit("turn_other:patch_contract", head, revision.files)
  } finally { await store.close() }
  await expect(openContinuity(controller, run, plan, true)).rejects.toThrow(/HEAD advanced/)
}), 30_000)
