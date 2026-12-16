import { afterEach, describe, expect, test } from "bun:test"
import { confirmWorkspacePublish, prepareWorkspacePublishConfirmation } from "../src/conversation/workspace-publish"
import { baseCommit, binding, expectCode, fixture, headCommit, otherID, pull, requestID, resetPublicationFetch, revision, tree } from "./workspace-publication-fixture"

afterEach(resetPublicationFetch)

describe("Slack publication confirmation", () => {
  test("frozen Slack confirmation refuses another actor or thread without publication effects", async () => {
    const f = fixture(); f.github()
    const scope = { actor: "U1", team: "T1", channel: "C1", thread: "ts1" }
    const deps = f.deps({ reviewHead: async () => ({ commit: headCommit, tree }) })
    const prepared = await prepareWorkspacePublishConfirmation(deps, requestID, scope, { bindingID: binding.bindingID, base: baseCommit, commit: headCommit, tree })
    expect(prepared.status).toBe(200)
    const wrongActor = await confirmWorkspacePublish(deps, requestID, { ...scope, actor: "U2" })
    expect(wrongActor.status).toBe(409)
    const wrongThread = await confirmWorkspacePublish(deps, requestID, { ...scope, thread: "ts2" })
    expect(wrongThread.status).toBe(409)
    expect(f.actions).not.toContain("push")
  })

  test("frozen Slack confirmation reports stale when remote moves after preview", async () => {
    const g = fixture(); g.github()
    const scope = { actor: "U1", team: "T1", channel: "C1", thread: "ts1" }
    const remoteDeps = g.deps({ reviewHead: async () => ({ commit: headCommit, tree }) })
    expect((await prepareWorkspacePublishConfirmation(remoteDeps, otherID, scope, { bindingID: binding.bindingID, base: baseCommit, commit: headCommit, tree })).status).toBe(200)
    g.remote.head = "e".repeat(40)
    const remoteChanged = await confirmWorkspacePublish(remoteDeps, otherID, scope)
    expect(remoteChanged.status).toBe(409)
    expect(await remoteChanged.json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_STALE" })
    expect(g.actions).not.toContain("push")
  })

  test("does not prepare a confirmation when the checkout moved after Review rendered", async () => {
    const f = fixture(); f.github()
    const scope = { actor: "U1", team: "T1", channel: "C1", thread: "ts1" }
    const deps = f.deps({ reviewHead: async () => ({ commit: "d".repeat(40), tree }) })
    const response = await prepareWorkspacePublishConfirmation(deps, requestID, scope, { bindingID: binding.bindingID, base: baseCommit, commit: headCommit, tree })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_STALE" })
    expect(f.actions).not.toContain("push")
  })

  test("a successful Slack confirmation replays under the same ID without repeating effects", async () => {
    const f = fixture(); f.github(); f.remote.pull = pull(headCommit)
    const scope = { actor: "U1", team: "T1", channel: "C1", thread: "ts1" }
    const deps = f.deps({ reviewHead: async () => ({ commit: headCommit, tree }) })
    expect((await prepareWorkspacePublishConfirmation(deps, requestID, scope, { bindingID: binding.bindingID, base: baseCommit, commit: headCommit, tree })).status).toBe(200)
    const first = await confirmWorkspacePublish(deps, requestID, scope)
    expect(first.status).toBe(200)
    const actions = [...f.actions]
    const replay = await confirmWorkspacePublish(deps, requestID, scope)
    expect(replay.status).toBe(200)
    expect(await replay.json()).toEqual(await first.clone().json())
    expect(f.actions).toEqual(actions)
  })

  test("a moved checkout refused by runtime is durably stale before any push", async () => {
    const f = fixture(); f.github()
    const scope = { actor: "U1", team: "T1", channel: "C1", thread: "ts1" }
    const deps = f.deps({ reviewHead: async () => ({ commit: headCommit, tree }), useReadyControl: async () => Response.json({ code: "WORKSPACE_PUBLICATION_STALE" }, { status: 409 }) })
    expect((await prepareWorkspacePublishConfirmation(deps, requestID, scope, { bindingID: binding.bindingID, base: baseCommit, commit: headCommit, tree })).status).toBe(200)
    const response = await confirmWorkspacePublish(deps, requestID, scope)
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ code: "WORKSPACE_PUBLICATION_STALE" })
    expect(f.actions).not.toContain("push")
  })

  test("refuses reviewed publish when no head is verified or GitHub is unreachable, without pushing", async () => {
    const f = fixture()
    f.github()
    const scope = { actor: "U1", team: "T1", channel: "C1", thread: "ts1" }
    await expectCode(await prepareWorkspacePublishConfirmation(f.deps({ reviewHead: async () => null }), otherID, scope, revision), 409, "WORKSPACE_PUBLICATION_REVIEW_REQUIRED")
    const warm = f.deps({ reviewHead: async () => ({ commit: headCommit, tree, observedAt: 1 }) })
    f.remote.offline = true
    await expectCode(await prepareWorkspacePublishConfirmation(warm, otherID, scope, revision), 409, "WORKSPACE_PUBLICATION_REVIEW_REQUIRED")
    expect(f.actions).not.toContain("push")
  })
})
