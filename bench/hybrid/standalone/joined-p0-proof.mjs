// Synthetic local joined rehearsal for #695 + #464 + #485.
// It composes existing controller service/client, fencing reference, pinned Stow
// workspace, workspace tools, retention/Git check and backup primitives. It is
// fixture-level evidence only: no deployed host, authority transfer or gate.
import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { branchTargets } from "../../../src/branch-grant.ts"
import { readReview } from "../../../src/conversation/workspace-review.ts"
import { matchesReviewHead } from "../../../src/conversation/workspace-review-selection.ts"
import { createWorkspaceToolsPlugin, workspaceToolNames } from "../../../src/conversation/workspace-file-tools.ts"
import { describeRepositorySource } from "../../../src/provider-channel/repository-source-snapshot.ts"
import { sourceCheckpointSHA256 } from "../../../src/workspace-source-checkpoint.ts"
import { buildWorkspaceRevisionSnapshot } from "../../../src/workspace-revision-snapshot.ts"
import { parseWorkspaceRepositoryReceipt } from "../../../src/workspace-repository.ts"
import { checkout, digest, seed } from "../../../integrations/harness/objective-git.ts"
import { orders, pilot } from "../../../integrations/harness/objective-spec.ts"
import { captureWorkspaceSource } from "../../../workspace-source-checkpoint.ts"
import { createObjectiveControllerClient } from "../../../scripts/repository-runtime/controller-client.ts"
import { startObjectiveControllerService } from "../../../scripts/repository-runtime/controller-service.ts"
import { openContinuity, openRecovery } from "../../../scripts/repository-runtime/continuity.ts"
import { startObjectiveReaderProcess } from "../../../scripts/repository-runtime/reader-process.ts"
import { authenticatedObjectiveStoreResolver, storeBinding } from "../../../scripts/repository-runtime/store-map.ts"
import { capture, independentChecker } from "../../../scripts/repository-runtime/check.ts"
import {
  openStandaloneWorkspaceLedger, StandaloneLedgerStaleGenerationError,
} from "../../../scripts/standalone-workspace-ledger.ts"
import { readWorkspaceHead, readWorkspaceRevision } from "../../../runtime/stow/workspace.mjs"
import { restoreWorkspaceObjects } from "../storage/backup.mjs"
import { startNativeWorkspaceStore } from "../storage/native-service.mjs"
import { memoryApi } from "../storage/workspace-test-helpers.mjs"
import { workspacePhase } from "../storage/workspace-api.mjs"
import { acquireWorkspaceLifecycle, bindWorkspaceLifecycle } from "../../../scripts/standalone-workspace-lifecycle.ts"
import { registeredTools } from "../harness/scoped-tool-fixture.ts"
import {
  StaleFenceError, beginOperation, digestValue, openFencedAuthority, provisionFencedAuthority, reconcileOperation,
} from "./fencing-reference.mjs"

import { createUsageAdapter } from "./fencing-reference-adapters.mjs"
import { reviewCodingEvidence } from "../authority/coding-decision.ts"
import { witness } from "../authority/reader.ts"
import { verifyCheck } from "../../../src/provider-channel/repository-result-proof.ts"

const now = Date.parse("2026-12-18T12:00:00.000Z")
const criteria = digest(JSON.stringify(["objective-criteria-v1", orders.contract.acceptanceCriteria]))
async function writeFixtureFiles(run, baseRoot, checkoutRoot) {
  await mkdir(join(run, "source"), { recursive: true, mode: 0o700 })
  await mkdir(join(run, "checkout"), { recursive: true, mode: 0o700 })
  for (const path of ["consumer.json", "contract.json"]) {
    await writeFile(join(run, "source", path), await readFile(join(baseRoot, path)), { mode: 0o644 })
    await writeFile(join(run, "checkout", path), await readFile(join(checkoutRoot, path)), { mode: 0o644 })
  }
}

async function buildPlan() {
  const target = (await branchTargets({ ...pilot, slots: ["contract"] })).branches[0]
  assert(target, "missing frozen branch target")
  const branch = target.selection.workingBranch
  const goal = digest(orders.contract.goal), assignment = digest("joined-p0-assignment")
  const key = "pilot:builder:contract", ownerHash = digest("joined-p0-owner")
  const creator = "creator:" + digest("joined-p0-creator")
  const turnID = "turn_" + randomUUID()
  const limit = { costUSD: 0.798, budgetUSD: 1, reads: ["consumer.json", "contract.json"], writes: ["contract.json"] }
  const approval = {
    schemaVersion: 1, objectiveID: pilot.runID, objectiveRevision: 1, goal, criteria, assignment,
    creator, ownerHash, conversationKey: key, tenantID: pilot.tenantID, agentID: pilot.agentID,
    repository: pilot.repository, bindingID: randomUUID(), baseBranch: pilot.baseBranch,
    workingBranch: branch, baseCommit: pilot.expectedBaseCommit, permission: { reads: limit.reads, writes: limit.writes },
    target: "contract", limit: { costUSD: limit.costUSD, budgetUSD: limit.budgetUSD }, turnID,
  }
  return {
    branch, goal, criteria, assignment, objectiveRevision: 1, approval,
    approvalSHA256: digest(JSON.stringify(approval)), key, ownerHash, creator, turnID, limit,
  }
}

