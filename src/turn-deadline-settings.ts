import {
  parseTurnDeadlineAdmin, parseTurnDeadlineOverrides,
  type TurnDeadlineAdminConfig, type TurnDeadlineOverride,
} from "./turn-deadline"

interface DeadlineBase {
  turnDeadline?: TurnDeadlineAdminConfig
  turnDeadlineAgent?: TurnDeadlineOverride
}

type Result<T> = { ok: true; value: T | undefined } | { ok: false; error: string }

function adminPatch(body: Record<string, unknown>, base: DeadlineBase): Result<TurnDeadlineAdminConfig> {
  if (!Object.hasOwn(body, "turnDeadline")) return { ok: true, value: base.turnDeadline }
  try {
    return { ok: true, value: parseTurnDeadlineAdmin(body.turnDeadline) }
  } catch (error) {
    if (error instanceof RangeError) return { ok: false, error: `turnDeadline: ${error.message}` }
    throw error
  }
}

function agentValue(input: unknown, admin: TurnDeadlineAdminConfig): Result<TurnDeadlineOverride> {
  if (!admin.enabled) return { ok: false, error: "turnDeadlineAgent: deadline policy must be enabled" }
  try {
    return { ok: true, value: parseTurnDeadlineOverrides(input, admin) }
  } catch (error) {
    if (error instanceof RangeError) return { ok: false, error: `turnDeadlineAgent: ${error.message}` }
    throw error
  }
}

function agentPatch(body: Record<string, unknown>, base: DeadlineBase, admin: TurnDeadlineAdminConfig | undefined): Result<TurnDeadlineOverride> {
  if (Object.hasOwn(body, "turnDeadlineAgent")) {
    if (body.turnDeadlineAgent === null) return { ok: true, value: undefined }
    return admin ? agentValue(body.turnDeadlineAgent, admin) : { ok: false, error: "turnDeadlineAgent: deadline policy must be enabled" }
  }
  if (base.turnDeadlineAgent === undefined || !admin?.enabled) return { ok: true, value: base.turnDeadlineAgent }
  return agentValue(base.turnDeadlineAgent, admin)
}

function deadlineFields(turnDeadline: TurnDeadlineAdminConfig | undefined, turnDeadlineAgent: TurnDeadlineOverride | undefined): DeadlineBase {
  return {
    ...(turnDeadline !== undefined ? { turnDeadline } : {}),
    ...(turnDeadlineAgent !== undefined ? { turnDeadlineAgent } : {}),
  }
}

export function turnDeadlineSettingsPatch(body: Record<string, unknown>, base: DeadlineBase):
  { ok: true; fields: DeadlineBase } | { ok: false; error: string } {
  const admin = adminPatch(body, base)
  if (!admin.ok) return admin
  const agent = agentPatch(body, base, admin.value)
  if (!agent.ok) return agent
  return { ok: true, fields: deadlineFields(admin.value, agent.value) }
}
