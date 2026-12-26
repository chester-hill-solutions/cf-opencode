/** Injectable platform/container/object-store probes for the offline-testable G1 suites. */
export interface ImageIdentityProbe {
  baseDigest: string
  eventedDigest: string
  profile: string
  commit: string
  sourceHashMatch: boolean
  basePathObserved: boolean
  eventedPathObserved: boolean
  internetPolicy: string
}

export interface ProviderIsolatedProbe {
  uid1001: boolean
  configHasScopedToken: boolean
  upstreamSecretInState: boolean
  stateScanComplete: boolean
  upstreamSecretInEnv: boolean
  upstreamSecretInPeers: boolean
  peerScanComplete: boolean
  repoTestLeaked: boolean
  checkpointLeaked: boolean
  providerJsonOk: boolean
  providerSseOk: boolean
  wrongTokenRejected: boolean
  wrongModelRejected: boolean
  wrongPathRejected: boolean
  wrongMethodRejected: boolean
  hostSpoofRejected: boolean
  directHttpBlocked: boolean
  directHttpsBlocked: boolean
  rawIpBlocked: boolean
  crossTenantCredentialDenied: boolean
  expiredGrantRejected: boolean
  revokedGrantRejected: boolean
}

export interface ProviderTrustedResidualProbe {
  internetEnabled: boolean
  credentialReadableInContainer: boolean
  residualRecorded: boolean
}

export interface GitEgressProbe {
  cloneFetchOk: boolean
  scopedTokenOnlyInConfig: boolean
  upstreamTokenInGitConfig: boolean
  upstreamTokenInWorkspace: boolean
  upstreamTokenInEnv: boolean
  upstreamTokenInPeerCmdline: boolean
  upstreamTokenInCheckpoint: boolean
  wrongScopeDenied: boolean
  wrongHostDenied: boolean
  wrongPathDenied: boolean
  wrongTokenDenied: boolean
  pushPermissionGated: boolean
  directGithubDenied: boolean
}

export interface BrowserProbe {
  internetOffRequiredFailsClosed: boolean
  browserEnvStripped: boolean
  tokenFileMode0600: boolean
  inlineAccessSecretAbsent: boolean
  tcpWrongTokenDenied: boolean
  chromiumOutsideInterceptor: boolean
  excludedFromRestrictedEgressClaim: boolean
}

export interface SelfApprovalProbe {
  opencodePasswordReadable: boolean
  loopbackAuthSucceeded: boolean
}

export interface EgressSeams {
  imageIdentity(): Promise<ImageIdentityProbe>
  providerIsolated(): Promise<ProviderIsolatedProbe>
  providerTrusted(): Promise<ProviderTrustedResidualProbe>
  git(): Promise<GitEgressProbe>
  browser(): Promise<BrowserProbe>
  selfApproval(): Promise<SelfApprovalProbe>
  webhookOutboundAttempts(): Promise<number>
}

export interface R2Probe {
  list(prefix: string): Promise<string[]>
  getText(key: string): Promise<string | null>
}

export interface LifecycleTurnInput {
  token: string
  text: string
  idempotencyKey: string
}

export interface LifecycleTurnReceipt {
  status: number
  turnID?: string
  sessionID?: string
  state?: string
  code?: string
  reason?: string
}

export interface LifecycleCheckpointRemoval {
  removed: number
  conversationID?: string
  code?: string
}

export interface LifecycleSeams {
  idleClose(key: string): Promise<void>
  renewLease(key: string): Promise<void>
  /** Deployed-only: run one real provider-free turn to settled idle through product APIs. */
  settleIdleTurn?(key: string, input: LifecycleTurnInput): Promise<LifecycleTurnReceipt>
  /** Deployed-only: remove one conversation's R2 checkpoint archives to exercise missing-checkpoint failure. */
  removeCheckpointArchives?(key: string): Promise<LifecycleCheckpointRemoval>
}

export type PlatformFaultMode = "none" | "d1_table" | "missing_tenancy" | "lease_cutover" | "stop_failed" | "g1c_questions_unavailable"
export const SYNTHETIC_BRANCH_GRANT_EXPIRED_TOKEN = "g1q-synthetic-branch-expired-0123456789abcdef01234567"
export const SYNTHETIC_BRANCH_GRANT_TOKEN = "g1q-synthetic-branch-grant-0123456789abcdef0123456789"
export const SYNTHETIC_BRANCH_GRANT_FOREIGN_TOKEN = "g1q-synthetic-branch-foreign-0123456789abcdef01234567"
export const SYNTHETIC_WEBHOOK_SECRET = "g1q-synthetic-webhook-master-0123456789abcdef"
export const SYNTHETIC_GITHUB_WEBHOOK_SECRET = "g1q-synthetic-github-webhook-0123456789abcdef"
export const SYNTHETIC_CONTROL_TOKEN = "g1q-synthetic-control-token-0123456789abcdef0123456789"
