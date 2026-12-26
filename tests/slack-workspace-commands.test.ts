import { expect, test } from "bun:test"
import { handleSlackWorkspaceCommand, slackWorkspaceDiscardRequestID } from "../src/slack-workspace-commands"
import { handleSlackCommand, type SlackCommandServices } from "../src/slack-commands"
import type { PublicationRequest } from "../src/workspace-publication"
import type { SlackWorkspaceReview } from "../src/workspace-review"

const binding = { schemaVersion: 1, bindingID: "11111111-1111-4111-8111-111111111111", status: "pending", baseCommit: null, repository: "https://github.com/owner/repo", baseBranch: "main", workingBranch: "aboiteau/task" }
function fixture() {
  const calls: Array<{ method: string; body?: unknown }> = [], argv: string[][] = [], targets: Array<string | undefined> = []
  let status = 200, current: unknown = binding
  return {
    calls, argv, targets, setStatus(value: number) { status = value }, setBinding(value: unknown) { current = value },
    service: {
      repository: async (request: Request) => {
        calls.push({ method: request.method, ...(request.method === "PUT" ? { body: await request.json() } : {}) })
        return Response.json({ workspaceRepository: current }, { status })
      },
      check: async (command: string[], target?: string) => { argv.push(command); targets.push(target); return "Check queued; execution has not completed." },
      checks: async () => "No checks requested.",
    },
  }
}

test("repo delegates canonical selection to the existing route, accepts Slack autolinks, and stays intent-only", async () => {
  const f = fixture()
  const text = await handleSlackWorkspaceCommand("repo", "<https://GitHub.com/Owner/Repo.git|My repository> main aboiteau/task", f.service)
  expect(f.calls).toEqual([{ method: "PUT", body: { repository: binding.repository, baseBranch: "main", workingBranch: "aboiteau/task" } }])
  expect(text).toContain("first normal message")
  expect(text).toContain("started no runtime or provider")
  await handleSlackWorkspaceCommand("repo", "", f.service)
  await handleSlackWorkspaceCommand("repo", "status", f.service)
  expect(f.calls.slice(1)).toEqual([{ method: "GET" }, { method: "GET" }])
  expect(f.argv).toHaveLength(0)
})

test("invalid repo input never reaches selection and conflicts preserve existing work without forcing a new thread", async () => {
  const f = fixture()
  for (const args of ["https://user:SECRET@github.com/o/r main task", "https://github.com/o/r --upload-pack=evil task", "https://github.com/o/r main main", "<https://github.com/o/r|label> main task extra", "https://github.com/o/r.git.git main task", "https://github.com/o/r main refs/heads/task"]) {
    expect(await handleSlackWorkspaceCommand("repo", args, f.service)).not.toContain("SECRET")
  }
  expect(f.calls).toHaveLength(0)
  f.setStatus(409)
  const response = await handleSlackWorkspaceCommand("repo", "https://github.com/owner/repo main aboiteau/task", f.service)
  expect(response).toContain("preserving its files and history")
  expect(response).toContain("new subfolder")
  expect(response).toContain("copy only chosen files")
  expect(response).toContain("preserve originals")
  expect(response).toContain("ask before overwriting conflicts")
  expect(response).toContain("exclude workspace/runtime metadata")
  expect(response).toContain("needs its root binding")
  expect(response).toContain("eligible for `!check`")
  expect(response).not.toContain("new Slack thread")
  expect(f.calls).toHaveLength(1)
  expect(f.argv).toEqual([])
})

test("check default and explicit JSON argv are bounded, literal and Slack-decoded exactly once", async () => {
  const f = fixture()
  await handleSlackWorkspaceCommand("check", "", f.service)
  await handleSlackWorkspaceCommand("check", '["bun","test","literal;$(command)","a &amp;amp; b","&lt;x&gt;"]', f.service)
  expect(f.argv).toEqual([["bun", "--no-env-file", "--no-install", "test"], ["bun", "test", "literal;$(command)", "a &amp; b", "<x>"]])
  expect(f.targets).toEqual([undefined, undefined])
  expect(await handleSlackWorkspaceCommand("checks", "", f.service)).toBe("No checks requested.")
  expect(await handleSlackWorkspaceCommand("checks", '["bun"]', f.service)).toContain("Use `!checks`")
  for (const input of ["bun test", '"bun test"', '{}', '[]', '["bun",3]', '["bun","bad\\narg"]', '["bun","\\ud800"]', JSON.stringify(["bun", ...Array(64).fill("x")])]) {
    expect(await handleSlackWorkspaceCommand("check", input, f.service)).toContain("No check was requested")
  }
  expect(f.argv).toHaveLength(2)
})

