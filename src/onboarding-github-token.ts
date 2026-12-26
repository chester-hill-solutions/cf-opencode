/**
 * Store a GitHub credential from an operator-supplied token.
 *
 * The OAuth app is the normal path, but a token minted by `gh auth token` is
 * already scoped to the operator's account and avoids a browser round trip on
 * a headless deployment. The token is verified against GitHub before it is
 * stored, written through the vault (so it replaces any pre-v2 record), and
 * never logged or returned.
 */
import { onboarding as policy, refusal, Step } from "./blood/api-onboarding"
import { GITHUB_LOGIN_KEY, GITHUB_TOKEN_KEY, legacySettings } from "./vault"

/** Only the Settings Durable Object is needed; no Worker-wide coupling. */
export interface CredentialSettings {
  SETTINGS: { getByName(name: string): { fetch(input: string, init?: RequestInit): Promise<Response> } }
}

/** The token from the request body, or the refusal that explains why not. */
async function requestToken(request: Request): Promise<string | Response> {
  const body = await request.json().catch(() => undefined) as { token?: unknown } | undefined
  const token = typeof body?.token === "string" ? body.token.trim() : ""
  return refusal(Step.token, /^\w*$/.test(token), token.length) ?? token
}

/** The token's account login, or undefined when GitHub refuses it. */
async function verifiedLogin(token: string, fetcher: typeof fetch): Promise<string | undefined> {
  const response = await fetcher(policy.url, {
    headers: { authorization: `Bearer ${token}`, accept: policy.accept, "user-agent": policy.agent },
    signal: AbortSignal.timeout(policy.timeout),
    redirect: policy.redirect,
  })
  const user = await response.json().catch(() => undefined) as { login?: unknown } | undefined
  await response.body?.cancel().catch(() => {})
  return response.ok && user && typeof user.login === "string" ? user.login : undefined
}

async function storeCredential(env: CredentialSettings, token: string, login: string): Promise<Response> {
  // Pre-tenant onboarding: there is no agent to scope the vault to yet.
  const settings = legacySettings(env)
  const put = (path: string, body: unknown) => settings.fetch(path, { method: policy.method, body: JSON.stringify(body) })
  const stored = await put(policy.vault, { key: GITHUB_TOKEN_KEY, value: token })
  const failure = refusal(Step.stored, stored.ok)
  if (failure) return failure
  const loginStored = await put(policy.vault, { key: GITHUB_LOGIN_KEY, value: login })
  await put(policy.onboarding, { githubConnectedAt: Date.now(), githubLogin: login })
  return Response.json({ ok: true, login, loginStored: loginStored.ok })
}

export async function githubTokenRoute(request: Request, env: CredentialSettings, fetcher: typeof fetch = fetch): Promise<Response> {
  const failure = refusal(Step.method, request.method === policy.method)
  if (failure) return failure
  const token = await requestToken(request)
  if (token instanceof Response) return token
  const login = await verifiedLogin(token, fetcher)
  return refusal(Step.verified, login !== undefined) ?? storeCredential(env, token, login ?? "")
}

export interface OnboardingRouteInput<E extends CredentialSettings> {
  request: Request
  env: E
  url: URL
  parts: string[]
  fallback: (request: Request, env: E, url: URL, parts: string[]) => Promise<Response>
}

/** The onboarding router: the token route, otherwise the existing handler. */
export function onboardingRoute<E extends CredentialSettings>(input: OnboardingRouteInput<E>): Promise<Response> {
  if (input.parts[2] === policy.provider && input.parts[3] === policy.operation) return githubTokenRoute(input.request, input.env)
  return input.fallback(input.request, input.env, input.url, input.parts)
}
