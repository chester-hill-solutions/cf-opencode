import { parseConversationKey } from "./tenancy"

export interface WorkspaceFeatureEnv {
  /** Enable only after both deployed conversation images support exact starting commits. */
  WORKSPACE_PINNED_STARTS?: string
  /** Optional JSON allowlist keyed by verified tenant id, with pinnedStarts and nameSuggestions booleans. */
  WORKSPACE_FEATURE_FLAGS?: string
}

export type FeatureRollout = { env: WorkspaceFeatureEnv; key?: string }

/** Optional rollout narrowing. Once configured, missing tenants and missing or invalid flags opt out. */
function configuredFlags(raw: string, tenantID?: string): Record<string, unknown> | undefined {
  if (!tenantID) return
  try {
    const values = JSON.parse(raw)
    if (!values || typeof values !== "object" || Array.isArray(values) || !Object.hasOwn(values, tenantID)) return
    const flags = values[tenantID]
    if (flags && typeof flags === "object" && !Array.isArray(flags)) return flags
  } catch {
    // A broken rollout must not enable optional operations or disable access to recovery.
  }
  return undefined
}

export function workspaceFeatures(env: WorkspaceFeatureEnv, tenantID?: string) {
  const raw = env.WORKSPACE_FEATURE_FLAGS
  const flags = raw === undefined ? undefined : configuredFlags(raw, tenantID)
  return {
    pinnedStarts: env.WORKSPACE_PINNED_STARTS === "true" && (raw === undefined || flags?.pinnedStarts === true),
    nameSuggestions: raw === undefined || flags?.nameSuggestions === true,
  }
}

/** Final check at repository binding, including direct calls and clients with stale discovery responses. */
export function pinnedStartRefusal(input: object, rollout?: FeatureRollout) {
  if (!Object.hasOwn(input, "expectedBaseCommit")) return
  if (rollout && workspaceFeatures(rollout.env, parseConversationKey(rollout.key)?.tenantID).pinnedStarts) return
  return Response.json({ error: "Exact starting commits are unavailable on this runtime.", code: "PINNED_STARTS_UNAVAILABLE" },
    { status: 422, headers: { "cache-control": "no-store" } })
}