test("--base targets the bound commit for default and exact JSON argv without changing command parsing", async () => {
  const f = fixture()
  await handleSlackWorkspaceCommand("check", "--base", f.service)
  await handleSlackWorkspaceCommand("check", '--base ["bun","test","literal;$(command)"]', f.service)
  expect(f.argv).toEqual([
    ["bun", "--no-env-file", "--no-install", "test"],
    ["bun", "test", "literal;$(command)"],
  ])
  expect(f.targets).toEqual(["bound_base", "bound_base"])

  const before = f.argv.length
  expect(await handleSlackWorkspaceCommand("check", "--base bun test", f.service)).toContain("No check was requested")
  expect(f.argv).toHaveLength(before)
})

test("workspace control failures do not leak service diagnostics and are never prompts", async () => {
  const replies: string[] = []
  const service = {
    workspace: { ...fixture().service, repository: async () => { throw new Error("SECRET-SERVICE-ERROR") } },
    reply: async (text: string) => { replies.push(text) },
  } satisfies Partial<SlackCommandServices>
  // Only workspace/reply services are invoked for these leading commands.
  const complete: SlackCommandServices = {
    getState: async () => ({}), runtime: () => ({ warm: true }), getDefaultModel: async () => "", getModels: async () => [], getSession: async () => { throw new Error("unexpected") }, listSessions: async () => [],
    switchModel: async () => {}, selectSession: async () => {}, newSession: async () => {}, steer: async () => "", stop: async () => "", leave: async () => "", listForms: async () => [], answerForm: async () => {}, cancelForm: async () => {}, usageText: async () => "", setupUrl: "", ...service,
  }
  expect(await handleSlackCommand("!repo", complete)).toBe(true)
  expect(replies[0]).not.toContain("SECRET")
  expect(replies[0]).toContain("inspect retained state")
})


test("an unbound repo status offers a general workspace without creating a binding or dispatching work", async () => {
  const f = fixture(); f.setBinding(null)
  const response = await handleSlackWorkspaceCommand("repo", "status", f.service)
  expect(response).toContain("general workspace is ready")
  expect(response).toContain("repository is optional")
  expect(response).toContain("create or edit files here")
  expect(response).toContain("needs its root binding")
  expect(response).toContain("eligible for `!check`")
  expect(f.calls).toEqual([{ method: "GET" }]); expect(f.argv).toEqual([])
})

test("conflicting registered roots remain unchanged and require explicit ordinary-tool instructions", async () => {
  const f = fixture(); f.setStatus(409)
  const response = await handleSlackWorkspaceCommand("repo", "https://github.com/other/project main task/other", f.service)
  expect(response).toContain("does not change the registered root repository")
  expect(response).toContain("explicitly ask me")
  expect(response).toContain("no checkout, copy, or model request")
  expect(f.calls).toHaveLength(1); expect(f.argv).toEqual([])
})


