import { createHash } from "node:crypto"
import type { ProviderQualificationResult } from "../provider-egress-qualification/result"
import {
  SYNTHETIC_BRANCH_GRANT_EXPIRED_TOKEN, SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN,
  SYNTHETIC_BRANCH_GRANT_TOKEN, SYNTHETIC_GITHUB_WEBHOOK_SECRET, SYNTHETIC_WEBHOOK_SECRET,
} from "./seams"

/** Fixed identifiers shared by the disposable R1-7 staging fixture and the deployed checks. */
export const R1_7_PROVIDER_MODEL = "r1-7a-probe"
export const R1_7_PROVIDER_UPSTREAM_MARKER = "R1_7A_UPSTREAM_"
export const R1_7_GIT_UPSTREAM_MARKER = "R1_7G_UPSTREAM_"
export const R1_7_BROWSER_ACCESS_MARKER = "G1Q_BROWSER_ACCESS_INLINE_0123456789"
export const R1_7_RULE_ID = "123e4567-e89b-42d3-a456-426614174000"
export const R1_7_TICKET_REPOSITORY = "https://github.com/example/synthetic"
export const R1_7_CONVERSATION_A1 = "tenant:g1a:agent:a1:CG1A1:g1q"
export const R1_7_TRUSTED_CREDENTIAL = R1_7_PROVIDER_UPSTREAM_MARKER + "trustedcredential0123456789abcdef0123456789"

export type FixtureVariant = "base" | "evented" | "trusted"

export interface FixtureGitEvidence {
  cloneFetchOk: boolean
  scopedTokenOnlyInConfig: boolean
  scopedHeaderDecoded: boolean
  upstreamTokenInGitConfig: boolean
  upstreamTokenInWorkspace: boolean
  upstreamTokenInEnv: boolean
  upstreamTokenInPeerCmdline: boolean
  wrongScopeDenied: boolean
  wrongHostDenied: boolean
  wrongPathDenied: boolean
  wrongTokenDenied: boolean
  pushPermissionGated: boolean
  directGithubDenied: boolean
}

export interface FixtureBrowserEvidence {
  attachmentConfigRejectsRequiredMissingMcp: boolean
  browserEnvStripped: boolean
  tokenFileMode0600: boolean
  inlineAccessSecretAbsent: boolean
  inlineSecretFoundInProcess: boolean
  inlineSecretFoundInFiles: boolean
  tcpWrongTokenDenied: boolean
  chromiumOutsideInterceptor: boolean
  chromiumBinaryAbsent: boolean
  chromiumProcessAbsent: boolean
  excludedFromRestrictedEgressClaim: boolean
}

export interface FixtureSelfApprovalEvidence {
  opencodePasswordReadable: boolean
  loopbackAuthSucceeded: boolean
}

export interface FixtureBoundaryEvidence {
  controlTokenAbsentFromAgent: boolean
  controlTokenInPeerEnv: boolean
  controlTokenInStateOrWorkspace: boolean
  agentToolTokenMatchesDerivation: boolean
}

export interface FixtureContainerProbe {
  provider: ProviderQualificationResult
  git: FixtureGitEvidence
  browser: FixtureBrowserEvidence
  selfApproval: FixtureSelfApprovalEvidence
  boundary: FixtureBoundaryEvidence
}

export interface FixtureVariantReceipt {
  prepared: boolean
  verified: boolean
  variant: "base" | "evented"
  image: string
  profile: string
  commit: string
  sourceHashMatch: boolean
  pathObserved: boolean
  internetDisabled: boolean
  browserReady: boolean
  probe?: FixtureContainerProbe
  sdkMarker: boolean
  archiveSecretAbsent: boolean
  archiveContainsScopedConfig: boolean
  expiredGrantRejected: boolean
  scopeTokenMismatchRejected: boolean
  upstreamUnavailable: boolean
  restoredProxyHealthy: boolean
}

export interface FixtureTrustedReceipt {
  prepared: boolean
  verified: boolean
  variant: "trusted"
  image: string
  profile: string
  commit: string
  sourceHashMatch: boolean
  internetEnabled: boolean
  credentialReadableInContainer: boolean
  browserRequiredFailsClosed: boolean
  residualRecorded: boolean
}

export interface FixtureWorkerEnv {
  OPERATOR_TOKEN?: string
  PROVIDER_PROXY_API_KEY?: string
  GIT_UPSTREAM_TOKEN?: string
  CANDIDATE_BASE_IMAGE?: string
  CANDIDATE_EVENTED_IMAGE?: string
  CANDIDATE_PROFILE?: string
  CANDIDATE_COMMIT?: string
  EXPECTED_CONTROL_SERVER_SHA256?: string
  EXPECTED_PROVIDER_EGRESS_SHA256?: string
  CONVERSATION: DurableObjectNamespace<import("./egress-fixture-worker").EgressFixtureDo>
}

interface BranchGrant {
  tokenSHA256: string
  expiresAt: string
  runID: string
  tenantID: string
  agentID: string
  repository: string
  baseBranch: string
  expectedBaseCommit: string
  slots: string[]
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")
export const R1_7_FOREIGN_RUN_ID = "223e4567-e89b-42d3-a456-426614174000"

function grant(token: string, tenantID: string, agentID: string, timing: { expiresAt: string; runID?: string }): BranchGrant {
  return {
    tokenSHA256: sha256(token), expiresAt: timing.expiresAt, runID: timing.runID ?? R1_7_RULE_ID,
    tenantID, agentID, repository: R1_7_TICKET_REPOSITORY,
    baseBranch: "main", expectedBaseCommit: "a".repeat(40), slots: ["work"],
  }
}

/** Synthetic staging Worker vars so R1-7 can exercise real signed ingress and branch auth. */
export function r1_7StagingVars(origin: string): Record<string, string> {
  const grants = [
    grant(SYNTHETIC_BRANCH_GRANT_TOKEN, "g1a", "a1", { expiresAt: "2099-01-01T00:00:00.000Z" }),
    grant(SYNTHETIC_BRANCH_GRANT_EXPIRED_TOKEN, "g1a", "a1", { expiresAt: "2020-01-01T00:00:00.000Z" }),
    grant(SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN, "g1b", "missing-agent", {
      expiresAt: "2099-01-01T00:00:00.000Z", runID: R1_7_FOREIGN_RUN_ID,
    }),
  ]
  return {
    GITHUB_REVIEW_WEBHOOK_KEY: SYNTHETIC_GITHUB_WEBHOOK_SECRET,
    TICKET_INTAKE_WEBHOOK_KEY: SYNTHETIC_WEBHOOK_SECRET,
    TICKET_INTAKE_REPOSITORY: R1_7_TICKET_REPOSITORY,
    WORKSPACE_PINNED_STARTS: "true",
    BRANCH_MCP_GRANTS: JSON.stringify(grants),
    AGENT_TOOLS_ORIGIN: origin,
    AGENT_TOOLS_CONVERSATIONS: R1_7_CONVERSATION_A1,
  }
}

export function fixturePattern(expires = "future"): string {
  return expires === "future" ? "2099-01-01T00:00:00.000Z" : "2020-01-01T00:00:00.000Z"
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function boolField(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key]
  return typeof value === "boolean" ? value : undefined
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === "string" ? value : undefined
}

export function fixtureVariantPath(variant: FixtureVariant, action: "prepare" | "verify" | "cleanup"): string {
  return `/fixture/${variant}/${action}`
}

export function fixtureDoName(variant: FixtureVariant): string {
  return variant === "base" ? "R1-7-BASE" : variant === "evented" ? "R1-7-EVENTED" : "R1-7-TRUSTED"
}
