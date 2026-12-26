import { expect, test } from "bun:test"
import type { GithubConsentView } from "../src/agent-credential-consent"
import {
  consentActions,
  consentFailureMessage,
  consentStatusLabel,
  consentStatusTone,
  parseGithubConsentList,
} from "../web/settings/github-consent"

function view(overrides: Partial<GithubConsentView> = {}): GithubConsentView {
  return {
    requestId: "req_1",
    leaseId: null,
    attemptId: null,
    receiptId: null,
    agentId: "agent-1",
    actorId: "user-1",
    decidedBy: null,
    operation: "github.repository.inspect",
    resource: "chester-hill-solutions/vault",
    revision: "initial",
    state: "pending",
    leaseState: null,
    attemptState: null,
    reason: null,
    createdAt: 1_800_000_000_000,
    decidedAt: null,
    expiresAt: 1_800_000_300_000,
    unresolved: false,
    ...overrides,
  }
}

test("approval list parsing rejects unknown or malformed rows", () => {
  expect(parseGithubConsentList({ items: [view()] })).toEqual([view()])
  for (const invalid of [
    null,
    {},
    { items: "nope" },
    { items: [], extra: true },
    { items: [{ ...view(), credential: "secret" }] },
    { items: [{ ...view(), state: "approved-ish" }] },
    { items: [{ ...view(), leaseState: "active" }] },
    { items: [{ ...view(), reason: "raw upstream error" }] },
    { items: [{ ...view(), requestId: "" }] },
  ]) expect(() => parseGithubConsentList(invalid)).toThrow("Invalid approval response")
})

test("only pending requests can be allowed or denied and active approvals can be revoked", () => {
  expect(consentActions(view())).toEqual(["allow", "deny"])
  expect(consentActions(view({ state: "approved", leaseState: "active" }))).toEqual(["revoke"])
  expect(consentActions(view({ state: "approved", leaseState: "consumed", unresolved: true }))).toEqual([])
  expect(consentActions(view({ state: "approved", leaseState: "consumed", attemptState: "succeeded" }))).toEqual([])
  expect(consentActions(view({ state: "denied" }))).toEqual([])
  expect(consentActions(view({ state: "expired" }))).toEqual([])
})

test("pause keeps review and revoke controls but removes allow and deny", () => {
  expect(consentActions(view(), true)).toEqual(["revoke"])
  expect(consentActions(view({ state: "approved", leaseState: "active" }), true)).toEqual(["revoke"])
  expect(consentActions(view({ state: "approved", leaseState: "revoked" }), true)).toEqual([])
  expect(consentActions(view({ state: "approved", leaseState: "consumed" }), true)).toEqual([])
  expect(consentActions(view({ state: "denied" }), true)).toEqual([])
  expect(consentActions(view({ state: "cancelled" }), true)).toEqual([])
  expect(consentActions(view({ state: "expired" }), true)).toEqual([])
})

test("approval status copy reports negative and uncertain outcomes without claiming access", () => {
  expect(consentStatusLabel(view({ state: "approved", attemptState: "succeeded" }))).toContain("completed")
  expect(consentStatusLabel(view({ state: "approved", attemptState: "refused", reason: "insufficient_scope" }))).toContain("refused")
  expect(consentStatusLabel(view({ state: "approved", leaseState: "consumed", unresolved: true }))).toContain("uncertain")
  expect(consentStatusLabel(view())).toBe("Waiting for owner")
  expect(consentStatusTone(view({ attemptState: "refused" }))).toBe("error")
  expect(consentStatusTone(view({ unresolved: true }))).toBe("warning")
  expect(consentStatusTone(view({ attemptState: "succeeded" }))).toBe("success")
})

test("approval errors explain stale, expired and unauthorized outcomes", () => {
  expect(consentFailureMessage(Object.assign(new Error("no"), { status: 409 }))).toContain("Refresh")
  expect(consentFailureMessage(Object.assign(new Error("no"), { status: 410 }))).toContain("expired")
  expect(consentFailureMessage(Object.assign(new Error("no"), { status: 403 }))).toContain("owner")
  expect(consentFailureMessage(Object.assign(new Error("no"), { status: 423 }))).toContain("paused")
  expect(consentFailureMessage(new Error("offline"))).toContain("Refresh")
})
