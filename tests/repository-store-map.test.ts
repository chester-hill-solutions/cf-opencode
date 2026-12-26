import { afterEach, expect, test } from "bun:test"
import { createHash, randomBytes } from "node:crypto"
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openObjectiveReader, openObjectiveStow } from "../bench/hybrid/storage/objective-stow.mjs"
import { openContinuity } from "../scripts/repository-runtime/continuity"
import {
  admitObjectiveStore, objectiveStoreMapLimit, provisionObjectiveStore, readStoreAssociations,
  replaceObjectiveStore, resolveObjectiveStore, setStoreMapBarrierHooksForTests, storeBinding,
} from "../scripts/repository-runtime/store-map"

afterEach(() => setStoreMapBarrierHooksForTests(undefined))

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
  sessionID: "ses_store", tenantID: who.tenantID, agentID: who.agentID, key: who.key, ownerHash: who.ownerHash,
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
  await writeFile(mapFile, JSON.stringify(map), { mode: 0o600 })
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

test("writes the controller map atomically with fsync barriers and canonical private bytes", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  let fileSyncs = 0, dirSyncs = 0
  setStoreMapBarrierHooksForTests({
    beforeFileSync: () => { fileSyncs++ },
    beforeDirectorySync: () => { dirSyncs++ },
  })
  const { storeID, store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  expect(fileSyncs).toBe(1)
  expect(dirSyncs).toBeGreaterThanOrEqual(1)
  const path = join(controller, "store-map.json")
  const info = await lstat(path)
  expect(info.isFile()).toBe(true)
  expect(info.isSymbolicLink()).toBe(false)
  expect(info.uid).toBe(process.getuid?.() ?? -1)
  expect(info.mode & 0o077).toBe(0)
  expect(info.nlink).toBe(1)
  const text = await readFile(path, "utf8")
  expect(text.endsWith("\n")).toBe(true)
  const record = JSON.parse(text) as { sequence: number; entries: Record<string, unknown>[]; entriesSHA256: string }
  expect(Object.keys(record)).toEqual(["schemaVersion", "sequence", "entries", "entriesSHA256"])
  const entry = record.entries[0]
  if (!entry) throw new Error("Missing association")
  expect(Object.keys(entry)).toEqual([
    "state", "identity", "binding", "storeID", "recordedAt", "associationSHA256", "replaces", "replacedBy",
  ])
  expect(record.entriesSHA256).toBe(envelope(record.sequence, record.entries))
  expect(text).toBe(JSON.stringify({
    schemaVersion: 1, sequence: record.sequence, entries: record.entries, entriesSHA256: record.entriesSHA256,
  }) + "\n")
  expect((await readdir(controller)).sort()).toEqual(["store-map.json", "stores"])
  expect(await resolveObjectiveStore(controller, who, bound)).toMatchObject({ storeID })
}), 20_000)

test("refuses truncated, extra-field, duplicate and oversized maps before serving", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  const path = join(controller, "store-map.json")
  const record = JSON.parse(await readFile(path, "utf8")) as { sequence: number; entries: Record<string, unknown>[]; entriesSHA256: string }
  const original = record.entries[0]
  if (!original) throw new Error("Missing association")
  const write = (body: string) => writeFile(path, body, { mode: 0o600 })
  await write('{"schemaVersion":1,"sequence":1')
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is malformed/)
  await write(JSON.stringify({ ...record, extra: true }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is malformed/)
  const extraEntry = { ...original, extra: true }
  await write(JSON.stringify({ ...record, entries: [extraEntry], entriesSHA256: envelope(record.sequence, [extraEntry]) }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is malformed/)
  const duplicate: Record<string, unknown> = {
    ...original, state: "current", replacedBy: null,
    identity: { ...(original.identity as Record<string, unknown>), objectiveID: crypto.randomUUID() },
  }
  const recorded = {
    identity: duplicate.identity as Record<string, unknown>, binding: duplicate.binding as Record<string, unknown>,
    storeID: duplicate.storeID as string, recordedAt: Number(duplicate.recordedAt), replaces: null,
  }
  duplicate.associationSHA256 = associationDigest(recorded)
  await write(JSON.stringify({ ...record, entries: [original, duplicate], entriesSHA256: envelope(record.sequence, [original, duplicate]) }))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is malformed/)
  await write(JSON.stringify(record) + " ".repeat(512 * 1024))
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping file is unsafe/)
  await write(JSON.stringify(record) + "\n")
  await expect(resolveObjectiveStore(controller, who, bound)).resolves.toMatchObject({ storeID: original.storeID })
}), 20_000)

