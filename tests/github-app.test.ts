import { afterEach, expect, test } from "bun:test"
import { githubApp, githubAppAuthorize, githubAppExchange, githubAppSelected } from "../src/github-app"

const config = {
  APP_ORIGIN: "https://app.example.test", GITHUB_APP_ID: "1234", GITHUB_APP_SLUG: "test-agent",
  GITHUB_APP_CLIENT_ID: "Iv1.client", GITHUB_APP_CLIENT_SECRET: "fixture-secret",
}
const callback = config.APP_ORIGIN + "/api/agent/connections/github/callback"
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
const state = "e".repeat(64)
const credential = "ghu_" + "a".repeat(36)
const issued = { token_type: "bearer", scope: "", access_token: credential, expires_in: 28800, refresh_token: "discard" }
const app = { id: 3, app_id: 1234, app_slug: "test-agent", account: { login: "Team" },
  repository_selection: "selected", permissions: { metadata: "read" }, suspended_at: null }
const repo = { id: 5, full_name: "Team/Demo" }
const installed = (value: object) => ({ total_count: 1, installations: [value] })
const visible = (value: object) => ({ total_count: 1, repositories: [value] })

const original = globalThis.fetch
afterEach(() => { globalThis.fetch = original })

function fixture(...responses: (object | Response)[]) {
  const requests: Request[] = []
  const fake = Object.assign(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requests.push(new Request(String(input), init))
    const value = responses.shift()
    if (!value) throw new Error("unexpected request")
    return value instanceof Response ? value : Response.json(value)
  }, { preconnect() {} }) as typeof fetch
  globalThis.fetch = fake
  return requests
}

test("GitHub App discovery exposes only the installation path and ignores legacy OAuth settings", () => {
  expect(githubApp(config)).toEqual({ installURL: "https://github.com/apps/test-agent/installations/new" })
  for (const patch of [
    { GITHUB_APP_ID: "0" }, { GITHUB_APP_ID: "9007199254740992" }, { GITHUB_APP_SLUG: "../login" },
    { GITHUB_APP_CLIENT_ID: "a#b" }, { GITHUB_APP_CLIENT_SECRET: "" }, { APP_ORIGIN: "http://insecure.invalid" },
    { APP_ORIGIN: "https://user@app.example.test" }, { APP_ORIGIN: config.APP_ORIGIN + "/wrong" },
  ]) expect(githubApp({ ...config, ...patch })).toBeUndefined()
  expect(githubApp({ APP_ORIGIN: config.APP_ORIGIN })).toBeUndefined()
})

test("authorization uses the RFC 7636 S256 vector and a fixed callback without repository scopes", async () => {
  const url = new URL(await githubAppAuthorize(config, state, verifier))
  expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize")
  expect(Object.fromEntries(url.searchParams)).toEqual({
    state, client_id: config.GITHUB_APP_CLIENT_ID, redirect_uri: callback, code_challenge_method: "S256",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", scope: "offline_access", allow_signup: "false",
  })
  await expect(githubAppAuthorize(config, "x", verifier)).rejects.toThrow()
  await expect(githubAppAuthorize(config, state, "short")).rejects.toThrow()
})

test("exchange sends code, verifier and secret in one fixed HTTPS POST and drops refresh credentials", async () => {
  const requests = fixture(issued)
  const before = Date.now()
  const result = await githubAppExchange(config, "synthetic-code", verifier)
  expect(result).toEqual({ token: credential, expiresAt: expect.any(Number) })
  expect(result?.expiresAt).toBeGreaterThanOrEqual(before + 28_800_000)
  expect(result?.expiresAt).toBeLessThanOrEqual(Date.now() + 28_800_000)
  expect(requests).toHaveLength(1)
  const request = requests[0]
  if (!request) throw new Error("exchange missing")
  expect(request.url).toBe("https://github.com/login/oauth/access_token")
  expect(request.method).toBe("POST")
  expect(request.redirect).toBe("manual")
  expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
    client_id: config.GITHUB_APP_CLIENT_ID, client_secret: config.GITHUB_APP_CLIENT_SECRET,
    redirect_uri: callback, code: "synthetic-code", code_verifier: verifier,
  })
})

