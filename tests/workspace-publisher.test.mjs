import assert from "node:assert/strict"
import test from "node:test"
import { HEAD, memoryApi } from "../bench/hybrid/storage/workspace-test-helpers.mjs"
import {
  acquireWorkspacePublisher, applyWorkspaceEdits, cancelUnissuedNativeWorkspaceWriter, createWorkspace, readWorkspaceHead,
  readWorkspaceWriters, reserveNativeWorkspaceWriter,
} from "../runtime/stow/workspace.mjs"

test("managed publisher transfer preserves HEAD history and refuses stale retry or implicit acquisition", async () => {
  const api = memoryApi()
  const first = await acquireWorkspacePublisher(api) // before first import
  const base = await createWorkspace(first)
  assert.equal((await readWorkspaceWriters(api)).publisher.epoch, 1)
  const update = [{ path: "file", data: "one" }]
  const committed = await applyWorkspaceEdits(first, base.revisionID, update)
  assert.equal(committed.status, "committed")
  const prior = await readWorkspaceWriters(api)
  const next = await acquireWorkspacePublisher(api)
  const current = await readWorkspaceWriters(api)
  assert.deepEqual(current.completed, prior.completed)
  assert.equal(current.revisionID, committed.revisionID)
  assert.equal(current.publisher.epoch, prior.publisher.epoch + 1)
  assert.notEqual(current.publisher.nonce, prior.publisher.nonce)
  await assert.rejects(acquireWorkspacePublisher(first), /cannot transfer/)
  for (const stale of [first, api]) {
    await assert.rejects(applyWorkspaceEdits(stale, committed.revisionID, update), /publisher is stale/)
  }
  assert.deepEqual(await readWorkspaceWriters(api), current)
  assert.equal((await applyWorkspaceEdits(next, committed.revisionID, update)).status, "committed")
})

test("publisher takeover refuses a concurrent publication and preserves pending native work", async () => {
  const api = memoryApi()
  const { revisionID } = await createWorkspace(api)
  const first = await acquireWorkspacePublisher(api)
  let attempts = 0
  const racing = { ...api, async put(...args) {
    attempts++
    await applyWorkspaceEdits(first, revisionID, [{ path: "file", data: "winner" }])
    return api.put(...args)
  } }
  await assert.rejects(acquireWorkspacePublisher(racing), /changed during publisher takeover/)
  assert.equal(attempts, 1)
  const head = await readWorkspaceWriters(api)
  assert.notEqual(head.revisionID, revisionID)
  assert.equal(head.publisher.epoch, 1)
  const request = {
    expectedRevision: head.revisionID, jobID: crypto.randomUUID(),
    candidateRevisionID: crypto.randomUUID(), intentSHA256: "a".repeat(64),
  }
  const { owner } = await reserveNativeWorkspaceWriter(first, request)
  const successor = await acquireWorkspacePublisher(api)
  assert.deepEqual((await readWorkspaceWriters(successor)).owner, owner)
  const before = api.writeCount()
  await assert.rejects(cancelUnissuedNativeWorkspaceWriter(first, request), /publisher is stale/)
  assert.equal(api.writeCount(), before)
  assert.deepEqual(await cancelUnissuedNativeWorkspaceWriter(successor, request), { status: "cancelled" })
})

test("lost takeover response requires exact readback, without a second PUT", async () => {
  const api = memoryApi()
  const { revisionID } = await createWorkspace(api)
  const writes = api.writeCount()
  const current = await acquireWorkspacePublisher({ ...api, async put(...args) {
    await api.put(...args)
    throw new Error("reply lost")
  } })
  assert.equal(api.writeCount(), writes + 1)
  assert.equal((await readWorkspaceHead(current)).revisionID, revisionID)
  await assert.rejects(acquireWorkspacePublisher({ ...api, async put() { throw new Error("not sent") } }), /not sent/)
})

test("an edit losing its HEAD race cannot reserve a writer under the new publisher", async () => {
  const api = memoryApi()
  const { revisionID } = await createWorkspace(api)
  let rotate = false
  const first = await acquireWorkspacePublisher({ ...api, async put(key, bytes, options) {
    if (rotate && key === HEAD) {
      rotate = false
      await acquireWorkspacePublisher(api)
    }
    return api.put(key, bytes, options)
  } })
  rotate = true
  await assert.rejects(applyWorkspaceEdits(first, revisionID, [{ path: "file", data: "late" }]), /publisher is stale/)
  const head = await readWorkspaceWriters(api)
  assert.equal(head.publisher.epoch, 2)
  assert.equal(head.revisionID, revisionID)
  assert.equal(head.owner, null)
  assert.deepEqual(head.queue, [])
})
