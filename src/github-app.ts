import { z } from "zod"
import { githubCallbackPath } from "./agent-github-contract"
import { localDevelopmentOrigin } from "./auth-origins"
import { readBoundedJsonResponse } from "./http-json"
import { parseWorkspaceRepositoryURL } from "./workspace-repository"

const registration = z.object({
  GITHUB_APP_ID: z.string().regex(/^[1-9][0-9]{0,15}$/).transform(Number).pipe(z.int().positive()),
  GITHUB_APP_SLUG: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(100),
  GITHUB_APP_CLIENT_ID: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
  GITHUB_APP_CLIENT_SECRET: z.string().regex(/^[!-~]{8,256}$/),
  APP_ORIGIN: z.string().url(),
})

/** Metadata-only GitHub App for agent connections. No sign-in or clone grant. */
export type GithubAppEnv = Partial<z.input<typeof registration>>

function configuration(env: GithubAppEnv) {
  const parsed = registration.safeParse(env)
  if (!parsed.success) return
  const { APP_ORIGIN: origin, GITHUB_APP_SLUG: slug, GITHUB_APP_ID: id,
    GITHUB_APP_CLIENT_ID: clientID, GITHUB_APP_CLIENT_SECRET: secret } = parsed.data
  const url = new URL(origin)
  if (url.origin !== origin || (url.protocol !== "https:" && !localDevelopmentOrigin(origin))) return
  return { slug, id, clientID, secret, callback: url.origin + githubCallbackPath }
}

/** The only configuration exposed before explicit owner consent. */
export function githubApp(env: GithubAppEnv) {
  const app = configuration(env)
  if (!app) return undefined
  return { installURL: "https://github.com/apps/" + app.slug + "/installations/new" }
}

const verifierFormat = /^[A-Za-z0-9._~-]{43,128}$/
const requestHeaders = { "user-agent": "Aboiteau", accept: "application/json" }
const userToken = /^ghu_[A-Za-z0-9_]{20,251}$/

export async function githubAppAuthorize(env: GithubAppEnv, state: string, verifier: string) {
  const app = configuration(env)
  if (!app || !verifierFormat.test(verifier) || !/^[A-Za-z0-9_.~-]{32,256}$/.test(state)) {
    throw new Error("GitHub authorization unavailable")
  }
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
  const challenge = btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
  const query = new URLSearchParams({
    client_id: app.clientID, redirect_uri: app.callback, state, code_challenge: challenge, code_challenge_method: "S256",
    // Request expiry even if disabled on the App. No repository scopes.
    scope: "offline_access", allow_signup: "false",
  })
  return "https://github.com/login/oauth/authorize?" + query
}

const exchange = z.object({
  access_token: z.string().regex(userToken),
  expires_in: z.int().positive().max(28_800),
  token_type: z.string().toLowerCase().pipe(z.literal("bearer")),
  scope: z.literal(""),
  error: z.never().optional(),
})

/** Do not persist or return refresh tokens. A new authorization requires the owner. */
export async function githubAppExchange(env: GithubAppEnv, code: string, verifier: string) {
  const app = configuration(env)
  if (!app || !verifierFormat.test(verifier) || !/^[a-zA-Z0-9_.-]{1,512}$/.test(code)) return null
  const started = Date.now()
  try {
    const response = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000), headers: requestHeaders,
      body: new URLSearchParams({ client_id: app.clientID, client_secret: app.secret, code,
        redirect_uri: app.callback, code_verifier: verifier }),
    })
    if (response.status !== 200) return null
    const issued = exchange.parse(await readBoundedJsonResponse(response, 16_384, 5000))
    const expiresAt = started + issued.expires_in * 1000
    if (expiresAt <= Date.now()) return null
    return { token: issued.access_token, expiresAt }
  } catch { return null }
}

const installation = z.object({
  id: z.int().positive(), app_id: z.int().positive(), app_slug: z.string(),
  account: z.object({ login: z.string() }), suspended_at: z.null(),
  permissions: z.strictObject({ metadata: z.literal("read") }),
  repository_selection: z.literal("selected"),
})
const repository = z.object({ id: z.int().positive(), full_name: z.string() })
type Binding = { installationID: number; repositoryID: number }

async function findEntry(token: string, path: string, field: "installations" | "repositories",
  match: (entry: unknown) => number | undefined) {
  // Follow only locally constructed page numbers on the fixed API host.
  // No continuation URL or repository-supplied target can receive this token.
  const signal = AbortSignal.timeout(6000)
  async function page(index: number): Promise<number | undefined> {
    const response = await fetch("https://api.github.com/user/installations" + path + "?per_page=100&page=" + index, {
      redirect: "manual", signal,
      headers: { ...requestHeaders, authorization: "Bearer " + token, "x-github-api-version": "2026-03-10" },
    })
    if (response.status !== 200) return
    const parsed = await readBoundedJsonResponse(response, 2 * 1024 * 1024, 5000)
    const total = z.object({ total_count: z.int().nonnegative() }).parse(parsed).total_count
    const entries = z.record(z.string(), z.unknown()).parse(parsed)[field]
    if (!Array.isArray(entries) || entries.length > 100 || entries.length > total) return
    for (const entry of entries) {
      const id = match(entry)
      if (id) return id
    }
    if (index < 5 && entries.length === 100 && total > 100 * index) return page(index + 1)
    return undefined
  }
  return page(1)
}

function canonical(resource: string, token: string) {
  const url = "https://github.com/" + resource
  return parseWorkspaceRepositoryURL(url) === url.toLowerCase() && !resource.toLowerCase().includes(token.toLowerCase())
}

function matches(actual: number | undefined, expected: Binding | undefined, field: keyof Binding): actual is number {
  return actual !== undefined && (expected === undefined || actual === expected[field])
}

/** Reverify both sides of the selection. Public repository visibility alone
 * is not proof that the owner selected it for this installation. */
export async function githubAppSelected(env: GithubAppEnv, token: string, resource: string, expected?: Binding): Promise<Binding | null> {
  const app = configuration(env)
  if (!app) return null
  if (!userToken.test(token)) return null
  try {
    if (!canonical(resource, token)) return null
    const target = resource.toLowerCase()
    const owner = target.split("/")[0]
    const installationID = await findEntry(token, "", "installations", row => {
      const parsed = installation.safeParse(row)
      if (!parsed.success) return
      const item = parsed.data
      if (item.app_id === app.id && item.app_slug === app.slug && item.account.login.toLowerCase() === owner) return item.id
      return undefined
    })
    if (!matches(installationID, expected, "installationID")) return null
    const repositoryID = await findEntry(token, "/" + installationID + "/repositories", "repositories", row => {
      const parsed = repository.safeParse(row)
      if (parsed.success && parsed.data.full_name.toLowerCase() === target) return parsed.data.id
      return undefined
    })
    if (!matches(repositoryID, expected, "repositoryID")) return null
    return { installationID, repositoryID }
  } catch { return null }
}
