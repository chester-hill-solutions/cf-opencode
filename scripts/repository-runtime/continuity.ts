import { strict as assert } from "node:assert"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { digest } from "../../integrations/harness/objective-git"
import { orders } from "../../integrations/harness/objective-spec"
import { openObjectiveReader, openObjectiveStow, type Outcome } from "../../bench/hybrid/storage/objective-stow.mjs"
import type { RepositorySourceSnapshot } from "../../src/provider-channel/repository-source-snapshot"
import { parseWorkspaceRepositoryReceipt } from "../../src/workspace-repository"
import type { SourceReviewPlan } from "./check"
import { verifyStowSource } from "./stow-source"
import {
  localObjectiveStoreResolver, storeBinding, storeIdentitySchema, type ObjectiveStoreIdentity,
  type ObjectiveStoreResolver,
} from "./store-map"

type Selection = Omit<Outcome, "status">
const resolveStore = (target: string | ObjectiveStoreResolver) =>
  typeof target === "string" ? localObjectiveStoreResolver(target) : target
export type Recovery = {
  identity: unknown; binding: unknown
  snapshot: RepositorySourceSnapshot; selection: Selection; patch: string
}

// Only the two paths of the fixed pilot. The checker independently rejects
// unexpected entries; never follow a symlink into the host when importing.
async function files(root: string) {
  return Promise.all(["consumer.json", "contract.json"].map(async path => {
    const file = join(root, path)
    const stat = await lstat(file)
    assert(stat.isFile() && stat.size < 4096)
    return { path, mode: stat.mode & 0o111 ? 0o755 : 0o644, data: new Uint8Array(await readFile(file)) }
  }))
}

function requireSelection(operationID: string, outcome: Outcome, selection: Selection) {
  assert.equal(outcome.status, "committed", "Commit not established")
  assert.equal(outcome.operationID, operationID, "Different operation")
  assert.deepEqual(selection, {
    operationID, parentRevision: outcome.parentRevision, revisionID: outcome.revisionID,
  }, "Different selection")
}

type Store = Awaited<ReturnType<typeof openObjectiveStow>>

// Deliberate competing writes, before the read-only recovery window.
async function moveHead(store: Store, operationID: string) {
  const original = await store.lookup(operationID)
  assert.equal(original.status, "committed")
  const selected = await store.read(original.revisionID)
  const otherID = "turn_" + crypto.randomUUID() + ":patch_contract"
  const other = await store.edit(otherID, selected.revisionID, selected.files)
  const loserID = "turn_" + crypto.randomUUID() + ":patch_contract"
  const loser = await store.edit(loserID, original.parentRevision, selected.files)
  const later = await store.advance()
  assert.equal(new Set([selected.revisionID, other.revisionID, loser.revisionID, later]).size, 4)
  const writes = await store.writes()
  await store.restart()
  assert.equal(await store.head(), later)
  const committed = await store.lookup(operationID)
  assert.deepEqual(committed, original)
  const { parentRevision, revisionID } = original
  const selection = { operationID, parentRevision, revisionID }
  const foreign = await store.lookup(otherID)
  assert.equal(foreign.status, "committed")
  assert.throws(() => requireSelection(operationID, foreign, selection), /Different operation/)
  assert.deepEqual((await store.read(later)).files, selected.files)
  assert.throws(() => requireSelection(operationID, committed, { ...selection, revisionID: later }), /Different selection/)
  assert.throws(() => requireSelection(operationID, committed, { ...selection, parentRevision: other.revisionID }), /Different selection/)
  const conflict = await store.lookup(loserID)
  assert.equal(conflict.status, "conflict")
  assert.deepEqual((await store.read(loser.revisionID)).files, selected.files)
  assert.throws(() => requireSelection(operationID, conflict, selection), /Commit not established/)
  const uncertain = await store.lookup(operationID, { withholdRevision: other.revisionID })
  assert.equal(uncertain.status, "unknown")
  assert.throws(() => requireSelection(operationID, uncertain, selection), /Commit not established/)
  assert.equal(await store.writes(), writes)
  return later
}

// Lose the terminal SQLite transaction, then use only the pre-dispatch
// operation identity to find the candidate. Never call edit a second time.
async function interruptedEdit(store: Store, writer: Awaited<ReturnType<Store["bindEdit"]>>,
  parent: string, input: Awaited<ReturnType<typeof files>>) {
  await assert.rejects(writer.edit(parent, input, () => false), /Standalone transaction owner retired/)
  const writes = await store.writes()
  await store.restart()
  const outcome = await store.lookup(writer.operationID)
  assert.equal(outcome.status, "committed")
  assert.equal(outcome.parentRevision, parent)
  const selected = await store.read(outcome.revisionID)
  assert.equal(await store.writes(), writes)
  return selected
}

function planIdentity(plan: SourceReviewPlan): ObjectiveStoreIdentity {
  return {
    key: plan.key, tenantID: plan.tenantID, agentID: plan.agentID, ownerHash: plan.ownerHash,
    objectiveID: plan.runID, turnID: plan.turnID, approvalSHA256: plan.approvalSHA256,
  }
}

// The controller records the association at its verified approval/admission
// boundary before launch. Continuity resolves only that existing association;
// an absent or unregistered mapping refuses without creating a store.
function sameFiles(actual: { path: string; mode: number; data: Uint8Array }[],
  expected: { path: string; mode: number; data: Uint8Array }[]) {
  if (actual.length !== expected.length) return false
  return actual.every((file, index) => {
    const other = expected[index]
    return other !== undefined && file.path === other.path && file.mode === other.mode &&
      file.data.length === other.data.length && file.data.every((byte, offset) => byte === other.data[offset])
  })
}

