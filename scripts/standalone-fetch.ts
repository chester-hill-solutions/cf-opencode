import { bearerAuthorized } from "../src/control-auth"
import { isBranchConversation, KEY_PATTERN, safeDecode } from "../src/conversation-key"
import { messageTextError, routeConversation, routeFetch, type RequestTrace } from "../src/fetch-router"
import { parseObjectJson } from "../src/http-json"
import { RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_SECONDS, rateLimitExceeded } from "../src/rate-limit"
import { boundApiRequest } from "../src/request-body"
import { conversationKey, type AgentRef } from "../src/tenancy"
import { agentSettingsName, type SettingsHandle } from "../src/vault"
import { openFetchHost, type SessionBinding } from "./standalone-fetch-host"
import { discoverDueStandaloneConversationKeys } from "./standalone-session-wake-index"

interface Binding {
  agent: AgentRef
  localName: string
  developerToken: string
  readerToken?: string
  /** Optional queue-only credential. Submission and read tokens never imply control. */
  controlToken?: string
  /** Separate opt-in credential for a single live permission decision. */
  permissionToken?: string
  session: SessionBinding
}

interface Host {
  origin: string
  bindings: Binding[]
  settings: ReadonlyMap<string, SettingsHandle>
  trace?(entry: RequestTrace): void
}

function denied(status: number) {
  return Response.json({ error: status === 404 ? "not found" : "access denied" }, { status })
}

export function principalLimit() {
  let start = 0
  let count = 0
  return () => {
    const now = Date.now()
    if (now - start >= RATE_LIMIT_WINDOW_SECONDS * 1000) {
      start = now
      count = 0
    }
    return ++count <= RATE_LIMIT_MAX
  }
}

async function message(request: Request, send: (input: unknown) => Promise<Response>) {
  const bounded = await boundApiRequest(request)
  if (bounded instanceof Response) return bounded
  const body = await parseObjectJson(bounded)
  if (!body.ok) return Response.json({ error: body.error }, { status: 400 })
  const error = messageTextError(body.value)
  return error ? Response.json({ error }, { status: 400 }) : send(body.value)
}

function bind(binding: Binding, settings: Host["settings"]) {
  const { agent, localName, developerToken, readerToken, controlToken, permissionToken } = binding
  const key = conversationKey(agent, localName)
  const authority = settings.get(agentSettingsName(agent))
  if (!authority || !localName || !KEY_PATTERN.test(key) || isBranchConversation(key)) throw new Error("Invalid conversation binding")
  const observation = binding.session.observation
  if (typeof observation?.client !== "function" || typeof observation.verifyWorkspace !== "function") {
    throw new Error("Session observation required")
  }
  const developerLimit = principalLimit()
  const readerLimit = principalLimit()
  const controlLimit = principalLimit()
  const permissionLimit = principalLimit()
  return {
    key, developerToken, readerToken, controlToken, permissionToken,
    async open() {
      const actor = await openFetchHost(binding.session, key, authority)
      function control(request: Request, suffix: string[], bearer: string | null) {
        if (permissionToken && bearerAuthorized(bearer, permissionToken)) {
          return permissionRequest(request, suffix, actor.approveOnce, permissionLimit)
        }
        if (controlToken && bearerAuthorized(bearer, controlToken)) {
          return controlLimit() ? cancelRequest(request, suffix, actor.cancel) : rateLimitExceeded()
        }
        return undefined
      }
      return {
        startup: actor.startup,
        close: actor.close,
        event: actor.event,
        async dispatch(request: Request, suffix: string[]) {
          const bearer = request.headers.get("authorization")
          const result = control(request, suffix, bearer)
          if (result) return result
          const developer = bearerAuthorized(bearer, developerToken)
          if (!developer && !(readerToken && bearerAuthorized(bearer, readerToken))) return denied(401)
          if (!(developer ? developerLimit : readerLimit)()) return rateLimitExceeded()
          return routeConversation(request, suffix, {
            submit: async () => developer ? message(request, actor.message) : denied(403),
            replay: () => message(request, actor.replay),
            events: actor.events,
            turns(path) {
              if (path[0] !== "turns") return
              if (path.length === 1) return actor.turns()
              if (!path[1]) return
              if (path.length === 2) return actor.status(path[1])
              if (path.length !== 3 || path[2] !== "reply") return
              const id = safeDecode(path[1])
              return id && !id.includes("/") ? actor.reply(id) : undefined
            },
          }) ?? denied(404)
        },
      }
    },
  }
}

async function permissionRequest(request: Request, suffix: string[], approve: (id: string) => Promise<Response>, limit: () => boolean) {
  if (!limit()) return rateLimitExceeded()
  if (request.method !== "POST" || suffix.length !== 2 || suffix[0] !== "permissions") return denied(403)
  const id = safeDecode(suffix[1] ?? "")
  if (!id) return denied(404)
  const bounded = await boundApiRequest(request)
  if (bounded instanceof Response) return bounded
  const body = await parseObjectJson(bounded)
  if (!body.ok || !onceOnly(body.value)) return denied(400)
  return approve(id)
}