function retentionFixture() {
  let profile = { schemaVersion: 1, profileID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", revision: 1, retention: "persistent", name: null as string | null, status: "active" }
  const records = new Map<string, unknown>(), calls: Array<{ method: string; path: string; query: string; body?: Record<string, unknown> }> = []
  let unavailable = false
  const requestID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  const service = { ...fixture().service, discardRequestID: async () => requestID, workspace: async (request: Request) => {
    const url = new URL(request.url), body = request.method === "GET" ? undefined : await request.json() as Record<string, unknown>
    calls.push({ method: request.method, path: url.pathname, query: url.search, ...(body ? { body } : {}) })
    if (unavailable) return Response.json({ error: "SECRET-DIAGNOSTIC" }, { status: 503 })
    if (url.pathname === "/workspace/profile" && request.method === "GET") return Response.json({ workspace: profile })
    if (url.pathname === "/workspace/profile" && request.method === "PUT") {
      if (body?.expectedProfileID !== profile.profileID || body.expectedRevision !== profile.revision) return new Response(null, { status: 409 })
      profile = { ...profile, revision: profile.revision + 1, retention: String(body.retention), ...(body.name === undefined ? {} : { name: String(body.name) }) }
      return Response.json({ workspace: profile })
    }
    if (url.pathname === "/workspace/discard" && request.method === "GET") return Response.json({ discard: records.get(url.searchParams.get("requestID") ?? "") ?? null })
    if (url.pathname === "/workspace/discard" && request.method === "POST") {
      if (!records.has(String(body?.requestID))) records.set(String(body?.requestID), { schemaVersion: 1, requestID: body?.requestID, expectedProfileID: body?.expectedProfileID, expectedRevision: body?.expectedRevision, status: "prepared", createdAt: 1, completedAt: null })
      if (profile.profileID !== body?.expectedProfileID || profile.revision !== body?.expectedRevision || profile.retention !== "disposable") return new Response(null, { status: 409 })
      const discard = { schemaVersion: 1, requestID: body?.requestID, expectedProfileID: body?.expectedProfileID, expectedRevision: body?.expectedRevision, status: "complete", createdAt: 1, completedAt: 2 }
      records.set(String(body?.requestID), discard)
      profile = { ...profile, profileID: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", revision: 1, retention: "persistent", name: null }
      return Response.json({ discard, workspace: profile })
    }
    throw new Error("Unexpected workspace operation")
  } }
  return { service, calls, records, requestID, profile: () => profile, unavailable() { unavailable = true } }
}

test("workspace retention status is passive and first-class repository-free work is permanent", async () => {
  const f = retentionFixture()
  const text = await handleSlackWorkspaceCommand("workspace", "status", f.service)
  expect(text).toContain("persistent (the default)")
  expect(text).toContain("remain repository-free permanently")
  expect(text).toContain("no git initialization, commit or remote")
  expect(f.calls.map(call => [call.method, call.path])).toEqual([["GET", "/workspace/profile"]])
})

test("explicit disposable selection and named promotion update the same profile, preserving files/session", async () => {
  const f = retentionFixture(), original = f.profile().profileID
  const disposable = await handleSlackWorkspaceCommand("workspace", "disposable One-off analysis", f.service)
  expect(disposable).toContain("Recovery checkpoints remain in use until explicit")
  expect(disposable).toContain("going idle does not discard")
  expect(f.profile()).toMatchObject({ profileID: original, retention: "disposable", name: "One-off analysis" })
  const persistent = await handleSlackWorkspaceCommand("workspace", "persistent Research notes", f.service)
  expect(persistent).toContain("Existing files and session state were preserved")
  expect(f.profile()).toMatchObject({ profileID: original, retention: "persistent", name: "Research notes" })
  expect(f.calls.filter(call => call.method === "PUT").map(call => call.body)).toEqual([
    { expectedProfileID: original, expectedRevision: 1, retention: "disposable", name: "One-off analysis" },
    { expectedProfileID: original, expectedRevision: 2, retention: "persistent", name: "Research notes" },
  ])
  expect(f.calls.some(call => call.path === "/workspace/discard")).toBe(false)
})

test("discard is explicit and persistent work cannot be discarded implicitly", async () => {
  const f = retentionFixture()
  expect(await handleSlackWorkspaceCommand("workspace", "discard", f.service)).toContain("explicitly mark it disposable first")
  expect(f.calls.map(call => call.method)).toEqual(["GET", "GET", "POST"])
  for (const args of ["temporary", "discard now", "delete", "persistent " + "x".repeat(81), "disposable bad\nname"]) {
    const before = f.calls.length
    await handleSlackWorkspaceCommand("workspace", args, f.service)
    expect(f.calls).toHaveLength(before)
  }
})

test("old completed discard is looked up before current profile and never targets successor work", async () => {
  const f = retentionFixture()
  await handleSlackWorkspaceCommand("workspace", "disposable scratch", f.service)
  const first = await handleSlackWorkspaceCommand("workspace", "discard", f.service)
  expect(first).toContain("Disposable workspace discarded")
  const successor = { ...f.profile() }, before = f.calls.length
  const replay = await handleSlackWorkspaceCommand("workspace", "discard", f.service)
  expect(replay).toContain("Previously completed discard")
  expect(replay).toContain("No new workspace was discarded")
  expect(f.profile()).toEqual(successor)
  expect(f.calls.slice(before).map(call => [call.method, call.path])).toEqual([["GET", "/workspace/discard"]])
})

test("pending same-event discard retries only its frozen tuple without consulting current profile", async () => {
  const f = retentionFixture()
  await handleSlackWorkspaceCommand("workspace", "disposable scratch", f.service)
  const profile = f.profile()
  f.records.set(f.requestID, { schemaVersion: 1, requestID: f.requestID, expectedProfileID: profile.profileID, expectedRevision: profile.revision, status: "pending", createdAt: 1, completedAt: null })
  const before = f.calls.length
  await handleSlackWorkspaceCommand("workspace", "discard", f.service)
  expect(f.calls.slice(before).map(call => [call.method, call.path])).toEqual([["GET", "/workspace/discard"], ["POST", "/workspace/discard"]])
  expect(f.calls.at(-1)?.body).toEqual({ requestID: f.requestID, expectedProfileID: profile.profileID, expectedRevision: profile.revision })
})

test("discard event IDs are deterministic, conversation-scoped UUIDs and unavailable state never triggers cleanup", async () => {
  const a = await slackWorkspaceDiscardRequestID("C1:100.1", "Ev1")
  expect(a).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  expect(await slackWorkspaceDiscardRequestID("C1:100.1", "Ev1")).toBe(a)
  expect(await slackWorkspaceDiscardRequestID("C1:100.1", "Ev2")).not.toBe(a)
  expect(await slackWorkspaceDiscardRequestID("C2:100.1", "Ev1")).not.toBe(a)
  const f = retentionFixture(); f.unavailable()
  const text = await handleSlackWorkspaceCommand("workspace", "discard", f.service)
  expect(text).toContain("could not be verified")
  expect(text).not.toContain("SECRET")
  expect(f.calls.map(call => call.method)).toEqual(["GET"])
})

test("a new discard retry aliases the pending frozen tuple and its replay never reads successor state", async () => {
  const requestID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", canonicalID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
  const expectedProfileID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", calls: string[] = []
  const pending = { schemaVersion: 1, requestID: canonicalID, expectedProfileID, expectedRevision: 3, status: "pending", createdAt: 1, completedAt: null }
  let completed = false
  const service = { ...fixture().service, discardRequestID: async () => requestID, workspace: async (request: Request) => {
    const url = new URL(request.url); calls.push(request.method + " " + url.pathname + url.search)
    if (request.method === "POST") {
      expect(await request.json()).toEqual({ requestID, expectedProfileID, expectedRevision: 3 })
      completed = true
      return Response.json({ discard: { ...pending, requestID, status: "complete", completedAt: 2 } })
    }
    if (url.search) return Response.json({ discard: completed ? { ...pending, requestID, status: "complete", completedAt: 2 } : null })
    if (url.pathname === "/workspace/discard") return Response.json({ discard: pending })
    return Response.json({ workspace: { schemaVersion: 1, profileID: expectedProfileID, revision: 4, retention: "disposable", name: "Scratch", status: "discarding" } })
  } }
  expect(await handleSlackWorkspaceCommand("workspace", "discard", service)).toContain("Disposable workspace discarded")
  expect(calls).toEqual(["GET /workspace/discard?requestID=" + requestID, "GET /workspace/profile", "GET /workspace/discard", "POST /workspace/discard"])
  calls.length = 0
  expect(await handleSlackWorkspaceCommand("workspace", "discard", service)).toContain("Previously completed discard")
  expect(calls).toEqual(["GET /workspace/discard?requestID=" + requestID])
})


test("a previously refused discard keeps its prepared tuple and cannot refreeze successor disposable work", async () => {
  const f = retentionFixture(), original = { ...f.profile() }
  expect(await handleSlackWorkspaceCommand("workspace", "discard", f.service)).toContain("persistent")
  expect(f.records.get(f.requestID)).toMatchObject({ status: "prepared", expectedProfileID: original.profileID, expectedRevision: original.revision })
  Object.assign(f.profile(), { profileID: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", revision: 7, retention: "disposable", name: "New work" })
  const successor = { ...f.profile() }, before = f.calls.length
  expect(await handleSlackWorkspaceCommand("workspace", "discard", f.service)).toContain("not confirmed")
  expect(f.calls.slice(before).map(call => [call.method, call.path])).toEqual([["GET", "/workspace/discard"], ["POST", "/workspace/discard"]])
  expect(f.calls.at(-1)?.body).toEqual({ requestID: f.requestID, expectedProfileID: original.profileID, expectedRevision: original.revision })
  expect(f.profile()).toEqual(successor)
})

test("publish names the draft pull request and reports a refusal without claiming success", async () => {
  const f = fixture()
  const requestID = "bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb"
  const revision = { bindingID: requestID, base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40), remoteHead: null }
  const args = `${revision.bindingID} ${revision.base} ${revision.commit} ${revision.tree} none`
  const published = {
    ...f.service,
    publishRequestID: async () => requestID,
    publish: async (input: PublicationRequest) => {
      expect(input).toEqual({ requestID, title: "Ship the parser", revision })
      return Response.json({
        publication: { branch: "aboiteau/task", commit: "a".repeat(40), pullRequest: { number: 12, url: "https://github.com/o/r/pull/12", draft: true } },
      })
    },
  }
  const text = await handleSlackWorkspaceCommand("publish", `${args} Ship the parser`, published)
  expect(text).toContain("Draft pull request #12: https://github.com/o/r/pull/12")
  expect(text).toContain("Check results are available separately")

  const ready = {
    ...published,
    publish: async () => Response.json({
      publication: { branch: "aboiteau/task", commit: "a".repeat(40), pullRequest: { number: 12, url: "https://github.com/o/r/pull/12", draft: false } },
    }),
  }
  expect(await handleSlackWorkspaceCommand("publish", args, ready)).toStartWith("Pull request #12: https://github.com/o/r/pull/12")

  const refused = {
    ...published,
    publish: async () => Response.json({ error: "The agent is still working.", code: "WORKSPACE_BUSY" }, { status: 409 }),
  }
  const busy = await handleSlackWorkspaceCommand("publish", args, refused)
  expect(busy).toContain("The agent is still working.")
  expect(busy).not.toContain("Draft pull request #")

  const unavailable = await handleSlackWorkspaceCommand("publish", "", { ...f.service, publish: undefined })
  expect(unavailable).toContain("No push or pull request was attempted")
  const missingIdentity = await handleSlackWorkspaceCommand("publish", `${args} Ship the parser`, { ...published, publishRequestID: undefined })
  expect(missingIdentity).toContain("No push or pull request was attempted")
})

test("failed evidence directs Slack users to the pull request and limits retry guidance to recent publications", async () => {
  const f = fixture()
  const id = "bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb"
  const status = (requestID?: string) => handleSlackWorkspaceCommand("publish", "status", {
    ...f.service,
    publishRequestID: async () => id,
    publish: async () => { throw new Error("status must not publish") },
    publishStatus: async () => Response.json({
      publication: { requestID, pullRequest: { number: 12, url: "https://github.com/o/r/pull/12" } },
      evidence: { state: "failed" },
    }),
  })
  const reply = await status(id)
  expect(reply).toContain("Check the pull request for an evidence comment.")
  expect(reply).toContain(`\`!publish retry ${id}\` can resend evidence only for recent publications.`)
  for (const invalid of [undefined, "invalid"]) {
    const fallback = await status(invalid)
    expect(fallback).toContain("Check the pull request")
    expect(fallback).not.toContain("!publish retry")
  }
})

test("Slack distinguishes disabled evidence and permission failures", async () => {
  const f = fixture()
  const evidenceRequestID = "bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb"
  const status = (evidence: unknown) => handleSlackWorkspaceCommand("publish", "status", {
    ...f.service,
    publish: async () => { throw new Error("status must not publish") },
    publishRequestID: async () => evidenceRequestID,
    publishStatus: async () => Response.json({
      publication: { requestID: evidenceRequestID, pullRequest: { number: 12, url: "https://github.com/o/r/pull/12" } },
      evidence,
    }),
  })
  const disabled = await status({ state: "disabled" })
  expect(disabled).toContain("Review evidence comments are off")
  expect(disabled).toContain("Settings → GitHub")
  const denied = await status({ state: "failed", reason: "permission_denied" })
  expect(denied).toContain("Issues: Read and write or Pull requests: Read and write")
  expect(denied).toContain("Check the pull request for an evidence comment.")
})

test("Slack publication requires an explicit revision and retries only the frozen request ID", async () => {
  const f = fixture()
  const requestID = "bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb"
  const calls: unknown[] = []
  const service = {
    ...f.service,
    publishRequestID: async () => "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    publish: async (input: unknown) => {
      calls.push(input)
      return Response.json({ code: "WORKSPACE_PUBLICATION_PENDING", requestID }, { status: 503 })
    },
  }
  await handleSlackWorkspaceCommand("publish", "Unreviewed title", service)
  await handleSlackWorkspaceCommand("publish", `retry ${requestID} modified`, service)
  expect(calls).toEqual([])
  const reply = await handleSlackWorkspaceCommand("publish", `retry ${requestID}`, service)
  expect(calls).toEqual([{ requestID }])
  expect(reply).toContain(requestID)
})

test("Slack publishes only the positively confirmed revision shown in its preview", async () => {
  const f = fixture()
  const requestID = "bbbbbbbb-bbbb-8bbb-8bbb-bbbbbbbbbbbb"
  const baseCommit = "a".repeat(40), headCommit = "b".repeat(40), tree = "c".repeat(40)
  const checks: SlackWorkspaceReview["review"]["checks"] = [
    { requestID: "check-head", argv: ["bun", "test"], commit: headCommit, tree, status: "completed", comparison: "matches", result: { outcome: "passed", exitCode: 0, finishedAt: 1, provenance: "local_operator", cleanup: "confirmed" } },
    { requestID: "check-old", argv: ["bun", "test", "old"], commit: baseCommit, tree, status: "completed", comparison: "different", result: null },
  ]
  const reviewed = (repository: SlackWorkspaceReview["review"]["repository"], head: SlackWorkspaceReview["review"]["head"]): SlackWorkspaceReview => ({
    review: { repository, head, checks, coverage: { worktree: "unverified", baselineChecks: "not_run", testOrConfigChanges: "not_evaluated", acceptanceCriteria: "not_recorded" } },
    publication: null,
  })
  const bound = { bindingID: requestID, repository: "https://github.com/o/r", baseBranch: "main", workingBranch: "aboiteau/task", baseCommit, status: "bound" as const }
  const publishedIDs: string[] = []
  const service = {
    ...f.service,
    publishRequestID: async () => requestID,
    publish: async () => { throw new Error("explicit publish must not run for preview/confirm") },
    prepareReviewed: async (id: string, _scope: unknown, expected: { bindingID: string; base: string; commit: string; tree: string }) => Response.json({ confirmationID: id, revision: { ...expected, remoteHead: null } }),
    publicationScope: () => ({ actor: "U1", team: "T1", channel: "C1", thread: "ts1" }),
    publishReviewed: async (id: string) => {
      publishedIDs.push(id)
      return Response.json({ publication: { branch: "aboiteau/task", commit: headCommit, pullRequest: { number: 12, url: "https://github.com/o/r/pull/12", draft: true } } })
    },
    review: async () => reviewed(bound, { commit: headCommit, tree, observedAt: 1 }),
  }
  const preview = await handleSlackWorkspaceCommand("publish", "", service)
  expect(preview).toContain("Reviewed revision in this thread")
  expect(preview).toContain("Repository: https://github.com/o/r")
  expect(preview).toContain(headCommit)
  expect(preview).toContain("bun test: passed")
  expect(preview).toContain("Verification gaps: worktree: unverified")
  expect(preview).toContain("!publish confirm")
  expect(publishedIDs).toEqual([])
  const now = await handleSlackWorkspaceCommand("publish", `confirm ${requestID}`, service)
  expect(publishedIDs).toEqual([requestID])
  expect(now).toContain("Draft pull request #12: https://github.com/o/r/pull/12")
  const unbound = { ...service, review: async () => reviewed(null, null) }
  expect(await handleSlackWorkspaceCommand("publish", "", unbound)).toContain("No repository is bound")
  const unverified = { ...service, review: async () => reviewed(bound, null) }
  expect(await handleSlackWorkspaceCommand("publish", "", unverified)).toContain("could not be verified")
  const changed = {
    ...service,
    prepareReviewed: async (id: string, _scope: unknown, expected: { bindingID: string; base: string; commit: string; tree: string }) =>
      Response.json({ confirmationID: id, revision: { ...expected, commit: "d".repeat(40), remoteHead: null } }),
  }
  const refused = await handleSlackWorkspaceCommand("publish", "", changed)
  expect(refused).toContain("changed while preparing confirmation")
  expect(refused).not.toContain(requestID)
  const unavailable = { ...service, publishReviewed: undefined }
  expect(await handleSlackWorkspaceCommand("publish", `confirm ${requestID}`, unavailable)).toContain("Use `!publish status`")
  expect(publishedIDs).toEqual([requestID])
})

test("Slack retry reports the original failed publication was resolved in Work", async () => {
  const { service } = fixture()
  const requestID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
  const requests: unknown[] = []
  const text = await handleSlackWorkspaceCommand("publish", "retry " + requestID, {
    ...service,
    publishRequestID: async () => { throw new Error("Recovery must use the original request ID") },
    publish: async (input) => {
      requests.push(input)
      return Response.json({ requestID, draftRejectionResolved: true })
    },
  })
  expect(requests).toEqual([{ requestID }])
  expect(text).toContain("The failed publication attempt ended")
  expect(text).toContain("pushed branch remains on GitHub")
  expect(text).toContain("Refresh Review")
})