async function seedOrResume(store: Store, source: Awaited<ReturnType<typeof files>>) {
  // Read HEAD first: seeding an existing store would still issue workspace
  // PUTs before failing. A resumed store is valid only while HEAD is still
  // the unadvanced root holding exactly the original source.
  let head: string
  try { head = await store.head() }
  catch { return store.seed(source) }
  const revision = await store.read(head)
  if (revision.parentRevision !== null) throw new Error("Objective store HEAD advanced")
  if (!sameFiles(revision.files, source)) throw new Error("Objective store already holds different files")
  return revision
}

export async function openContinuity(
  target: string | ObjectiveStoreResolver, run: string, plan: SourceReviewPlan & { sessionID: string }, completed: boolean,
) {
  // Read the source before touching the store. An existing association may be
  // resumed only for the exact verified identity and binding; continuity never
  // provisions a missing association.
  const sourceFiles = await files(join(run, "source"))
  const resolved = await resolveStore(target).resolve(planIdentity(plan), storeBinding(plan.repository))
  const store = await openObjectiveStow(resolved.directory, resolved.storeID)
  const operationID = plan.turnID + ":patch_contract"
  const writer = await store.bindEdit({ operationID, sessionID: plan.sessionID, turnID: plan.turnID }).catch(async error => {
    await store.close()
    throw error
  })
  const parent = await seedOrResume(store, sourceFiles).catch(async error => {
    await store.close()
    throw error
  })
  return {
    close: () => store.close(),
    publication: () => ({ operationID, generation: writer.generation, attempts: writer.publications() }),
    async commit(snapshot: RepositorySourceSnapshot) {
      assert.equal(snapshot.turnID, plan.turnID)
      assert.equal(snapshot.approvalSHA256, plan.approvalSHA256)
      const input = await files(join(run, "checkout"))
      const selected = completed
        ? await interruptedEdit(store, writer, parent.revisionID, input)
        : await writer.edit(parent.revisionID, input)
      assert.equal(selected.parentRevision, parent.revisionID)
      assert.equal(await store.head(), selected.revisionID)
      await verifyStowSource(plan.repository, snapshot, parent, selected)
      const selection = { operationID, parentRevision: parent.revisionID, revisionID: selected.revisionID }
      requireSelection(operationID, await store.lookup(operationID), selection)
      return selection
    },
    advance: () => moveHead(store, operationID),
    backup: (workspaceID: string) => store.backup(workspaceID),
  }
}

// Reopen from the controller mapping without a launch, signer, checkout, edit
// handle or store path. The verified identity and repository binding select
// exactly one retained store; absent, ambiguous or substituted evidence refuses
// before any store is opened for reading.
// readWork already requires this fixed pilot goal on the approved revision.
export async function openRecovery(target: string | ObjectiveStoreResolver, identity: unknown, binding: unknown) {
  const verified = storeIdentitySchema.parse(identity)
  const receipt = parseWorkspaceRepositoryReceipt(binding)
  const resolver = resolveStore(target)
  const bound = storeBinding(receipt)
  const resolved = await resolver.resolve(verified, bound)
  // An open handle can outlive its association, including during Git review.
  async function confirmAssociation() {
    const current = await resolver.resolve(verified, bound)
    assert.deepEqual(current, resolved, "Recovery association changed")
  }
  const store = await openObjectiveReader(resolved.directory, resolved.storeID)
  return {
    close: store.close,
    async recover({ identity: owner, binding: repository, snapshot, selection, patch }: Recovery) {
      assert.deepEqual(storeIdentitySchema.parse(owner), verified, "Recovery identity changed")
      assert.deepEqual(parseWorkspaceRepositoryReceipt(repository), receipt, "Recovery binding changed")
      await confirmAssociation()
      assert.equal(snapshot.turnID, verified.turnID, "Recovery identity changed")
      assert.equal(snapshot.objectiveID, verified.objectiveID, "Recovery identity changed")
      assert.equal(snapshot.approvalSHA256, verified.approvalSHA256, "Recovery identity changed")
      assert.equal(snapshot.bindingSHA256, digest(JSON.stringify(receipt)), "Recovery binding changed")
      const plan = {
        tenantID: verified.tenantID, agentID: verified.agentID, repository: receipt, goal: digest(orders.contract.goal),
        runID: snapshot.objectiveID, branch: snapshot.branch, assignment: snapshot.assignment,
        criteria: snapshot.criteria, objectiveRevision: snapshot.objectiveRevision,
        turnID: snapshot.turnID, approvalSHA256: snapshot.approvalSHA256,
        key: verified.key, ownerHash: verified.ownerHash,
      }
      const operationID = snapshot.turnID + ":patch_contract"
      const before = await store.writes()
      const head = await store.head()
      const outcome = await store.lookup(operationID)
      requireSelection(operationID, outcome, selection)
      const base = await store.read(selection.parentRevision)
      const selected = await store.read(selection.revisionID)
      assert.equal(base.revisionID, selection.parentRevision)
      assert.equal(selected.revisionID, selection.revisionID)
      assert.equal(selected.parentRevision, base.revisionID)
      const check = await verifyStowSource({
        plan, patch: Uint8Array.from(Buffer.from(patch, "base64")),
      }, snapshot, base, selected)
      assert.equal(await store.head(), head)
      const recoveryWrites = await store.writes() - before
      await confirmAssociation()
      return { ...outcome, head, check, recoveryWrites }
    },
  }
}