async function makeSource(scratch, plan) {
  const source = join(scratch, "source")
  const workspace = join(scratch, "checkout")
  const baseCommit = await seed(source)
  await checkout(workspace, source, plan.branch)
  assert.equal(baseCommit, plan.approval.baseCommit)
  const receipt = parseWorkspaceRepositoryReceipt({
    schemaVersion: 1, bindingID: plan.approval.bindingID, repository: pilot.repository, status: "bound",
    baseCommit, expectedBaseCommit: baseCommit, baseBranch: pilot.baseBranch, workingBranch: plan.branch,
  })
  await writeFile(join(workspace, "contract.json"), JSON.stringify({ unit: "mill", scale: 1000 }) + "\n", { mode: 0o644 })
  const captured = await captureWorkspaceSource({ workspace, workspaceRepository: receipt })
  const sha256 = await sourceCheckpointSHA256(captured)
  const snapshot = await describeRepositorySource({
    approvalSHA256: plan.approvalSHA256, assignment: plan.assignment,
    bindingSHA256: digest(JSON.stringify(receipt)), criteria: plan.criteria,
    objectiveID: pilot.runID, objectiveRevision: plan.objectiveRevision, turnID: plan.turnID, binding: receipt,
  }, captured, sha256)
  const initial = await capture(workspace, plan.branch)
  return { receipt, snapshot, captured, initial }
}

// Current independent-reader authorization is checked before any raw receipt
// lookup, and again before returning it. This is distinct from verdict review.
async function readJoinedReceipt(authority, identity, binding, pin, access) {
  const authorizeRead = () => {
    if (!access.reviewer || access.reviewer === identity.agentID || access.principal !== access.reviewer || access.currentReviewer() !== access.reviewer ||
        access.scope !== identity.key) throw new Error("Evidence read denied")
  }
  authorizeRead()
  const operationID = identity.turnID + ":patch_contract"
  const operation = await authority.readOperationReceipt(operationID, identity.key)
  authorizeRead()
  assert.equal(operation.settled, true)
  const { retirement, effects } = operation
  assert.equal(retirement?.released, true)
  assert.equal(retirement.conversationID, identity.key)
  assert.equal(retirement.reservationID, operationID)
  assert.deepEqual(effects.map(effect => effect.kind), ["prompt", "usage", "workspace-edit"])
  for (const effect of effects) {
    assert.equal(effect.operationID, operationID)
    assert.equal(effect.resultDigest, digestValue(effect.result))
  }
  const [prompt, usage, edit] = effects
  assert.deepEqual(prompt.result, { messageID: "msg_" + identity.turnID, dispatches: 1, identity, pin })
  const { selection, snapshot, patch, signed } = edit.result
  assert.equal(selection.operationID, operationID)
  assert.equal(snapshot.base, binding.baseCommit)
  assert.equal(snapshot.bindingSHA256, digest(JSON.stringify(binding)))
  assert.equal(snapshot.approvalSHA256, identity.approvalSHA256)
  const check = await verifyCheck(pin, signed)
  assert.equal(check.completed && check.pass, true)
  for (const field of ["assignment", "criteria", "tree", "workspace", "patch"]) {
    assert.equal(check[field], snapshot[field])
  }
  const effect = await authority.getEffect("usage", operationID)
  const adapter = createUsageAdapter(authority)
  const observed = await adapter.readback(effect)
  assert.equal(observed.status, "committed", "Missing or inconsistent usage source")
  assert.equal(effect.lookup.conversationID, identity.key)
  assert.equal(effect.lookup.sourceID, operationID)
  assert.equal(effect.lookup.sessionID, "ses_joined")
  assert.equal(effect.lookup.date, retirement.date)
  assert.equal(observed.requestDigest, effect.requestDigest)
  assert.deepEqual(observed.result, usage.result)
  for (const field of ["input", "output", "costUSD"]) assert.equal(observed.result[field], effect.lookup[field])
  assert.equal(adapter.counters().dispatches, 0)
  authorizeRead()
  return { operation, selection, check, source: { snapshot, captured: Buffer.from(patch, "base64") }, costUSD: observed.result.costUSD }
}

async function reviewRecoveredPatch(read, selection, captured) {
  let current = selection.reviewer
  const decide = reviewCodingEvidence(selection, () => current)
  const evidence = async () => {
    const { operation, source, check, costUSD } = await read()
    const { identity, pin } = operation.effects[0].result
    assert.equal(identity.key, selection.scope)
    return {
      witness: witness(source.snapshot, pin.checker, pin.publicKey),
      revision: source.snapshot.objectiveRevision, criteria: check.criteria, executor: identity.agentID,
      patch: check.patch, passed: check.completed && check.pass,
      reportedUsage: Number.isFinite(costUSD) ? "priced" : "unknown",
    }
  }
  const decision = await decide(captured, evidence)
  const changed = Buffer.from(captured)
  changed[0] ^= 1
  await assert.rejects(decide(changed, evidence), /Evidence changed/)
  const different = reviewCodingEvidence({ ...selection, criteria: digest("changed criteria") }, () => current)
  await assert.rejects(different(captured, evidence), /Evidence changed/)
  current = undefined
  await assert.rejects(decide(captured, evidence), /Reviewer denied/)
  return decision
}

async function admitJoinedStore(controller, identity, receipt) {
  const token = randomBytes(32).toString("base64url")
  const integrityKey = randomBytes(32).toString("base64url")
  const service = await startObjectiveControllerService({ controller, token, integrityKey })
  const client = createObjectiveControllerClient({ endpoint: service.endpoint, token })
  const binding = storeBinding(receipt)
  try {
    const admitted = await client.admit({ identity, repository: receipt })
    assert.equal(admitted.created, true)
    const duplicate = await client.admit({ identity, repository: receipt })
    assert.deepEqual(duplicate, { ...admitted, created: false })
    const resolved = await client.resolve({ identity, binding })
    assert.equal(resolved.storeID, admitted.storeID)
    assert.equal(resolved.associationSHA256, admitted.associationSHA256)
    const mapText = await readFile(join(controller, "store-map.json"), "utf8")
    assert.equal(mapText.includes(integrityKey), false)
    const mapIntegrity = JSON.parse(mapText).integrity
    assert.equal(mapIntegrity.algorithm, "hmac-sha256-v1")
    assert.match(mapIntegrity.mac, /^[0-9a-f]{64}$/)
    for (const changed of [
      { ...identity, ownerHash: digest("revoked-owner") },
      { ...identity, turnID: "turn_" + randomUUID() },
      { ...identity, approvalSHA256: digest("changed-approval") },
    ]) {
      await assert.rejects(client.resolve({ identity: changed, binding }), /Objective store unavailable/)
    }
    return {
      service, client, token, endpoint: service.endpoint, mapIntegrity,
      admitted, resolved, binding, storeDir: join(controller, "stores", admitted.storeID),
    }
  } catch (error) {
    await service.close()
    throw error
  }
}

