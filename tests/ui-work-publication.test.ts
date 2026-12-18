import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { PublicationReceipt } from "../src/workspace-publication-contract"
import type { ReviewEvidenceSummary } from "../src/workspace-review-evidence"
import { readPublicationStatus, retryPublicationEvidence } from "../web/workspace/work-publication-data"

const { PublicationResult } = await import("../web/workspace/work-publication" as string) as {
  PublicationResult: (props: {
    publication: PublicationReceipt
    evidence: ReviewEvidenceSummary | null
    retry?: { pending: boolean; disabled: boolean; onRetry(): void }
  }) => ReactNode
}

const requestID = "11111111-1111-4111-8111-111111111111"
const commit = "b".repeat(40)
const tree = "c".repeat(40)
const moved = "d".repeat(40)
const repository = "https://github.com/owner/repo"
const publication: PublicationReceipt = {
  schemaVersion: 1, requestID, repository, branch: "aboiteau/task", baseBranch: "main", commit,
  pullRequest: { number: 42, url: `${repository}/pull/42`, draft: true }, publishedAt: 1,
}
const pending: ReviewEvidenceSummary = { state: "pending", commit, tree, commentURL: null }
const delivered: ReviewEvidenceSummary = {
  state: "delivered", commit, tree, commentURL: `${repository}/issues/42#issuecomment-99`,
}

let fetchMock: ReturnType<typeof spyOn<typeof globalThis, "fetch">> | undefined
afterEach(() => { fetchMock?.mockRestore(); fetchMock = undefined })

function render(evidence: ReviewEvidenceSummary | null, retry?: { pending: boolean; disabled: boolean; onRetry(): void }) {
  return renderToStaticMarkup(createElement(PublicationResult, { publication, evidence, retry }))
}

describe("Work review-evidence retry surface", () => {
  test("renders Retry evidence for an enabled publication with pending evidence", () => {
    const markup = render(pending, { pending: false, disabled: false, onRetry() {} })
    expect(markup).toContain("Review evidence pending.")
    expect(markup).toContain("Retry evidence")
    const failed = render({ state: "failed", commit, tree, commentURL: null, reason: "permission_denied" },
      { pending: true, disabled: false, onRetry() {} })
    expect(failed).toContain("Review evidence not delivered.")
    expect(failed).toContain("Issues: Read and write or Pull requests: Read and write")
    expect(failed).toContain("Retrying evidence…")
    const disabled = render({ state: "disabled", commit, tree, commentURL: null },
      { pending: false, disabled: false, onRetry() {} })
    expect(disabled).toContain("Review evidence comments are off")
    expect(disabled).not.toContain("Retry evidence")
    const linked = render(delivered, { pending: false, disabled: false, onRetry() {} })
    expect(linked).toContain(`${repository}/issues/42#issuecomment-99`)
    expect(linked).not.toContain("Retry evidence")
  })

  test("reads pending evidence after enable and retries it through the publish resume route", async () => {
    fetchMock = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      expect(String(input)).toBe("/api/conversations/work%3A1/workspace/publish")
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-token")
      if (init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({ requestID })
        return Response.json({ publication, evidence: delivered })
      }
      return Response.json({ selection: null, pending: null, publication, evidence: pending })
    }, { preconnect: () => {} }))
    const status = await readPublicationStatus("test-token", "work:1", new AbortController().signal)
    expect(status.publication?.requestID).toBe(requestID)
    expect(status.evidence).toEqual(pending)
    expect(render(status.evidence, { pending: false, disabled: false, onRetry() {} })).toContain("Retry evidence")
    const retried = await retryPublicationEvidence("test-token", "work:1", publication, pending)
    expect(retried.publication.requestID).toBe(requestID)
    expect(retried.evidence).toEqual(delivered)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  test("refuses retry responses for another receipt or evidence revision", async () => {
    fetchMock = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ publication: { ...publication, commit: moved }, evidence: delivered }))
      .mockResolvedValueOnce(Response.json({ publication, evidence: { ...delivered, tree: moved } }))
    await expect(retryPublicationEvidence("test-token", "work:1", publication, pending)).rejects.toThrow("receipt does not match")
    await expect(retryPublicationEvidence("test-token", "work:1", publication, pending)).rejects.toThrow("evidence does not match")
  })
})