test("refuses symlinked, unsafe-permission, wrong-owner and traversal controller paths", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { storeID, store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  const path = join(controller, "store-map.json")
  const originalText = await readFile(path, "utf8")
  const uid = process.getuid?.() ?? 0
  try {
    await chmod(path, 0o644)
    await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping file is unsafe/)
    await chmod(path, 0o600)
    await chmod(controller, 0o755)
    await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/controller root is unsafe/)
    await chmod(controller, 0o700)
    setStoreMapBarrierHooksForTests({ currentUID: () => uid + 1 })
    await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/controller root is unsafe/)
    setStoreMapBarrierHooksForTests(undefined)
    let calls = 0
    setStoreMapBarrierHooksForTests({ currentUID: () => (++calls === 1 ? uid : uid + 1) })
    await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping file is unsafe/)
    setStoreMapBarrierHooksForTests(undefined)
    const outside = join(controller, "outside.json")
    await writeFile(outside, originalText, { mode: 0o600 })
    await rm(path)
    await symlink(outside, path)
    await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping file is unsafe/)
    await rm(path)
    await rename(outside, path)
    const lockTarget = join(controller, "outside-lock")
    await writeFile(lockTarget, "x\n", { mode: 0o600 })
    await symlink(lockTarget, join(controller, "store-map.lock"))
    await expect(admitObjectiveStore(controller, { identity: identity(), repository: repository() })).rejects.toThrow(/mapping is busy/)
    await rm(join(controller, "store-map.lock"))
    const linkedRoot = join(controller, "..", "linked-root-" + crypto.randomUUID())
    await symlink(controller, linkedRoot)
    try { await expect(resolveObjectiveStore(linkedRoot, who, bound)).rejects.toThrow(/controller root is unsafe/) }
    finally { await rm(linkedRoot) }
    const escaped = controller + "/../escaped-" + crypto.randomUUID()
    try {
      await expect(provisionObjectiveStore(escaped, identity(), binding())).rejects.toThrow(/controller root is unsafe/)
      await expect(lstat(escaped)).rejects.toThrow()
    } finally { await rm(escaped, { recursive: true, force: true }) }
    await expect(resolveObjectiveStore("relative-controller", who, bound)).rejects.toThrow(/controller root is unsafe/)
  } finally {
    await chmod(controller, 0o700).catch(() => undefined)
    await chmod(path, 0o600).catch(() => undefined)
  }
  await expect(resolveObjectiveStore(controller, who, bound)).resolves.toMatchObject({ storeID })
}), 20_000)