async function recordJoinedOperation({ authority, fence, plan, owner, operationID, continuity, source, reviewer, scratch, pin }) {
  const conversationID = owner.key
  const request = {
    conversationID, sessionID: "ses_joined", sourceID: operationID, date: new Date(now).toISOString().slice(0, 10),
    input: 30, output: 3, costUSD: 0.00006,
  }
  const effects = [
    { kind: "prompt", request: { text: orders.contract.goal, messageID: "msg_" + plan.turnID } },
    { kind: "workspace-edit", request: { parent: "seeded-base", operationID } },
    { kind: "usage", request, lookup: request },
  ]
  const started = await beginOperation(authority, fence, {
    conversationID, reservationID: operationID, costUSD: plan.limit.costUSD, budgetUSD: plan.limit.budgetUSD,
    sessionID: "ses_joined", effects, now,
  })
  assert.equal(started.granted.kind, "granted")
  const identity = kind => ({ kind, operationID })
  await authority.markDispatched(fence, identity("prompt"), { now })
  await authority.completeEffect(fence, identity("prompt"), { result: {
    messageID: "msg_" + plan.turnID, dispatches: 1, identity: owner, pin,
  } }, { now })
  await authority.markDispatched(fence, identity("workspace-edit"), { now })
  const selection = await continuity.commit(source.snapshot)
  const evidence = { snapshot: source.snapshot, patch: source.captured, historical: false }
  const proof = await reviewer.inspect({
    scratch, plan, initial: source.initial, completed: true, captured: source.captured, evidence,
  })
  await authority.completeEffect(fence, identity("workspace-edit"), { result: {
    selection, snapshot: source.snapshot, patch: Buffer.from(source.captured).toString("base64"), signed: proof.check,
  } }, { now })
  await authority.markDispatched(fence, identity("usage"), { now })
  const usage = createUsageAdapter(authority)
  await usage.dispatch(fence, await authority.getEffect("usage", operationID), request)
  // A missing usage acknowledgement is reconciled by source, never by resending.
  const reconciled = await reconcileOperation(authority, fence, { usage }, { operationID, conversationID, now })
  assert.equal(reconciled.receipt?.settled, true)
  assert.deepEqual(usage.counters(), { dispatches: 1, readbacks: 1 })
  throw new Error("Lost joined result acknowledgement")
}

async function retainUnknownOperation(authority, fence, conversationID, operationID) {
  await beginOperation(authority, fence, {
    conversationID, reservationID: operationID, costUSD: 0.266, budgetUSD: 1, sessionID: "ses_joined",
    effects: [{ kind: "usage", request: { attempt: operationID } }], now,
  })
  await authority.markDispatched(fence, { kind: "usage", operationID }, { now })
  const adapters = {
    usage: { kind: "usage", capabilities: { idempotentReadback: false, provesNotStarted: false },
      async dispatch() { throw new Error("fixture no dispatch") },
      async readback() { return { status: "unknown", reason: "provider response unavailable" } } },
  }
  const reconciled = await reconcileOperation(authority, fence, adapters, { operationID, conversationID, now })
  assert.equal(reconciled.receipt, null)
  const [effect] = reconciled.effects
  assert.equal(effect?.state, "unknown")
  return { effectState: effect?.state, unknownReason: effect?.unknownReason, receipt: reconciled.receipt }
}

async function verifyRecovery(controller, auth, identity, receipt, source, selection, later, context) {
  const reader = await startObjectiveReaderProcess({ root: controller, endpoint: auth.endpoint, token: auth.token })
  try {
    const pid = await reader.open(identity, receipt)
    assert.notEqual(pid, process.pid)
    const patch = Buffer.from(source.captured).toString("base64")
    const request = { identity, binding: receipt, snapshot: source.snapshot, selection, patch }
    const first = await reader.recover(request)
    assert.equal(first.status, "committed")
    assert.equal(first.operationID, selection.operationID)
    assert.equal(first.parentRevision, selection.parentRevision)
    assert.equal(first.revisionID, selection.revisionID)
    assert.equal(first.head, later)
    assert.equal(first.recoveryWrites, 0)
    assert.deepEqual(first.check, { checker: context.checker, pass: true })
    assert.deepEqual(Object.keys(first).sort(), [
      "check", "head", "operationID", "parentRevision", "recoveryWrites", "revisionID", "status",
    ])
    const repeated = await reader.recover(request)
    assert.deepEqual(repeated, first)
    const refusals = [
      ["changed-owner", { identity: { ...identity, ownerHash: digest("other") } }, /Recovery identity changed/],
      ["changed-binding", { binding: { ...receipt, bindingID: randomUUID() } }, /Recovery binding changed/],
      ["same-bytes-substitution", { selection: { ...selection, revisionID: later } }, /Different selection/],
      ["wrong-operation", { selection: { ...selection, operationID: "turn_other:patch_contract" } }, /Different operation|Different selection/],
      ["wrong-parent", { selection: { ...selection, parentRevision: later } }, /Different operation|Different selection/],
      ["changed-turn", { snapshot: { ...source.snapshot, turnID: "turn_other" } }, /Recovery identity changed/],
      ["changed-objective", { snapshot: { ...source.snapshot, objectiveID: randomUUID() } }, /Recovery identity changed/],
      ["changed-approval", { snapshot: { ...source.snapshot, approvalSHA256: digest("other") } }, /Recovery identity changed/],
      ["changed-tree", { snapshot: { ...source.snapshot, tree: "0".repeat(40) } }, /Selected Stow tree differs from retained source/],
      ["changed-patch", { snapshot: { ...source.snapshot, patch: digest("other") } }, /Repository source changed/],
    ]
    const refused = []
    for (const [name, change, pattern] of refusals) {
      await assert.rejects(reader.recover({ ...request, ...change }), pattern)
      refused.push(name)
    }
    return { status: first.status, recoveryWrites: first.recoveryWrites, repeatedStable: true, refused, freshProcess: true }
  } finally {
    await reader.close()
  }
}