test("reject persistent, malformed, scoped, oversized and wrong-kind grants without a credential fallback", async () => {
  const requests = fixture()
  expect(await githubAppExchange(config, "valid", "")).toBeNull()
  expect(await githubAppExchange({}, "valid", verifier)).toBeNull()
  expect(requests).toHaveLength(0)
  for (const patch of [{ expires_in: undefined }, { expires_in: 28801 }, { expires_in: 0 }, { token_type: "basic" },
    { access_token: "ghs_" + "a".repeat(40) }, { scope: "repo" }, { error: "forbidden" }, { extra: "x".repeat(16384) }]) {
    fixture({ ...issued, ...patch })
    expect(await githubAppExchange(config, "valid", verifier)).toBeNull()
  }
  fixture(Response.redirect("https://wrong.invalid"))
  expect(await githubAppExchange(config, "valid", verifier)).toBeNull()
})

test("verify the owner and exact selected repository by name and durable IDs for each use", async () => {
  const requests = fixture(installed(app), visible(repo))
  const ids = { installationID: app.id, repositoryID: repo.id }
  expect(await githubAppSelected(config, credential, "team/demo", ids)).toEqual(ids)
  expect(requests.map(item => item.url)).toEqual([
    "https://api.github.com/user/installations?per_page=100&page=1",
    "https://api.github.com/user/installations/3/repositories?per_page=100&page=1",
  ])
  expect(requests.every(item => item.redirect === "manual" && item.headers.get("authorization") === "Bearer " + credential)).toBe(true)
  for (const patch of [{ id: 14 }, { app_id: 5 }, { app_slug: "wrong" }, { account: { login: "other" } },
    { suspended_at: "today" }, { suspended_at: undefined }, { repository_selection: "all" },
    { permissions: { metadata: "read", contents: "read" } }, { permissions: { metadata: "write" } }]) {
    const denied = fixture(installed({ ...app, ...patch }), visible(repo))
    expect(await githubAppSelected(config, credential, "team/demo", ids)).toBeNull()
    expect(denied).toHaveLength(1)
  }
  for (const value of [{ ...repo, id: 6 }, { ...repo, full_name: "team/new" }]) {
    fixture(installed(app), visible(value))
    expect(await githubAppSelected(config, credential, "team/demo", ids)).toBeNull()
  }
})

test("follow only bounded local page counters, never continuation hosts, stale public paths or setup hints", async () => {
  const empty = fixture()
  expect(await githubAppSelected(config, credential, "team/demo.git")).toBeNull()
  expect(await githubAppSelected(config, "github_pat_" + "a".repeat(40), "team/demo")).toBeNull()
  expect(empty).toHaveLength(0)
  const others = Array.from({ length: 100 }, (_, id) => ({ id: 100 + id, full_name: "team/demo-" + id }))
  const page = { total_count: 101, repositories: others }
  const requests = fixture(installed(app), Response.json(page, { headers: { link: '<https://wrong.invalid>; rel="next"' } }),
    { total_count: 101, repositories: [repo] })
  expect(await githubAppSelected(config, credential, "team/demo")).toEqual({ installationID: 3, repositoryID: 5 })
  expect(requests.at(-1)?.url).toBe("https://api.github.com/user/installations/3/repositories?per_page=100&page=2")
  fixture(installed(app), { total_count: 0, repositories: [] })
  expect(await githubAppSelected(config, credential, "team/demo")).toBeNull()
})

test("a redirect or a paginated list beyond the bound cannot widen GitHub selection", async () => {
  const redirect = fixture(installed(app), Response.redirect("https://wrong.invalid/repos"))
  expect(await githubAppSelected(config, credential, "team/demo")).toBeNull()
  expect(redirect).toHaveLength(2)
  expect(redirect.every(request => request.redirect === "manual" && new URL(request.url).hostname === "api.github.com")).toBe(true)
  const oversized = fixture(installed(app), ...Array.from({ length: 5 }, () => ({
    total_count: 501, repositories: Array.from({ length: 100 }, () => ({ id: 33, full_name: "team/other" })),
  })), visible(repo))
  expect(await githubAppSelected(config, credential, "team/demo")).toBeNull()
  expect(oversized).toHaveLength(6)
})
