import { expect, test } from "bun:test"
import {
  effectiveGithubConsentPolicyRevision,
  githubConsentActive,
  githubConsentConfigured,
  githubConsentMode,
  githubConsentPaused,
  isGithubCredentialUseBody,
  parseGithubConsentContainment,
} from "../src/github-consent-mode"

test("the pilot mode is explicit and every unknown or absent value stays default off", () => {
  expect(githubConsentMode({ VAULT_GITHUB_CONSENT: "1" })).toBe("active")
  expect(githubConsentMode({ VAULT_GITHUB_CONSENT: "paused" })).toBe("paused")
  for (const value of [undefined, "", "0", "off", "true", "Paused", "paused ", " 1"]) {
    expect(githubConsentMode({ VAULT_GITHUB_CONSENT: value })).toBe("off")
  }
  expect(githubConsentConfigured({})).toBe(false)
  expect(githubConsentActive({ VAULT_GITHUB_CONSENT: "paused" })).toBe(false)
  expect(githubConsentPaused({ VAULT_GITHUB_CONSENT: "1" })).toBe(false)
})

test("containment records are strict and an epoch changes the effective policy revision", () => {
  expect(parseGithubConsentContainment({ epoch: 0, paused: false })).toEqual({ epoch: 0, paused: false })
  expect(parseGithubConsentContainment({ epoch: -1, paused: true })).toBeUndefined()
  expect(parseGithubConsentContainment({ epoch: 1.5, paused: true })).toBeUndefined()
  expect(parseGithubConsentContainment({ epoch: 1, paused: "yes" })).toBeUndefined()
  expect(parseGithubConsentContainment({ epoch: 1, paused: true, extra: true })).toBeUndefined()
  expect(parseGithubConsentContainment(null)).toBeUndefined()
  const base = "aboiteau/github-inspect/v1"
  expect(effectiveGithubConsentPolicyRevision(base, undefined)).toBe(base)
  expect(effectiveGithubConsentPolicyRevision(base, { epoch: 0, paused: false })).toBe(base)
  expect(effectiveGithubConsentPolicyRevision(base, { epoch: 2, paused: false })).toBe(base + ":containment:2")
})

test("only an object naming the github provider matches the competing credential-use path", () => {
  expect(isGithubCredentialUseBody({ provider: "github", method: "GET", path: "/repos/a/b" })).toBe(true)
  for (const value of [null, [], { provider: "resend" }, { provider: "GitHub" }, { provider: "github " }, { method: "GET" }, "github"]) {
    expect(isGithubCredentialUseBody(value)).toBe(false)
  }
})
