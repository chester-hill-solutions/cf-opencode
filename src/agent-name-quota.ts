import { z } from "zod"
import { nameQuota } from "./blood/api-agent-name-quota"
import { workBackend as backend } from "./blood/api-work"
import { liveModelHeader, providerRevisionHeader } from "./agent-provider-route"
import type { HarnessSettings } from "./settings"
import { settingsAgent } from "./vault"

export const namingModels = [
  { id: "gpt-4o-mini", name: "GPT-4o mini" },
  { id: "gpt-6-luna", name: "GPT-6 Luna" },
] as const
const defaultModel = namingModels[0].id
const alternateModel = namingModels[1].id
const model = z.enum([defaultModel, alternateModel])
const counter = z.number().int().nonnegative()
const limit = counter.max(10)
export const requestSchema = z.strictObject({ model, expectedVersion: counter })
export const policySchema = requestSchema.extend({ limit })
export const original = { model: defaultModel, expectedVersion: 0 }

// Keep Zod's strict projection (inherited enumerable keys, field order and
// undefined-only defaults). Blood validates the captured values.
const field = z.unknown()
const requestFields = z.strictObject({ model: field, expectedVersion: field })
const policyFields = requestFields.extend({ limit: field })
const stateFields = z.strictObject({
  day: field, count: field,
  version: field.default(0), model: field.default(defaultModel), limit: field.default(10),
})
type Edit = z.infer<typeof policySchema> | z.infer<typeof requestSchema>
type State = Omit<z.infer<typeof policySchema>, "expectedVersion"> & { day: number; count: number; version: number }

function modelIndex(value: unknown) {
  return value === defaultModel ? 0 : value === alternateModel ? 1 : -1
}

export function parseNameEdit(body: unknown, policy: boolean): Edit | undefined {
  const parsed = (policy ? policyFields : requestFields).safeParse(body)
  if (!parsed.success) return
  const edit = parsed.data
  const limit = policy && "limit" in edit ? edit.limit : undefined
  return nameQuota.edit(policy, modelIndex(edit.model), edit.expectedVersion, limit) ? edit as Edit : undefined
}

function storedQuota(value: unknown, day: number): State | undefined {
  const parsed = stateFields.safeParse(value ?? { day, count: 0 })
  if (!parsed.success) return
  const action = nameQuota.state(day, modelIndex(parsed.data.model), parsed.data)
  if (action === 503) return
  const row = parsed.data as State
  return action === 0 ? row : { ...row, day, count: 0 }
}

export type Policy = Pick<State, "version" | "model" | "limit"> & { used: number; resetAt: number }
const quotaKey = "agent-name-suggestions"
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
  const action = nameQuota.action(request)
  if (action === 0) return null
  if (action === 405) return fail(action)
  const body = await request.json().catch(() => null)
  return parseNameEdit(body, request.method === "PUT") ?? fail(400)
}

/** The private Settings route checks the current provider and policy atomically before each reservation. */
export async function agentNameQuota(request: Request, ctx: DurableObjectState, current: HarnessSettings): Promise<Response> {
  if (!settingsAgent(ctx.id.name)) return fail(403)
  const day = nameQuota.day(Date.now())
  const parsed = await parseAction(request)
  if (parsed instanceof Response) return parsed
  return ctx.storage.transaction(async txn => {
    const stored = storedQuota(await txn.get(quotaKey), day)
    if (!stored) return fail(503)
    if (!parsed) return Response.json(view(stored))
    const revision = String(current.onboarding.providerRevision ?? 0)
    const approved = request.headers.get(providerRevisionHeader) === revision && request.headers.get(liveModelHeader) === parsed.model
    return mutate(txn, stored, parsed, approved)
  })
}