// Simulate replacement at the final controller read while the old store is intact.
async function verifyAssociationChange(resolver, identity, receipt, source, selection) {
  let reads = 0
  const reader = await openRecovery({
    async resolve(owner, binding) {
      const current = await resolver.resolve(owner, binding)
      return ++reads < 3 ? current : { ...current, associationSHA256: digest("replacement") }
    },
  }, identity, receipt)
  try {
    const request = {
      identity, binding: receipt, snapshot: source.snapshot, selection, patch: Buffer.from(source.captured).toString("base64"),
    }
    await assert.rejects(reader.recover(request), /Recovery association changed/)
    await assert.rejects(reader.recover(request), /Recovery association changed/)
    assert.equal(reads, 4)
  } finally { await reader.close() }
}

async function verifyIdentityRefusals(controller, auth, identity, receipt) {
  const refused = []
  const reader = await startObjectiveReaderProcess({ root: controller, endpoint: auth.endpoint, token: auth.token })
  try {
    for (const [name, changed] of [
      ["revoked-owner", { ...identity, ownerHash: digest("revoked-owner") }],
      ["changed-turn", { ...identity, turnID: "turn_" + randomUUID() }],
      ["changed-approval", { ...identity, approvalSHA256: digest("changed-approval") }],
    ]) {
      await assert.rejects(reader.open(changed, receipt), /Objective store unavailable: mapping is absent/)
      refused.push(name)
    }
  } finally {
    await reader.close()
  }
  const unauthorized = await startObjectiveReaderProcess({
    root: controller, endpoint: auth.endpoint, token: randomBytes(32).toString("base64url"),
  })
  try {
    await assert.rejects(unauthorized.open(identity, receipt), /Objective controller request refused/)
    refused.push("unauthorized-token")
  } finally {
    await unauthorized.close()
  }
  return refused
}

async function fenceControls(fenceDir, scope, owner, plan, unknownConversation) {
  const reopened = await openFencedAuthority(fenceDir, { scope })
  try {
    assert.equal((await reopened.readOwner())?.generation, owner.generation)
    const rows = await reopened.readSettingsRows()
    assert.equal(rows.has("reservation:" + unknownConversation), true)
    const unknownEffect = await reopened.getEffect("usage", plan.turnID + ":unknown_usage")
    assert.equal(unknownEffect?.state, "unknown")
    assert.equal(unknownEffect?.unknownReason, "provider response unavailable")
    const successor = await reopened.claimOwner({ expectedGeneration: owner.generation, ownerNonce: "successor", now: now + 1000 })
    const oldFence = { scope, generation: owner.generation, ownerNonce: owner.ownerNonce }
    await assert.rejects(reopened.markDispatched(oldFence, { kind: "usage", operationID: plan.turnID + ":unknown_usage" }), StaleFenceError)
    assert.equal((await reopened.readSettingsRows()).has("reservation:" + unknownConversation), true)
    assert.equal((await reopened.getEffect("usage", plan.turnID + ":unknown_usage"))?.state, "unknown")
    return { ownerGeneration: owner.generation, successorGeneration: successor.generation, staleFenceRejected: true,
      unknownHoldRetained: true, unknownEffectRetained: true }
  } finally {
    await reopened.close()
  }
}

