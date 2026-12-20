import { expect, test } from "bun:test"
import { startupBrief } from "../startup/brief.ts"
import {
  CREDENTIAL_CONSENT_ACTIONS,
  CREDENTIAL_CONSENT_DISCOVER_STATES,
  GITHUB_REPOSITORY_INSPECTION_OPERATION,
  GITHUB_REPOSITORY_INSPECTION_REFERENCE,
  GITHUB_SETUP_PATH,
  credentialConsentRequest,
  credentialConsentSpec,
  type CredentialConsentInput,
} from "./credential-consent-spec.ts"

test("maps only discover, request, status, use and release to the fixed Worker contract", () => {
  expect(CREDENTIAL_CONSENT_ACTIONS).toEqual(["discover", "request", "status", "use", "release"])
  expect(CREDENTIAL_CONSENT_DISCOVER_STATES).toEqual(["missing", "expired", "approval_required"])
  expect(GITHUB_SETUP_PATH).toBe("/settings/#github")
  expect(credentialConsentRequest({ action: "discover" })).toEqual({ action: "discover" })
  expect(credentialConsentRequest({
    action: "discover", repository: "example/repo", requestId: "req_1", operationId: "op_1",
  } as CredentialConsentInput)).toEqual({ action: "discover" })
  expect(credentialConsentRequest({ action: "request", repository: "Example/Project" })).toEqual({
    action: "request",
    ref: GITHUB_REPOSITORY_INSPECTION_REFERENCE,
    operation: GITHUB_REPOSITORY_INSPECTION_OPERATION,
    resource: "Example/Project",
  })
  expect(credentialConsentRequest({ action: "status", requestId: "req_1" })).toEqual({ action: "status", requestId: "req_1" })
  expect(credentialConsentRequest({ action: "use", requestId: "req_1" })).toEqual({
    action: "use", requestId: "req_1", operationId: "req_1",
  })
  expect(credentialConsentRequest({ action: "use", requestId: "req_1", operationId: "op_custom" })).toEqual({
    action: "use", requestId: "req_1", operationId: "op_custom",
  })
  expect(credentialConsentRequest({ action: "release", requestId: "req_1" })).toEqual({ action: "release", requestId: "req_1" })
})

test("never forwards arbitrary fields, operations, refs or owner decisions", () => {
  const arbitrary = {
    action: "request",
    repository: "example/repo",
    requestId: "req_1",
    operationId: "op_1",
    ref: "vault://elsewhere",
    operation: "github.repository.delete",
    decision: "allow",
    method: "POST",
    path: "/repos/example/repo",
    credential: "raw-secret",
  } as CredentialConsentInput
  expect(credentialConsentRequest(arbitrary)).toEqual({
    action: "request",
    ref: "vault://connection/github",
    operation: "github.repository.inspect",
    resource: "example/repo",
  })
  expect(credentialConsentSpec(async () => "ok").name).toBe("github_repository_inspection")
})

test("rejects invalid actions, repositories and identifiers before any host call", () => {
  for (const input of [
    { action: "decision", requestId: "req_1" },
    { action: "request" },
    { action: "request", repository: "https://github.com/example/repo" },
    { action: "request", repository: "example/.." },
    { action: "request", repository: "example/repo/extra" },
    { action: "status" },
    { action: "status", requestId: "bad id" },
    { action: "use", requestId: "req_1", operationId: "bad id" },
    { action: "release", requestId: "x".repeat(129) },
  ]) {
    expect(() => credentialConsentRequest(input as CredentialConsentInput)).toThrow()
  }
})

test("startup brief lists the consent tool only when the plugin registered it", () => {
  const withTool = startupBrief({ v: 1 }, { github_repository_inspection: {} }, () => false)
  expect(withTool).toContain("github_repository_inspection")
  const withoutTool = startupBrief({ v: 1 }, { use_credential: {} }, () => false)
  expect(withoutTool).toContain("use_credential")
  expect(withoutTool).not.toContain("github_repository_inspection")
})
