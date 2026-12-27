import { z } from "zod"

// Keep schema order stable for the objective fingerprint. The host supplies
// its own identity and commit validation rules.
export function branchIdentity(validTenantID: (id: string) => boolean, validBaseCommit: (id: string) => boolean) {
  const identity = z.string().refine(validTenantID)
  return {
    runID: z.uuid(),
    tenantID: identity,
    agentID: identity,
    repository: z.string(),
    baseBranch: z.string(),
    expectedBaseCommit: z.string().refine(validBaseCommit),
  }
}
