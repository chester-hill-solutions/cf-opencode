import { expect, test } from "bun:test"
import { githubAppAuthorize } from "../src/github-app"
import { authorizationURL, connectionFailure, returnMessage, validated, validatedCode } from "../web/settings/github-access"
import { ApiError } from "../web/shared/api"

const origin = "https://settings.invalid"
const saved = { revision: "initial", connection: null }
const app = { installURL: "https://github.com/apps/fixture/installations/new" }
const connection = { login: "owner", resource: "owner/repo" }

test("follow only the generated GitHub authorization target for the current deployment", async () => {
  const url = await githubAppAuthorize({
    APP_ORIGIN: origin, GITHUB_APP_ID: "12345", GITHUB_APP_SLUG: "fixture",
    GITHUB_APP_CLIENT_ID: "fixture", GITHUB_APP_CLIENT_SECRET: "synthetic-only",
  }, "f".repeat(64), "b".repeat(64))
  expect(authorizationURL(url, origin)).toBe(url)
  expect(() => authorizationURL(url, "https://other.invalid")).toThrow()
  for (const invalid of [
    url.replace("github.com", "github.com.invalid"), url.replace("github.com", "user@github.com"),
    url.replace("/authorize", "/unexpected"), url.replace("https:", "http:"), url + "#fragment",
    url + "&redirect_uri=https://other.invalid", url + "&scope=repo", url + "&state=extra",
    url.replace("offline_access", "repo"), url.replace("S256", "plain"),
  ]) expect(() => authorizationURL(invalid, origin)).toThrow()
})

test("GitHub metadata rejects unsafe install links and malformed expiration or repository data", () => {
  expect(validated({ ...saved, app })).toEqual({ ...saved, app })
  expect(validated({ ...saved, connection })).toEqual({ ...saved, connection })
  for (const invalid of [
    { app: { installURL: app.installURL + "?next=external" } },
    { app: { installURL: app.installURL.replace("github.com", "outside.invalid") } },
    { connection: { ...connection, expiresAt: NaN } }, { connection: { ...connection, expiresAt: 0 } },
    { connection: { ...connection, resource: "owner/repo?query" } }, { connection: { ...connection, login: "wrong/user" } },
  ]) expect(() => validated({ ...saved, ...invalid })).toThrow()
})

test("a callback hint cannot establish access or echo arbitrary query text", () => {
  for (const item of [saved, { ...saved, connection }, { ...saved, connection: { ...connection, expiresAt: 1 } }]) {
    expect(returnMessage("connected", item)).toContain("Couldn’t confirm")
  }
  expect(returnMessage("arbitrary", saved)).toBe("")
  for (const hint of ["cancelled", "failed", "stale", "unavailable"]) expect(returnMessage(hint, saved)).toBeTruthy()
})

test("code and publish access is validated separately and explains its consent refusal", () => {
  const codeSaved = { revision: "initial", connection: null, reviewEvidence: false }
  const codeConnection = { login: "owner", resource: "owner/repo", verifiedAt: 1_700_000_000_000 }
  expect(validatedCode(codeSaved)).toEqual(codeSaved)
  expect(validatedCode({ ...codeSaved, connection: codeConnection, reviewEvidence: true }))
    .toEqual({ ...codeSaved, connection: codeConnection, reviewEvidence: true })
  for (const invalid of [
    { revision: "" },
    { reviewEvidence: "yes" },
    { connection: { ...codeConnection, verifiedAt: 0 } },
    { connection: { ...codeConnection, verifiedAt: NaN } },
    { connection: { ...codeConnection, resource: "owner/repo?query" } },
    { connection: { ...codeConnection, login: "wrong/user" } },
  ]) expect(() => validatedCode({ ...codeSaved, ...invalid } as never)).toThrow()
  expect(connectionFailure(new ApiError(424, "no"), "code")).toContain("Contents")
  expect(connectionFailure(new ApiError(424, "no"))).not.toContain("Contents")
  expect(connectionFailure(new ApiError(404, "no"), "code")).toContain("saved connection")
})