test("keeps the old map visible across torn temp, rename interruption and fsync failures", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const first = await provisionObjectiveStore(controller, who, bound)
  await first.store.close()
  const path = join(controller, "store-map.json")
  const stores = join(controller, "stores")
  const before = await readFile(path, "utf8")
  const storesBefore = (await readdir(stores)).sort()
  const torn = join(controller, ".store-map-999-dead.tmp")
  await writeFile(torn, '{"schemaVersion":1', { mode: 0o600 })
  await expect(resolveObjectiveStore(controller, who, bound)).resolves.toMatchObject({ storeID: first.storeID })
  await expect(readStoreAssociations(controller)).resolves.toMatchObject({ sequence: 1 })
  setStoreMapBarrierHooksForTests({ beforeRename: () => { throw new Error("injected rename interruption") } })
  await expect(admitObjectiveStore(controller, { identity: identity(), repository: repository() }))
    .rejects.toThrow(/mapping could not be persisted/)
  setStoreMapBarrierHooksForTests(undefined)
  expect(await readFile(path, "utf8")).toBe(before)
  expect((await readdir(controller)).filter(name => name.startsWith(".store-map-") && name.endsWith(".tmp")))
    .toEqual([".store-map-999-dead.tmp"])
  expect((await readdir(stores)).sort()).toEqual(storesBefore)
  await rm(torn)
  setStoreMapBarrierHooksForTests({ beforeFileSync: () => { throw new Error("injected file fsync failure") } })
  await expect(admitObjectiveStore(controller, { identity: identity(), repository: repository() }))
    .rejects.toThrow(/mapping could not be persisted/)
  setStoreMapBarrierHooksForTests(undefined)
  expect(await readFile(path, "utf8")).toBe(before)
  expect((await readdir(controller)).filter(name => name.startsWith(".store-map-"))).toEqual([])
  expect((await readdir(stores)).sort()).toEqual(storesBefore)
  const secondWho = identity(), secondReceipt = repository()
  setStoreMapBarrierHooksForTests({ beforeDirectorySync: () => { throw new Error("injected directory fsync failure") } })
  await expect(admitObjectiveStore(controller, { identity: secondWho, repository: secondReceipt }))
    .rejects.toThrow(/mapping durability is uncertain/)
  setStoreMapBarrierHooksForTests(undefined)
  const after = JSON.parse(await readFile(path, "utf8")) as { sequence: number; entries: Record<string, unknown>[] }
  expect(after.sequence).toBe(2)
  expect(after.entries).toHaveLength(2)
  expect((await admitObjectiveStore(controller, { identity: secondWho, repository: secondReceipt })).created).toBe(false)
  expect((await readStoreAssociations(controller)).sequence).toBe(2)
  expect((await readdir(controller)).filter(name => name.startsWith(".store-map-"))).toEqual([])
  await expect(resolveObjectiveStore(controller, who, bound)).resolves.toMatchObject({ storeID: first.storeID })
}), 30_000)

test("serves a read-only map and refuses writes in a read-only controller root", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const first = await provisionObjectiveStore(controller, who, bound)
  await first.store.close()
  const path = join(controller, "store-map.json")
  const before = await readFile(path, "utf8")
  const storesBefore = (await readdir(join(controller, "stores"))).sort()
  try {
    await chmod(path, 0o400)
    await chmod(controller, 0o500)
    await expect(resolveObjectiveStore(controller, who, bound)).resolves.toMatchObject({ storeID: first.storeID })
    await expect(admitObjectiveStore(controller, { identity: identity(), repository: repository() }))
      .rejects.toThrow(/mapping is busy/)
    expect(await readFile(path, "utf8")).toBe(before)
    expect((await readdir(join(controller, "stores"))).sort()).toEqual(storesBefore)
  } finally {
    await chmod(controller, 0o700).catch(() => undefined)
    await chmod(path, 0o600).catch(() => undefined)
  }
}), 20_000)

