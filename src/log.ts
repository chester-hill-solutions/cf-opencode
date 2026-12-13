/** Optional diagnostics accept only known operational fields. Never spread a
 * connector response, exception, arbitrary timing map or nested payload into logs. */
const counts = new Set([
  "ageMs", "attempt", "attempts", "bytes", "count", "dropped", "dueAt", "durationMs",
  "failed", "migrated", "nextAttemptAt", "readable", "rejected", "residual", "restoreStateMs",
  "restoreWorkspaceMs", "schemaVersion", "skipped", "status", "code", "runtimeGeneration",
])
const flags = new Set(["released", "reservationRetained", "stopped", "connected"])
const labels = new Set(["component", "reasonCode", "result", "stage", "transport", "part", "state"])
const securityFields = new Set([
  "action", "actorID", "actorId", "agentID", "dailyBudgetUSD", "operation", "outcome",
  "previousRevision", "revision", "role", "targetID", "teamID", "tenantID", "workspaceId", "workspaceID",
])
const auditEvent = /^(?:auth\.slack\.|github\.connection\.|tenancy\.admin\.|workspace\.membership\.)/

function operational(event: string, field: string, value: unknown) {
  if (counts.has(field)) return Number.isFinite(value)
  if (flags.has(field)) return typeof value === "boolean"
  if (typeof value !== "string") return approvedAudit(event, field, value)
  if (field === "traceId") return /^[0-9a-f]{16,64}$/i.test(value)
  if (field === "conversationID") return /^[0-9a-f]{64}$/i.test(value)
  if (labels.has(field)) return /^[a-z][a-z0-9_.-]{0,63}$/.test(value)
  return approvedAudit(event, field, value)
}

function approvedAudit(event: string, field: string, value: unknown) {
  return auditEvent.test(event) && securityFields.has(field) && auditValue(value)
}

function auditValue(value: unknown) {
  return Number.isFinite(value) || (typeof value === "string" && /^[a-zA-Z0-9:_./-]{1,128}$/.test(value))
}

export function logEvent(event: string, fields: Record<string, unknown> = {}): void {
  const retained = Object.entries(fields).filter(([field, value]) => operational(event, field, value))
  console.log(JSON.stringify({ at: new Date().toISOString(), event, ...Object.fromEntries(retained) }))
}