function onceOnly(input: Record<string, unknown>) {
  return input.decision === "once" && Object.keys(input).length === 1
}

function cancelRequest(request: Request, suffix: string[], cancel: (id: string) => Promise<Response>) {
  if (request.method !== "POST" || suffix.length !== 3 || suffix[0] !== "turns" || suffix[2] !== "cancel") return denied(403)
  const id = safeDecode(suffix[1] ?? "")
  return id ? cancel(id) : denied(404)
}

function validate(bindings: ReturnType<typeof bind>[]) {
  const tokens = new Set<string>()
  const keys = new Set<string>()
  for (const { key, developerToken, readerToken, controlToken, permissionToken } of bindings) {
    if (keys.has(key)) throw new Error("Duplicate conversation")
    keys.add(key)
    const credentials = [developerToken]
    if (readerToken !== undefined) credentials.push(readerToken)
    if (controlToken !== undefined) credentials.push(controlToken)
    if (permissionToken !== undefined) credentials.push(permissionToken)
    for (const token of credentials) {
      if (!token || tokens.has(token)) throw new Error("Missing or duplicate credential")
      tokens.add(token)
    }
  }
}

function trustedRequest(request: Request, origin: string, url: URL) {
  const supplied = request.headers.get("origin")
  return url.origin === origin && (supplied === null || supplied === origin) &&
    !["forwarded", "x-forwarded-for", "x-real-ip", "cf-connecting-ip"].some(name => request.headers.has(name))
}

async function prioritizeDue<T extends { key: string; stateDirectory: string }>(entries: T[]): Promise<T[]> {
  const groups = new Map<string, T[]>()
  for (const entry of entries) {
    const group = groups.get(entry.stateDirectory)
    if (group) group.push(entry)
    else groups.set(entry.stateDirectory, [entry])
  }
  const dueAt = new Map<string, number>()
  for (const [stateDirectory, group] of groups) {
    const discovered = await discoverDueStandaloneConversationKeys({
      stateDirectory, authorizedConversationKeys: group.map(entry => entry.key),
    })
    for (const item of discovered) {
      const prior = dueAt.get(item.conversationKey)
      if (prior === undefined || item.dueAt < prior) dueAt.set(item.conversationKey, item.dueAt)
    }
  }
  return [...entries].sort((left, right) => {
    const leftAt = dueAt.get(left.key)
    const rightAt = dueAt.get(right.key)
    if (leftAt === undefined && rightAt === undefined) return 0
    if (leftAt === undefined) return 1
    if (rightAt === undefined) return -1
    return leftAt - rightAt
  })
}

/** Private, explicitly provisioned Fetch adapter. No listener, implicit tenant, MCP or tool routes. */
export async function openStandaloneFetch(host: Host) {
  const { origin, trace } = host
  if (!/^https?:$/.test(new URL(origin).protocol) || origin !== new URL(origin).origin) throw new Error("Invalid origin")
  const bound = host.bindings.map(binding => ({
    ...bind(binding, host.settings), stateDirectory: binding.session.stateDirectory,
  }))
  validate(bound)
  const bindings = await prioritizeDue(bound)
  const actors = new Map<string, Awaited<ReturnType<typeof bindings[number]["open"]>>>()
  async function close() {
    const opened = [...actors.values()]
    actors.clear()
    const results = await Promise.allSettled(opened.map(actor => actor.close(!!failure)))
    const rejected = results.find(result => result.status === "rejected")
    if (rejected) throw rejected.reason
  }
  // Join local acquisition, never a sibling's external recovery on failure.
  // Register each close handle before waiting for startup in either slot.
  const remaining = bindings.values()
  const cancelled = Promise.withResolvers<void>()
  let failure: { error: unknown } | undefined
  async function start() {
    while (!failure) {
      const next = remaining.next()
      if (next.done) return
      try {
        const actor = await next.value.open()
        actors.set(next.value.key, actor)
        await Promise.race([actor.startup, cancelled.promise])
      } catch (error) {
        failure ??= { error }
        cancelled.resolve()
      }
    }
  }
  await Promise.all([start(), start()])
  if (failure) {
    await close()
    throw failure.error
  }
  async function dispatch(request: Request, url: URL) {
    const [, api, resource, raw, ...suffix] = url.pathname.split("/")
    if (api !== "api" || resource !== "conversations" || !raw || url.search) return denied(404)
    const key = safeDecode(raw)
    const actor = key && actors.get(key)
    return actor ? actor.dispatch(request, suffix) : denied(404)
  }
  return {
    fetch: (request: Request) => routeFetch(request, url => dispatch(request, url), {
      trace,
      preflight: url => trustedRequest(request, origin, url) ? undefined : denied(403),
    }),
    close,
    // Trusted delivery only, never exposed as an HTTP operation.
    delivery: (key: string) => actors.get(key)?.event,
  }
}

if (import.meta.main) {
  const origin = "http://localhost"
  const host = await openStandaloneFetch({ origin, bindings: [], settings: new Map() })
  const response = await host.fetch(new Request(origin + "/health"))
  if (response.status !== 200 || await response.text() !== "ok") throw new Error("Health probe failed")
  console.log("standalone health: ok")
}