test("verifies keyed map integrity, refuses wrong or missing keys and rotates with the previous key", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const key1 = randomBytes(32).toString("base64url"), key2 = randomBytes(32).toString("base64url")
  await expect(provisionObjectiveStore(controller, who, bound, { integrityKey: "short" }))
    .rejects.toThrow(/integrity key is invalid/)
  await expect(provisionObjectiveStore(controller, who, bound, { previousIntegrityKey: key2 }))
    .rejects.toThrow(/requires a current key/)
  const first = await provisionObjectiveStore(controller, who, bound, { integrityKey: key1 })
  await first.store.close()
  const path = join(controller, "store-map.json")
  const text = await readFile(path, "utf8")
  expect(text).not.toContain(key1)
  const record = JSON.parse(text) as {
    sequence: number; entries: Record<string, unknown>[]; entriesSHA256: string
    integrity: { algorithm: string; keyID: string; mac: string }
  }
  expect(record.integrity.algorithm).toBe("hmac-sha256-v1")
  expect(record.integrity.keyID).toMatch(/^[0-9a-f]{16}$/)
  expect(record.integrity.mac).toMatch(/^[0-9a-f]{64}$/)
  await expect(resolveObjectiveStore(controller, who, bound, { integrityKey: key1 }))
    .resolves.toMatchObject({ storeID: first.storeID })
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping requires integrity key/)
  await expect(resolveObjectiveStore(controller, who, bound, { integrityKey: key2 }))
    .rejects.toThrow(/mapping integrity key does not match/)
  await writeFile(path, JSON.stringify({ ...record, integrity: { ...record.integrity, mac: "0".repeat(64) } }), { mode: 0o600 })
  await expect(resolveObjectiveStore(controller, who, bound, { integrityKey: key1 }))
    .rejects.toThrow(/mapping integrity is invalid/)
  await writeFile(path, text, { mode: 0o600 })
  await expect(resolveObjectiveStore(controller, who, bound, { integrityKey: key2, previousIntegrityKey: key1 }))
    .resolves.toMatchObject({ storeID: first.storeID })
  const second = await admitObjectiveStore(controller, { identity: identity(), repository: repository() },
    { integrityKey: key2, previousIntegrityKey: key1 })
  expect(second.created).toBe(true)
  const rotated = JSON.parse(await readFile(path, "utf8")) as typeof record
  expect(rotated.integrity.keyID).not.toBe(record.integrity.keyID)
  expect(rotated.sequence).toBe(2)
  await expect(resolveObjectiveStore(controller, who, bound, { integrityKey: key2 }))
    .resolves.toMatchObject({ storeID: first.storeID })
  await expect(resolveObjectiveStore(controller, who, bound, { integrityKey: key1 }))
    .rejects.toThrow(/mapping integrity key does not match/)
  const [left, right] = await Promise.all([
    provisionObjectiveStore(controller, identity(), binding(), { integrityKey: key2 }),
    provisionObjectiveStore(controller, identity(), binding(), { integrityKey: key2 }),
  ])
  await left.store.close()
  await right.store.close()
  const final = await readStoreAssociations(controller, { integrityKey: key2 })
  expect(final.sequence).toBe(4)
  expect(final.entries).toHaveLength(4)
  expect(await readFile(path, "utf8")).not.toContain(key2)
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping requires integrity key/)
}), 30_000)

test("refuses hardlinked map or lock files and a keyed reader over an unkeyed map", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { storeID, store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  const key = randomBytes(32).toString("base64url")
  await expect(resolveObjectiveStore(controller, who, bound, { integrityKey: key }))
    .rejects.toThrow(/mapping integrity is missing/)
  await expect(readStoreAssociations(controller, { integrityKey: key }))
    .rejects.toThrow(/mapping integrity is missing/)
  const path = join(controller, "store-map.json")
  const mapAlias = join(controller, "map-alias.json")
  await link(path, mapAlias)
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping file is unsafe/)
  await rm(mapAlias)
  await expect(resolveObjectiveStore(controller, who, bound)).resolves.toMatchObject({ storeID })
  const lockTarget = join(controller, "lock-target")
  await writeFile(lockTarget, "x\n", { mode: 0o600 })
  const lockPath = join(controller, "store-map.lock")
  await link(lockTarget, lockPath)
  await expect(admitObjectiveStore(controller, { identity: identity(), repository: repository() }))
    .rejects.toThrow(/mapping is busy/)
  await rm(lockPath)
  await expect(admitObjectiveStore(controller, { identity: identity(), repository: repository() }))
    .resolves.toMatchObject({ created: true })
}), 30_000)

test("refuses cyclic unrooted replacement chains", () => controllerFixture(async controller => {
  const [who, bound] = [identity(), binding()]
  const { store } = await provisionObjectiveStore(controller, who, bound)
  await store.close()
  const path = join(controller, "store-map.json")
  const record = JSON.parse(await readFile(path, "utf8")) as { sequence: number; entries: Record<string, unknown>[]; entriesSHA256: string }
  const original = record.entries[0]
  if (!original) throw new Error("Missing association")
  const cyclicA = {
    ...original, state: "replaced", replaces: "b".repeat(64), replacedBy: "b".repeat(64), associationSHA256: "a".repeat(64),
  }
  const cyclicB = {
    ...original, storeID: crypto.randomUUID(), state: "replaced", replaces: "a".repeat(64), replacedBy: "a".repeat(64),
    associationSHA256: "b".repeat(64),
  }
  await writeFile(path, JSON.stringify({
    schemaVersion: 1, sequence: record.sequence, entries: [cyclicA, cyclicB],
    entriesSHA256: envelope(record.sequence, [cyclicA, cyclicB]),
  }), { mode: 0o600 })
  await expect(resolveObjectiveStore(controller, who, bound)).rejects.toThrow(/mapping is malformed/)
}), 20_000)
