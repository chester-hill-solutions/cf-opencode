import { runtimeQuiescenceBackend as backend } from "./blood/api-runtime-quiescence"
import type { makeClient } from "./opencode"
import { hashOperatorQuiescence, type OperatorQuiescenceProof } from "./operator-reconciliation"

export type RuntimeQuiescenceClient = Pick<ReturnType<typeof makeClient>, "experimental" | "session" | "permission">

export interface RuntimeQuiescenceInput {
  client: RuntimeQuiescenceClient
  sessionID: string
  /** Must read the authenticated control server's current generation. */
  getRuntimeGeneration: (signal: AbortSignal) => Promise<string>
  signal?: AbortSignal
  /** Test seam for the fixed 10-second upper bound; callers may only lower it. */
  timeoutMs?: number
}

export interface RuntimeQuiescenceResult {
  proof: OperatorQuiescenceProof
  digest: string
  /** Internal evidence for the caller; never log this object or its reasoning content. */
  session: Awaited<ReturnType<RuntimeQuiescenceClient["session"]["get"]>>
  context: Awaited<ReturnType<RuntimeQuiescenceClient["session"]["context"]>>
}

export class RuntimeQuiescenceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "RuntimeQuiescenceError"
  }
}

/**
 * Prove native runtime quiescence. The caller must hold its DO admission,
 * recovery, and usage fences for the entire call; this helper never mutates
 * sessions, permissions, inbox items, forms, providers, or budget state.
 */
export async function proveRuntimeQuiescence(input: RuntimeQuiescenceInput): Promise<RuntimeQuiescenceResult> {
  verify({ stage: "start", valid: Boolean(input.sessionID.trim()) })
  const timeoutMs = backend.runtimeQuiescenceTimeout(input.timeoutMs)
  verify({ stage: "timeout", valid: Boolean(timeoutMs) })

  const controller = new AbortController()
  const abortFromCaller = () => controller.abort()
  if (input.signal?.aborted) controller.abort()
  else input.signal?.addEventListener("abort", abortFromCaller, { once: true })
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const signal = controller.signal
  const call = <T>(promise: Promise<T>, operation: string) => waitWithinDeadline(promise, signal, operation)

  try {
    const firstGeneration = await call(input.getRuntimeGeneration(signal), "read runtime generation")
    requireGeneration(firstGeneration)
    await call(input.client.experimental.session.wait({ sessionID: input.sessionID }, { signal }), "wait for session idle")

    const session = await call(input.client.session.get({ sessionID: input.sessionID }, { signal }), "read session")
    verify({ stage: "session", valid: Boolean(session && session.id === input.sessionID) })

    const context = await call(input.client.session.context({ sessionID: input.sessionID }, { signal }), "read session context")
    verify({ stage: "context", valid: Array.isArray(context) })

    const inbox = await call(input.client.session.inbox.list({ sessionID: input.sessionID }, { signal }), "read session inbox")
    verifyInbox(inbox)

    const permissionResponse = await call(
      input.client.permission.request.list({ location: { directory: session.location.directory } }, { signal }),
      "read pending permissions",
    )
    verifyPermissions(permissionResponse, input)

    const forms = await call(input.client.session.form.list({ sessionID: input.sessionID }, { signal }), "read session forms")
    verify({ stage: "forms", valid: Array.isArray(forms) })
    for (const form of forms) {
      verifyFormRecord(form, input)
      const detail = await call(input.client.session.form.get({ sessionID: input.sessionID, formID: form.id }, { signal }), "read form status")
      verifyForm(detail, form, input)
    }

    const lastGeneration = await call(input.getRuntimeGeneration(signal), "recheck runtime generation")
    requireGeneration(lastGeneration)
    verify({ stage: "stable", valid: firstGeneration === lastGeneration })

    const contextDigest = await digestRuntimeContext(context)
    const proof = backend.runtimeQuiescenceProof()
    proof.sessionID = input.sessionID
    proof.runtimeGeneration = firstGeneration
    proof.contextDigest = contextDigest
    return { proof, digest: await hashOperatorQuiescence(proof), session, context }
  } catch (error) {
    const aborted = signal.aborted
    verify({ stage: "failure", aborted, known: !aborted && error instanceof RuntimeQuiescenceError })
    throw error
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener("abort", abortFromCaller)
  }
}

function verify(evidence: Parameters<typeof backend.runtimeQuiescenceError>[0]): void {
  const message = backend.runtimeQuiescenceError(evidence)
  if (message) throw new RuntimeQuiescenceError(message)
}

function requireGeneration(value: unknown): asserts value is string {
  verify({ stage: "generation", valid: typeof value === "string" && Boolean(value.trim()) })
}

function verifyInbox(inbox: unknown) {
  const valid = Array.isArray(inbox)
  verify({ stage: "inbox", valid, occupied: valid && inbox.length > 0 })
}

function verifyFormRecord(form: { sessionID: string; id: string }, input: RuntimeQuiescenceInput) {
  const valid = Boolean(form && form.sessionID === input.sessionID)
  verify({ stage: "form", valid, stringID: valid && typeof form.id === "string" })
}

function verifyPermissions(response: Awaited<ReturnType<RuntimeQuiescenceClient["permission"]["request"]["list"]>>, input: RuntimeQuiescenceInput) {
  verify({ stage: "permissions", valid: Boolean(response && Array.isArray(response.data)) })
  for (const permission of response.data) {
    const valid = Boolean(permission && typeof permission.sessionID === "string")
    verify({ stage: "permission", valid, matches: valid && permission.sessionID === input.sessionID })
  }
}

function verifyForm(detail: Awaited<ReturnType<RuntimeQuiescenceClient["session"]["form"]["get"]>>, form: { id: string }, input: RuntimeQuiescenceInput) {
  const valid = Boolean(detail && detail.id === form.id)
  const sameSession = valid && detail.sessionID === input.sessionID
  const hasState = sameSession && Boolean(detail.state)
  const status = hasState ? detail.state.status : undefined
  verify({
    stage: "detail", valid, sameSession, hasState,
    pending: status === "pending", answered: status === "answered", cancelled: status === "cancelled",
  })
}

function waitWithinDeadline<T>(promise: Promise<T>, signal: AbortSignal, operation: string): Promise<T> {
  if (signal.aborted) return Promise.reject(new RuntimeQuiescenceError(`${operation} was cancelled`))
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new RuntimeQuiescenceError(`${operation} was cancelled`))
    signal.addEventListener("abort", onAbort, { once: true })
  })
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener("abort", onAbort)
  })
}

export async function digestRuntimeContext(value: unknown): Promise<string> {
  const canonical = canonicalJson(value)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)))
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

function canonicalJson(value: unknown, seen = new Set<object>()): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value)
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : "null"
  if (typeof value === "undefined") return "null"
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, seen)).join(",")}]`
  if (typeof value !== "object" || seen.has(value)) {
    throw new RuntimeQuiescenceError(backend.runtimeQuiescenceError({ stage: "json", valid: false }))
  }
  seen.add(value)
  const record = value as Record<string, unknown>
  const fields = Object.keys(record).filter((key) => record[key] !== undefined).sort()
  const result = `{${fields.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], seen)}`).join(",")}}`
  seen.delete(value)
  return result
}
