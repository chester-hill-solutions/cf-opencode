import { callJson, callOut, wasm } from "./runtime.js"

export interface BranchMcpWasmExports {
  branch_unique_match(count: number): number
  branch_grant_expired(expires: number, now: number): number
  resolve_branch_scope_status(input: number, length: number, out: number, outLength: number): number
  branch_mcp_plan(out: number, length: number): number
  branch_mcp_target(found: number, expires: number, now: number, out: number, length: number): number
  branch_mcp_check(stage: number, accepted: number, status: number, out: number, length: number): number
}

type Plan = {
  grantLimit: number
  route: "/mcp/branches"
  receiptURL: string
  repositoryURL: string
  messageURL: string
  enabled: "true"
  claimed: "claimed"
  cancel: "cancel"
  transport: "http"
  delivery: "queue"
  fallback: string
}

const plan: Plan = JSON.parse(callOut(wasm.branch_mcp_plan))
const stages = { receipt: 0, inspectedBinding: 1, bind: 2, selectedBinding: 3, admission: 4, exactTurn: 5, turn: 6 }

export class BranchError extends Error {}

function enforce(message: string) {
  if (message) throw new BranchError(message)
}

export function requireTarget<T>(target: T | undefined, expiresAt: string): asserts target is T {
  enforce(callOut((out, length) => wasm.branch_mcp_target(
    +(target !== undefined), target ? Date.parse(expiresAt) : 0, target ? Date.now() : 0, out, length,
  )))
}

export const branchAuthorization = {
  limit: plan.grantLimit,
  unique(count: number) {
    return wasm.branch_unique_match(count) === 1
  },
  expired(expiresAt: string) {
    return wasm.branch_grant_expired(Date.parse(expiresAt), Date.now()) !== 0
  },
  status(facts: {
    hasGrants?: boolean
    failed?: boolean
    authorized?: boolean
    tenancyPresent?: boolean
    tenancyMode?: string | null
    agentBelongs?: boolean
  }) {
    return callJson<number>({
      hasGrants: true, failed: false, authorized: false, tenancyPresent: false,
      tenancyMode: null, agentBelongs: false, ...facts,
    }, wasm.resolve_branch_scope_status)
  },
}

export const branchMcp = {
  ...plan,
  check(stage: keyof typeof stages, accepted: boolean, status = 0) {
    enforce(callOut((out, length) => wasm.branch_mcp_check(stages[stage], +accepted, status, out, length)))
  },
}
