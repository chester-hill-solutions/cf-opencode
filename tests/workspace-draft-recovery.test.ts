import { afterEach, describe, expect, test } from "bun:test"
import { workspacePublishRoute } from "../src/conversation/workspace-publish"
import {
  expectCode, fixture, headCommit, input, moved, otherID, publish, pull, reboundDeps, requestID, resetPublicationFetch, revision, rollJournal, status,
} from "./workspace-publication-fixture"

afterEach(resetPublicationFetch)

describe("confirmed draft creation rejection", () => {
  for (const rejection of [403, 422] as const) {
    test("ends an explicitly refused draft attempt after verifying the push and rechecking GitHub (" + rejection + ")", async () => {
      const f = fixture()
      f.github({ rejectDraft: rejection })
      const failed = await publish(f.deps())
      await expectCode(failed, 409, "WORKSPACE_DRAFT_CREATION_REJECTED", {
        draftRejection: rejection, error: expect.stringContaining("The branch was pushed"),
      })
      expect(JSON.stringify([...f.store])).not.toContain("synthetic provider diagnostic")
      expect(f.remote.head).toBe(headCommit)
      expect(f.actions.filter(action => action === "create draft")).toHaveLength(1)
      expect(f.controlBodies).toHaveLength(1)
      expect(await (await status(f.deps())).json()).toMatchObject({
        pending: { requestID, draftRejection: rejection }, publication: null,
      })
      const next = { ...input, requestID: otherID, revision: { ...revision, remoteHead: headCommit } }
      await expectCode(await publish(f.deps(), next), 503, "WORKSPACE_PUBLICATION_PENDING")
      await expectCode(await publish(f.deps(), { requestID }), 409, "WORKSPACE_DRAFT_CREATION_REJECTED")
      const resolve = { requestID, resolveDraftRejection: true }
      await expectCode(await workspacePublishRoute(new Request("https://conversation/workspace/publish", {
        method: "POST", body: JSON.stringify(resolve), headers: { "x-aboiteau-agent-publish": "1" },
      }), f.deps()), 403, "WORKSPACE_REVIEW_REQUIRED")
      await expectCode(await publish(f.deps({ token: async () => undefined }), resolve), 409, "GITHUB_CREDENTIAL_UNAVAILABLE")
      await expectCode(await publish(reboundDeps(f, otherID), resolve), 409, "WORKSPACE_PUBLICATION_CONFLICT")
      f.remote.head = moved
      await expectCode(await publish(f.deps(), resolve), 409, "WORKSPACE_DRAFT_RESOLUTION_BLOCKED")
      f.remote.head = headCommit
      f.remote.history.push({ ...pull(headCommit), state: "closed" })
      await expectCode(await publish(f.deps(), resolve), 409, "WORKSPACE_DRAFT_RESOLUTION_BLOCKED")
      f.remote.history.length = 0
      const ended = await publish(f.deps(), resolve)
      expect(ended.status).toBe(200)
      const result = await ended.json()
      expect(result).toMatchObject({ requestID, draftRejectionResolved: true, message: expect.stringContaining("branch remains on GitHub") })
      expect(await (await status(f.deps())).json()).toMatchObject({ pending: null, publication: null })
      const actions = [...f.actions]
      expect(await (await publish(f.deps(), resolve)).json()).toEqual(result)
      expect(await (await publish(f.deps(), { requestID })).json()).toEqual(result)
      expect(f.actions).toEqual(actions)
      expect(f.controlBodies).toHaveLength(1)
      expect(f.actions.filter(action => action === "create draft")).toHaveLength(1)

      f.github()
      const later = await publish(f.deps(), next)
      expect(later.status).toBe(200)
      expect(await later.json()).toMatchObject({ publication: { requestID: otherID } })
      const journal = await rollJournal(f.deps())
      expect(JSON.stringify(journal)).not.toContain(requestID)
      const archivedActions = [...f.actions]
      expect(await (await publish(f.deps(), resolve)).json()).toEqual(result)
      expect(f.actions).toEqual(archivedActions)
    })
  }

  test("retains the rejected attempt if the remote branch moves during the pull history read", async () => {
    const f = fixture()
    f.github({ rejectDraft: 403 })
    await expectCode(await publish(f.deps()), 409, "WORKSPACE_DRAFT_CREATION_REJECTED")
    f.github({ moveDuringDraftHistory: true })

    const resolved = await publish(f.deps(), { requestID, resolveDraftRejection: true })
    await expectCode(resolved, 409, "WORKSPACE_DRAFT_RESOLUTION_BLOCKED")
    expect(f.remote.head).toBe(moved)
    expect(await (await status(f.deps())).json()).toMatchObject({ pending: { requestID, draftRejection: 403 }, publication: null })
    expect(f.controlBodies).toHaveLength(1)
    expect(f.actions.filter(action => action === "create draft")).toHaveLength(1)
  })

  test("a matching draft found during resolution recovers the original receipt", async () => {
    const f = fixture()
    f.github({ rejectDraft: 403 })
    await expectCode(await publish(f.deps()), 409, "WORKSPACE_DRAFT_CREATION_REJECTED")
    f.remote.pull = pull(headCommit)
    const response = await publish(f.deps(), { requestID, resolveDraftRejection: true })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ publication: { requestID, commit: headCommit } })
    expect(f.controlBodies).toHaveLength(1)
    expect(f.actions.filter(action => action === "create draft")).toHaveLength(1)
  })

  test("cannot end attempts when delivery is ambiguous or rejection may reflect a competing pull", async () => {
    const resolve = { requestID, resolveDraftRejection: true }
    const unknown = fixture()
    unknown.github({ loseDraftResponse: true })
    await expectCode(await publish(unknown.deps()), 503, "WORKSPACE_PUBLICATION_PENDING")
    unknown.remote.offline = false
    delete unknown.remote.pull
    await expectCode(await publish(unknown.deps(), resolve), 409, "WORKSPACE_PUBLICATION_PENDING")
    expect(unknown.controlBodies).toHaveLength(1)
    expect(unknown.actions.filter(action => action === "create draft")).toHaveLength(1)

    const competing = fixture()
    competing.github({ rejectDraft: 422 })
    competing.remote.history.push(pull(headCommit, "other-base"))
    await expectCode(await publish(competing.deps()), 503, "WORKSPACE_PUBLICATION_PENDING")
    await expectCode(await publish(competing.deps(), resolve), 409, "WORKSPACE_PUBLICATION_PENDING")
    expect(competing.controlBodies).toHaveLength(1)
    expect(competing.actions.filter(action => action === "create draft")).toHaveLength(1)
  })
})