export async function runJoinedP0Proof() {
  const scratch = await mkdtemp(join(tmpdir(), "joined-p0-"))
  const controller = join(scratch, "controller")
  const fenceDir = join(scratch, "fence")
  await mkdir(controller, { mode: 0o700 })
  await mkdir(fenceDir, { mode: 0o700 })
  let service, continuity, ledger, stow, authority
  try {
    const plan = await buildPlan()
    let launch = await makeSource(scratch, plan)
    const run = join(scratch, "run")
    await writeFixtureFiles(run, join(scratch, "source"), join(scratch, "checkout"))
    const identity = {
      key: plan.key, tenantID: pilot.tenantID, agentID: pilot.agentID, ownerHash: plan.ownerHash,
      objectiveID: pilot.runID, turnID: plan.turnID, approvalSHA256: plan.approvalSHA256,
    }
    const receipt = launch.receipt
    const fullPlan = { ...plan, runID: pilot.runID, tenantID: pilot.tenantID, agentID: pilot.agentID, repository: receipt }
    const admitted = await admitJoinedStore(controller, identity, receipt)
    service = admitted.service
    const resolver = authenticatedObjectiveStoreResolver(controller, admitted.client)
    assert.equal(admitted.admitted.storeID, admitted.resolved.storeID)
    assert.equal(admitted.binding.workingBranch, plan.branch)
    await provisionFencedAuthority(fenceDir)
    authority = await openFencedAuthority(fenceDir, { scope: "joined-p0-scope" })
    const owner = await authority.claimOwner({ expectedGeneration: 0, ownerNonce: "original-owner", now })
    const fence = { scope: owner.scope, generation: owner.generation, ownerNonce: owner.ownerNonce }
    const operationID = fullPlan.turnID + ":patch_contract"
    const pin = await (async () => {
      const reviewer = await independentChecker()
      continuity = await openContinuity(resolver, run, fullPlan, true)
      const trusted = { ...reviewer.pin, assignment: plan.assignment, criteria: plan.criteria }
      await assert.rejects(recordJoinedOperation({
        authority, fence, plan: fullPlan, owner: identity, operationID, continuity, source: launch, reviewer, scratch, pin: trusted,
      }), /Lost joined result acknowledgement/)
      return trusted
    })()
    const reviewSelection = {
      witness: witness(launch.snapshot, pin.checker, pin.publicKey), scope: identity.key,
      revision: plan.objectiveRevision, criteria: plan.criteria, reviewer: "fixture-independent-verifier", executor: identity.agentID,
    }
    launch = undefined
    const backup = await continuity.backup(randomUUID())
    const later = await continuity.advance()
    await continuity.close()
    continuity = undefined
    for (const dir of [run, join(scratch, "source"), join(scratch, "checkout")]) await rm(dir, { recursive: true, force: true })
    const unknownConversation = plan.key + ":unknown"
    const unknown = await retainUnknownOperation(authority, fence, unknownConversation, fullPlan.turnID + ":unknown_usage")
    await authority.close()
    authority = undefined
    const fenceEvidence = await fenceControls(fenceDir, "joined-p0-scope", owner, fullPlan, unknownConversation)
    authority = await openFencedAuthority(fenceDir, { scope: fence.scope, expectedMinimumGeneration: fenceEvidence.successorGeneration })
    const before = await authority.readSettingsRows()
    assert.equal([...before.keys()].filter(key => key.startsWith("usage-source:")).length, 1)
    let currentEvidenceReader = reviewSelection.reviewer
    let rawReceiptReads = 0
    const read = (principal = reviewSelection.reviewer, scope = identity.key, store = authority) => {
      const counted = {
        scope: store.scope,
        read: task => store.read(task),
        getEffect: (...args) => store.getEffect(...args),
        readOperationReceipt(...args) {
          rawReceiptReads++
          return store.readOperationReceipt(...args)
        },
      }
      return readJoinedReceipt(counted, identity, receipt, pin, {
        principal, scope, reviewer: reviewSelection.reviewer,
        currentReviewer: () => currentEvidenceReader,
      })
    }
    await assert.rejects(read(identity.agentID, identity.key), /Evidence read denied/)
    await assert.rejects(read(reviewSelection.reviewer, "foreign-conversation"), /Evidence read denied/)
    currentEvidenceReader = undefined
    await assert.rejects(read(reviewSelection.reviewer, identity.key), /Evidence read denied/)
    currentEvidenceReader = reviewSelection.reviewer
    assert.equal(rawReceiptReads, 0, "foreign, revoked and wrong-scope readers must be denied before loading the receipt")
    const deniedRawReads = rawReceiptReads
    const retained = await read()
    assert.equal(rawReceiptReads, 1, "authorized read loads the original retained receipt once")
    const authorizedReadsBeforeVerdict = rawReceiptReads - deniedRawReads
    await assert.rejects(read(reviewSelection.reviewer, identity.key, {
      ...authority,
      async readOperationReceipt(...args) {
        const row = await authority.readOperationReceipt(...args)
        currentEvidenceReader = undefined
        return row
      },
    }), /Evidence read denied/)
    currentEvidenceReader = reviewSelection.reviewer
    const { operation, selection, source, check, costUSD } = retained
    assert.equal(backup.checkpoint.revisionID, selection.revisionID)
    assert.notEqual(later, selection.revisionID)
    assert.equal(digest(source.captured), check.patch, "authorized read returns the selected bytes after the competing commit")
    // Hide only the Settings source. A committed effect and retirement are insufficient.
    await assert.rejects(read(reviewSelection.reviewer, identity.key, {
      ...authority,
      read: task => authority.read(tx => task({
        ...tx, get: key => key.includes("usage-source:") ? undefined : tx.get(key),
      })),
    }), /Missing or inconsistent usage source/)
    const associationsBefore = await admitted.client.associations()
    const recovery = await verifyRecovery(controller, admitted, identity, receipt, source, selection, later, check)
    const decision = await reviewRecoveredPatch(read, reviewSelection, source.captured)
    assert.equal(decision.patch, check.patch)
    const verdictPath = join(scratch, "review-decision.json")
    const record = { ...decision, operationID, revisionID: selection.revisionID }
    await writeFile(verdictPath, JSON.stringify(record), { flag: "wx", mode: 0o600 })
    await verifyAssociationChange(resolver, identity, receipt, source, selection)
    const identityRefused = await verifyIdentityRefusals(controller, admitted, identity, receipt)
    assert.deepEqual(await admitted.client.associations(), associationsBefore)
    assert.deepEqual(await read(), retained)
    assert.deepEqual(await authority.readSettingsRows(), before)

    await authority.close()
    authority = undefined

    // #464 / #485 phase on the exact joined Stow store and ledger.
    const ownerRoot = join(admitted.storeDir, "objective-owner")
    ledger = await openStandaloneWorkspaceLedger(ownerRoot)
    stow = await startNativeWorkspaceStore({
      cacheRoot: join(import.meta.dir, "../storage"), dataDir: join(ownerRoot, "data"),
      cacheDir: join(ownerRoot, "cache"), generation: 2,
    })
    const ownerStore = {
      get fence() { return ledger.fence },
      transaction: (run, current, expectedFence) => ledger.transaction(run, current, expectedFence),
    }
    const acquired = await acquireWorkspaceLifecycle(ownerStore)
    assert.equal(acquired.generation, ledger.fence.generation)
    let disconnects = 0
    let handle = bindWorkspaceLifecycle(ownerStore, acquired, () => { disconnects++ })
    let mode = "normal"
    const guardedApi = {
      ...stow.objects,
      put(key, data, options) { return handle.effect(() => stow.objects.put(key, data, options)) },
    }
    const workspace = { async fetch(request) {
      const name = new URL(request.url).pathname.slice(1)
      const payload = await request.json()
      if (mode === "lose" && name === "workspace-edit") {
        await workspacePhase(guardedApi, name, payload)
        throw new Error("Lost edit acknowledgement")
      }
      if (mode === "lose" && name === "workspace-inspect") throw new Error("Withheld inspection")
      if (name === "workspace-inspect") {
        let inspectionWrites = 0
        const counted = { ...guardedApi, writeCount: () => inspectionWrites,
          async put() { inspectionWrites++; throw new Error("Inspection attempted a write") } }
        return Response.json(await workspacePhase(counted, name, payload))
      }
      return Response.json(await workspacePhase(guardedApi, name, payload))
    } }
    const conflictOperation = fullPlan.turnID + ":conflict_edit"
    const pluginFor = () => createWorkspaceToolsPlugin({
      workspace, ledger: handle.ledger, readPaths: plan.limit.reads, writePaths: plan.limit.writes,
      operationID: async () => conflictOperation,
    })
    let tools = await registeredTools(pluginFor())
    const context = { sessionID: "ses_conflict", messageID: "msg_conflict", callID: "call_conflict" }
    const invoke = async (name, input, id = context.callID) => {
      const tool = tools.get(name)
      assert(tool, "missing workspace tool " + name)
      return JSON.parse((await tool.execute(input, { ...context, id })).content)
    }

    const reviewHead = async () => {
      const headID = (await readWorkspaceHead(stow.objects)).revisionID
      const revision = await readWorkspaceRevision(stow.objects, headID)
      const snapshot = await buildWorkspaceRevisionSnapshot(receipt, receipt.baseCommit, headID,
        revision.files.map(({ path, mode: fileMode, data }) => ({ path, mode: fileMode, data })))
      return { commit: snapshot.commit, tree: snapshot.tree, observedAt: 0 }
    }
    const review = await readReview(receipt, { reviewHead, list: async () => [] },
      { get: async () => { throw new Error("No retained check execution") } })
    assert.equal(review.repository?.bindingID, receipt.bindingID)
    assert.deepEqual(review.checks, [])
    assert.equal(review.coverage.worktree, "unverified")
    const selectedSnapshot = await buildWorkspaceRevisionSnapshot(receipt, receipt.baseCommit, selection.revisionID,
      (await readWorkspaceRevision(stow.objects, selection.revisionID)).files.map(({ path, mode: fileMode, data }) => ({ path, mode: fileMode, data })))
    assert.equal(selectedSnapshot.tree, source.snapshot.tree)
    assert.equal(matchesReviewHead(review.head, { base: receipt.baseCommit, ...selectedSnapshot }), false)

    const writesBeforeConflict = stow.api.writeCount()
    const conflict = await invoke(workspaceToolNames.edit, {
      expectedRevision: selection.parentRevision,
      edits: [{ path: "contract.json", text: JSON.stringify({ unit: "mill", scale: 999 }) + "\n", executable: true }],
    })
    assert.equal(conflict.status, "conflict")
    assert.equal(conflict.parentRevision, selection.parentRevision)
    assert.equal(conflict.headRevision, later)
    const candidate = conflict.candidateRevision
    assert.match(candidate, /^[0-9a-f-]{36}$/i)
    assert.equal((await readWorkspaceHead(stow.objects)).revisionID, later)
    const candidateRevision = await readWorkspaceRevision(stow.objects, candidate)
    const candidateContract = candidateRevision.files.find(file => file.path === "contract.json")
    assert.equal(candidateContract?.mode, 0o755)
    assert.equal(candidateContract?.executable, true)
    assert.equal(new TextDecoder().decode(candidateContract?.data), JSON.stringify({ unit: "mill", scale: 999 }) + "\n")
    const candidateSnapshot = await buildWorkspaceRevisionSnapshot(receipt, receipt.baseCommit, candidate,
      candidateRevision.files.map(({ path, mode: fileMode, data }) => ({ path, mode: fileMode, data })))
    assert.equal(matchesReviewHead(review.head, { base: receipt.baseCommit, ...candidateSnapshot }), false)
    assert.equal((await readWorkspaceRevision(stow.objects, later)).files.find(f => f.path === "contract.json")?.mode, 0o644)
    const writesAfterConflict = stow.api.writeCount()
    assert.equal(writesAfterConflict, writesBeforeConflict + 2)

    const inspected = await invoke(workspaceToolNames.editResult, { candidateRevision: candidate }, "inspect_conflict")
    assert.deepEqual(inspected, conflict)
    const writesDuringInspect = stow.api.writeCount() - writesAfterConflict
    assert.equal(writesDuringInspect, 0)
    const discarded = await invoke(workspaceToolNames.discard, { candidateRevision: candidate }, "discard_conflict")
    assert.deepEqual(discarded, { ...conflict, status: "discarded" })
    const writesAfterDiscard = stow.api.writeCount()
    assert.equal(writesAfterDiscard, writesAfterConflict)
    const headAfterDiscard = (await readWorkspaceHead(stow.objects)).revisionID
    assert.equal(headAfterDiscard, later)
    const discardedReplay = await invoke(workspaceToolNames.edit, {
      expectedRevision: selection.parentRevision,
      edits: [{ path: "contract.json", text: JSON.stringify({ unit: "mill", scale: 999 }) + "\n", executable: true }],
    })
    assert.deepEqual(discardedReplay, discarded)
    const discardedReplayWrites = stow.api.writeCount() - writesAfterDiscard
    assert.equal(discardedReplayWrites, 0)
    const candidateRead = await invoke(workspaceToolNames.read, { revisionID: candidate, path: "contract.json" }, "read_candidate")
    assert.equal(candidateRead.text, JSON.stringify({ unit: "mill", scale: 999 }) + "\n")
    assert.equal(candidateRead.executable, true)

    // #464 Stow ownership generation change through the production ledger fence
    // refuses the prior handle without moving head.
    await ledger.close()
    ledger = await openStandaloneWorkspaceLedger(ownerRoot)
    const takeover = await acquireWorkspaceLifecycle(ownerStore)
    assert.equal(takeover.generation, acquired.generation + 1)
    assert.equal(takeover.generation, ledger.fence.generation)
    assert.notEqual(takeover.ownerNonce, acquired.ownerNonce)
    let staleEffectCalls = 0, directStalePutAttempts = 0
    const staleHandle = handle
    await assert.rejects(staleHandle.effect(() => {
      staleEffectCalls++
      directStalePutAttempts++
      return stow.objects.put("workspace/stale-direct-write", new Uint8Array([1]))
    }), error => error instanceof StandaloneLedgerStaleGenerationError)
    await assert.rejects(staleHandle.dispose(), error => error instanceof StandaloneLedgerStaleGenerationError)
    assert.equal(staleEffectCalls, 0, "stale ledger fence must reject before the guarded Stow put callback")
    assert.equal(directStalePutAttempts, 0)
    assert.equal((await readWorkspaceHead(stow.objects)).revisionID, later)
    assert.equal(stow.api.writeCount(), writesAfterDiscard)
    let staleLedgerClaimRefusals = 0, staleWorkspaceFetches = 0, stalePutAttempts = 0
    const staleWorkspace = { async fetch(request) {
      staleWorkspaceFetches++
      const name = new URL(request.url).pathname.slice(1)
      const payload = await request.json()
      const staleApi = { ...stow.objects,
        put(key, data, options) {
          stalePutAttempts++
          return staleHandle.effect(() => stow.objects.put(key, data, options))
        } }
      return Response.json(await workspacePhase(staleApi, name, payload))
    } }
    const staleTools = await registeredTools(createWorkspaceToolsPlugin({
      workspace: staleWorkspace, ledger: staleHandle.ledger, readPaths: plan.limit.reads, writePaths: plan.limit.writes,
      operationID: async () => conflictOperation,
    }))
    const staleEdit = staleTools.get(workspaceToolNames.edit)
    assert(staleEdit, "missing stale workspace edit tool")
    await assert.rejects(staleEdit.execute({
      expectedRevision: later, edits: [{ path: "contract.json", text: JSON.stringify({ unit: "mill", scale: 1300 }) + "\n" }],
    }, { ...context, id: "call_stale_publish" }), error => {
      if (error instanceof StandaloneLedgerStaleGenerationError) staleLedgerClaimRefusals++
      return error instanceof StandaloneLedgerStaleGenerationError
    })
    assert.equal(staleLedgerClaimRefusals, 1, "stale scoped edit must reject in the ledger claim transaction")
    assert.equal(staleWorkspaceFetches, 0, "rejected claim must not reach the workspace fetch")
    assert.equal(stalePutAttempts, 0, "rejected claim must not reach the guarded Stow put")
    assert.equal((await readWorkspaceHead(stow.objects)).revisionID, later)
    assert.equal(stow.api.writeCount(), writesAfterDiscard)
    handle = bindWorkspaceLifecycle(ownerStore, takeover, () => { disconnects++ })
    tools = await registeredTools(pluginFor())
    const ownership = {
      before: acquired.generation, after: takeover.generation, staleHandleRejected: true,
      stalePublishRejected: true, seam: "standalone-ledger-fence",
      lifecycleAdapter: "standalone-workspace-lifecycle",
      stalePublishBoundary: {
        ledgerClaimRefusals: staleLedgerClaimRefusals, workspaceFetches: staleWorkspaceFetches,
        stowPutAttempts: stalePutAttempts, directStowEffectCalls: staleEffectCalls,
        directStowPutAttempts: directStalePutAttempts,
      },
    }

    // #485 unknown receipt and #464 terminal disposal.
    mode = "lose"
    const pending = await invoke(workspaceToolNames.edit, {
      expectedRevision: later,
      edits: [{ path: "contract.json", text: JSON.stringify({ unit: "mill", scale: 1200 }) + "\n" }],
    }, "call_pending")
    assert.equal(pending.status, "unknown")
    assert.equal(pending.parentRevision, later)
    const pendingCandidate = pending.candidateRevision
    assert.equal((await readWorkspaceHead(stow.objects)).revisionID, pendingCandidate)
    const writesAfterPending = stow.api.writeCount()
    assert.equal(await handle.status(), "active")
    assert.equal(await handle.dispose(), "draining")
    assert.equal(disconnects, 0)
    await assert.rejects(invoke(workspaceToolNames.edit, {
      expectedRevision: pendingCandidate, edits: [{ path: "contract.json", text: "closing\n" }],
    }, "call_closing"), /workspace closing/)
    await assert.rejects(handle.effect(async () => assert.fail("late write")), /workspace closing/)
    assert.equal(stow.api.writeCount(), writesAfterPending)
    mode = "normal"
    const recoveredReceipt = await invoke(workspaceToolNames.editResult, { candidateRevision: pendingCandidate }, "inspect_pending")
    assert.deepEqual(recoveredReceipt, { status: "committed", revisionID: pendingCandidate, parentRevision: later })
    assert.equal(await handle.status(), "released")
    assert.equal(disconnects, 1)
    assert.equal(await handle.dispose(), "released")
    assert.equal(disconnects, 1)
    await assert.rejects(invoke(workspaceToolNames.edit, {
      expectedRevision: pendingCandidate, edits: [{ path: "contract.json", text: "closed\n" }],
    }, "call_closed"), /workspace closing/)
    const pendingRevision = await readWorkspaceRevision(stow.objects, pendingCandidate)
    assert.equal(new TextDecoder().decode(pendingRevision.files.find(f => f.path === "contract.json")?.data),
      JSON.stringify({ unit: "mill", scale: 1200 }) + "\n")
    assert.equal(pendingRevision.parentRevision, later)

    // Clean restore of the exact joined selected revision from its checkpoint.
    const destination = memoryApi()
    destination.create = async () => {}
    destination.list = async () => ({ keys: [...destination.objects.keys()], truncated: false })
    const restored = await restoreWorkspaceObjects(destination, backup.snapshot, backup.checkpoint)
    assert.equal((await readWorkspaceHead(destination)).revisionID, selection.revisionID)
    const restoredFiles = await readWorkspaceRevision(destination, selection.revisionID)
    assert.deepEqual(restoredFiles.files.map(f => [f.path, f.mode, Buffer.from(f.data).toString("utf8")]).sort(),
      [["consumer.json", 0o644, JSON.stringify({ prefix: "$", divisor: 100, places: 2 }) + "\n"],
        ["contract.json", 0o644, JSON.stringify({ unit: "mill", scale: 1000 }) + "\n"]].sort())
    for (const excluded of [later, candidate, pendingCandidate]) {
      await assert.rejects(readWorkspaceRevision(destination, excluded), /not found|404|missing/i)
    }
    const restoredSnapshot = await buildWorkspaceRevisionSnapshot(receipt, receipt.baseCommit, selection.revisionID,
      restoredFiles.files.map(({ path, mode: fileMode, data }) => ({ path, mode: fileMode, data })))
    assert.equal(restoredSnapshot.tree, source.snapshot.tree)
    const restoredReview = await readReview(receipt, {
      reviewHead: async () => {
        const headID = (await readWorkspaceHead(destination)).revisionID
        const revision = await readWorkspaceRevision(destination, headID)
        const snapshot = await buildWorkspaceRevisionSnapshot(receipt, receipt.baseCommit, headID,
          revision.files.map(({ path, mode: fileMode, data }) => ({ path, mode: fileMode, data })))
        return { commit: snapshot.commit, tree: snapshot.tree, observedAt: 0 }
      },
      list: async () => [],
    }, { get: async () => { throw new Error("No retained check execution") } })
    assert.equal(matchesReviewHead(restoredReview.head, { base: receipt.baseCommit, ...restoredSnapshot }), true)

    const history = JSON.parse(await readFile(verdictPath, "utf8"))
    assert.deepEqual(history, record)
    assert.notEqual(history.revisionID, pendingCandidate)
    const intents = await ownerStore.transaction(tx => tx.list({ prefix: "workspace-tool:v1:" }))
    assert.equal(intents.size, 2)
    const rows = [...intents.values()]
    assert.equal(rows.some(row => row.discarded === true && row.result?.status === "conflict"), true)
    assert.equal(rows.some(row => row.result?.status === "committed" && row.candidateID === pendingCandidate), true)
    return {
      scope: "synthetic local joined fixture only; no deployed host, controller authority, independent signer or gate transition",
      baseRevision: pilot.expectedBaseCommit,
      binding: {
        objectiveID: pilot.runID, objectiveRevision: plan.objectiveRevision, criteria, goal: plan.goal,
        assignment: plan.assignment, approvalSHA256: plan.approvalSHA256, conversationKey: plan.key,
        creator: plan.creator, ownerHash: plan.ownerHash, tenantID: pilot.tenantID, agentID: pilot.agentID,
        repository: pilot.repository, branch: plan.branch, baseCommit: receipt.baseCommit,
        bindingSHA256: digest(JSON.stringify(receipt)), target: "contract", permission: plan.approval.permission, limit: plan.limit,
      },
      selection, headAfterAdvance: later,
      codingDecision: {
        ...decision, changedCriteriaRefused: true, changedBytesRefused: true, revokedVerifierRefused: true,
        historicalRevision: history.revisionID !== pendingCandidate, historicalVerdict: history.verdict,
      },
      independentRead: {
        authorized: true, selectedRevision: selection.revisionID, laterRevision: later,
        originalBytesMatch: digest(source.captured) === check.patch,
        foreignDenied: true, revokedDenied: true, wrongScopeDenied: true,
        deniedRawReads, authorizedReadsBeforeVerdict,
        noDispatchOrWrite: recovery.recoveryWrites === 0 && operation.effects[0].result.dispatches === 1,
      },
      check: { checker: check.checker, pass: check.pass, signed: true, tree: check.tree,
        workspace: check.workspace, patch: check.patch },
      recovery: { ...recovery, identityRefusals: identityRefused,
        settlement: { operationID, costUSD, date: operation.date, sourceID: operationID },
        git: { base: source.snapshot.base, tree: source.snapshot.tree, patch: source.snapshot.patch } },
      fencing: { ...fenceEvidence, operationSettled: operation.settled, operationRetirement: operation.retirement !== null,
        unknown: { state: unknown.effectState, reason: unknown.unknownReason } },
      ownership,
      controller: { mapIntegrity: admitted.mapIntegrity.algorithm, keyed: true, sequence: associationsBefore.sequence },
      conflict: { status: discarded.status, candidateRevision: candidate, parentRevision: selection.parentRevision,
        headRevision: later, headAfterDiscard,
        candidateMode: candidateContract?.mode, candidateBytes: Buffer.from(candidateContract?.data).toString("base64"),
        writesDuringInspect, discardedReplayWrites },
      disposal: { before: "draining", after: "released", disconnects: 1,
        pendingReceipt: recoveredReceipt.status, lateWriteRefused: true },
      review: { candidateMatchesHead: false, restoredMatchesHead: true,
        selectedTree: selectedSnapshot.tree, restoredTree: restoredSnapshot.tree },
      restore: { head: selection.revisionID, objects: restored.restoredObjects, bytes: restored.restoredBytes,
        excludedRejected: [later, candidate, pendingCandidate].length },
      writes: { conflict: writesAfterConflict - writesBeforeConflict, discard: writesAfterDiscard - writesAfterConflict,
        pending: writesAfterPending - writesAfterDiscard, recovery: recovery.recoveryWrites },
    }
  } finally {
    await continuity?.close().catch(() => undefined)
    await authority?.close().catch(() => undefined)
    await service?.close().catch(() => undefined)
    await stow?.stop().catch(() => undefined)
    await ledger?.close().catch(() => undefined)
    await rm(scratch, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(await runJoinedP0Proof(), null, 2))
}
