import { afterEach, describe, expect, test } from "bun:test"
import { fixture, headCommit, publish, requestID, resetPublicationFetch, status, tree } from "./workspace-publication-fixture"

afterEach(resetPublicationFetch)

const evidenceCapability = async () => ({ enabled: true, login: "fixture" })

interface EvidenceBody {
  evidence?: { state: string; commit: string; tree: string; commentURL: string | null }
}

async function bodyOf(response: Response): Promise<EvidenceBody> {
  return await response.json() as EvidenceBody
}

function retainedCheck(input: { argv: string[] }) {
  return {
    requestID: "44444444-4444-4444-8444-444444444444",
    argv: input.argv,
    commit: headCommit,
    tree,
    status: "completed" as const,
    comparison: "matches" as const,
    result: {
      outcome: "passed" as const, exitCode: 0, finishedAt: 1700000001000,
      provenance: "local_operator" as const, cleanup: "confirmed" as const,
    },
  }
}

function firstStoredEvidence(store: Map<string, unknown>): { record: Record<string, unknown>; check: Record<string, unknown> } {
  const stored = store.get("workspaceReviewEvidence") as Record<string, unknown>[] | undefined
  const record = stored?.[0]
  const checks = record?.checks as Record<string, unknown>[] | undefined
  const check = checks?.[0]
  if (!record || !check) throw new Error("Expected a retained evidence record")
  return { record, check }
}

function expectHidden(value: string, hidden: readonly string[]): void {
  for (const item of hidden) expect(value).not.toContain(item)
}

describe("retained v1 evidence migration", () => {
  test("migrates a retained delivered v1 record on read and resume without GitHub calls", async () => {
    const f = fixture()
    f.github()
    const secret = `ghp_${"d".repeat(36)}`
    const deps = f.deps({
      evidenceCapability,
      reviewChecks: async () => [retainedCheck({ argv: ["bun", "test"] })],
    })
    expect((await bodyOf(await publish(deps))).evidence?.state).toBe("delivered")
    const firstCommentID = f.comments[0]?.id
    const firstBody = f.comments[0]?.body
    const { record, check } = firstStoredEvidence(f.store)
    const v1: Record<string, unknown> = {
      ...record, schemaVersion: 1,
      checks: [{ ...check, argv: ["bun", "test", secret, "/workspace/project/secret.txt"] }],
    }
    delete v1.failureReason
    const calls = [...f.actions]
    f.store.set("workspaceReviewEvidence", [v1])
    expect((await bodyOf(await status(deps))).evidence).toMatchObject({ state: "delivered", commit: headCommit, tree })
    expectHidden(JSON.stringify(f.store.get("workspaceReviewEvidence")), [secret, "/workspace/project"])
    expect(f.actions).toEqual(calls)
    f.store.set("workspaceReviewEvidence", [v1])
    expect((await bodyOf(await publish(deps, { requestID }))).evidence)
      .toMatchObject({ state: "delivered", commit: headCommit, tree })
    expectHidden(JSON.stringify(f.store.get("workspaceReviewEvidence")), [secret, "/workspace/project"])
    expect((f.store.get("workspaceReviewEvidence") as Record<string, unknown>[])[0]?.schemaVersion).toBe(2)
    expect(f.actions).toEqual(calls)
    expect(f.comments).toHaveLength(1)
    expect(f.comments[0]?.id).toBe(firstCommentID)
    expect(f.comments[0]?.body).toBe(firstBody)
  })

  test("redacts and migrates a retained v1 evidence record before saving it on retry", async () => {
    const f = fixture()
    f.github()
    const secret = `ghp_${"c".repeat(36)}`
    const deps = f.deps({
      evidenceCapability,
      reviewChecks: async () => [retainedCheck({ argv: ["bun", "test"] })],
    })
    expect((await bodyOf(await publish(deps))).evidence?.state).toBe("delivered")
    const firstCommentID = f.comments[0]?.id
    const { record, check } = firstStoredEvidence(f.store)
    const v1: Record<string, unknown> = {
      ...record, schemaVersion: 1, delivery: "failed", commentID: null, commentURL: null, attempts: 1,
      checks: [{ ...check, argv: [
        "bun", "test", secret, "/workspace/project/secret.txt", "Authorization: token abcdefghijklmnop",
      ] }],
    }
    delete v1.failureReason
    f.store.set("workspaceReviewEvidence", [v1])
    f.github()
    const retry = await publish(deps, { requestID })
    expect(retry.status).toBe(200)
    expect((await bodyOf(retry)).evidence?.state).toBe("delivered")
    expectHidden(JSON.stringify(f.store.get("workspaceReviewEvidence")), [secret, "/workspace/project", "abcdefghijklmnop"])
    const saved = (f.store.get("workspaceReviewEvidence") as Record<string, unknown>[])[0]
    expect(saved?.schemaVersion).toBe(2)
    const comment = f.comments[0]
    expect(f.comments).toHaveLength(1)
    expect(comment?.id).toBe(firstCommentID)
    expectHidden(comment?.body ?? "", [secret, "/workspace/project"])
    expect(comment?.body).toContain("<redacted>")
    expect(comment?.body).toContain("<path>")
    expect(f.actions.filter((action) => action === "push")).toHaveLength(1)
  })
})
