import { z } from "zod"
import { backend } from "./blood/backend"
import { liveModelHeader, providerRevisionHeader } from "./agent-provider-route"
import type { HarnessSettings } from "./settings"
import { settingsAgent } from "./vault"

export const namingModels = [
  { id: "gpt-4o-mini", name: "GPT-4o mini" },
  { id: "gpt-6-luna", name: "GPT-6 Luna" },
] as const
const defaultModel = namingModels[0].id
const model = z.enum([defaultModel, namingModels[1].id])
const counter = z.number().int().nonnegative()
const limit = counter.max(10)
export const requestSchema = z.strictObject({ model, expectedVersion: counter })
export const policySchema = requestSchema.extend({ limit })
export const original = { model: defaultModel, expectedVersion: 0 }
const state = z.strictObject({
  day: counter, count: limit,
  version: counter.default(0), model: model.default(defaultModel), limit: limit.default(10),
})
type State = z.infer<typeof state>
type Edit = z.infer<typeof policySchema> | z.infer<typeof requestSchema>
export type Policy = Pick<State, "version" | "model" | "limit"> & { used: number; resetAt: number }
const quotaKey = "agent-name-suggestions"
const dayMs = 86_400_000
const fail = (status: number) => new Response(null, { status })

function view(stored: State): Policy {
  return backend.agentNameQuotaView<Policy>(stored)
}

type QuotaMutation = { status: number; body: Policy | null; next_state: State | null }

async function mutate(txn: DurableObjectTransaction, stored: State, input: Edit, approved: boolean) {
  const result = backend.agentNameQuotaMutate<QuotaMutation>({ stored, input, approved })
  if (result.next_state !== null) await txn.put(quotaKey, result.next_state)
  if (result.status === 204) return new Response(null, { status: 204 })
  if (result.body !== null) return Response.json(result.body)
  return fail(result.status)
}

async function parseAction(request: Request) {
  if (request.method === "GET") return null
  if (request.method !== "POST" && request.method !== "PUT") return fail(405)
  const body = await request.json().catch(() => null)
  const parsed = (request.method === "PUT" ? policySchema : requestSchema).safeParse(body)
  return parsed.success ? parsed.data : fail(400)
}

/** The private Settings route checks the current provider and policy atomically before each reservation. */
export async function agentNameQuota(request: Request, ctx: DurableObjectState, current: HarnessSettings): Promise<Response> {
  if (!settingsAgent(ctx.id.name)) return fail(403)
  const day = Math.floor(Date.now() / dayMs)
  const parsed = await parseAction(request)
  if (parsed instanceof Response) return parsed
  return ctx.storage.transaction(async txn => {
    const saved = state.safeParse(await txn.get(quotaKey) ?? { day, count: 0 })
    if (!saved.success || saved.data.day > day) return fail(503)
    const stored = saved.data.day === day ? saved.data : { ...saved.data, day, count: 0 }
    if (!parsed) return Response.json(view(stored))
    const revision = String(current.onboarding.providerRevision ?? 0)
    const approved = request.headers.get(providerRevisionHeader) === revision && request.headers.get(liveModelHeader) === parsed.model
    return mutate(txn, stored, parsed, approved)
  })
}
