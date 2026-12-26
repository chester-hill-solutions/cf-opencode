import type { ConversationJobKind } from "./job-descriptors"

/** Portable stand-in capability policy. #487 owns the ten refused handlers. */
export type SessionJobRefusalCode = "host-only" | "dependency-blocked" | "delivery-unported" | "provider-unported"
export type SessionJobPolicy =
  | { readonly supported: true }
  | { readonly supported: false; readonly code: SessionJobRefusalCode; readonly requires: string }

export type ScopedJob = "checkpoint:retry" | "lease:renew"

export function isScopedJob(kind: ConversationJobKind): kind is ScopedJob {
  return kind === "checkpoint:retry" || kind === "lease:renew"
}

const policyTable = {
  "turn:observe": { supported: true },
  "admission:retry": { supported: true },
  "recovery:wake": { supported: true },
  "checkpoint:retry": { supported: false, code: "dependency-blocked", requires: "explicit standalone checkpoint binding with pinned workspace, key and private archive" },
  "legacy:bootstrap": { supported: false, code: "host-only", requires: "Worker legacy alarm migration; standalone has no legacy alarm to migrate" },
  "lease:renew": { supported: false, code: "host-only", requires: "explicit renewal binding with active scoped quota lease and bound workspace" },
  "container:idle": { supported: false, code: "host-only", requires: "managed container idle-close, quiescence proof and shutdown host" },
  "check:notify": { supported: false, code: "delivery-unported", requires: "workspace check delivery outbox and Slack notify host" },
  "reply:deliver": { supported: false, code: "delivery-unported", requires: "Slack final-reply outbox and Slack delivery host" },
  "workspace:sync": { supported: false, code: "delivery-unported", requires: "bound repository sync control and GitHub credential host" },
  "automation:run": { supported: false, code: "delivery-unported", requires: "automation rule store, wake restoration, delivery host and #160 terminal receipts" },
  "github-review:run": { supported: false, code: "provider-unported", requires: "GitHub review journal, provider credential and accounting host" },
  "harness-feedback:verify": { supported: false, code: "provider-unported", requires: "GitHub feedback approval lookup and assistant tool host" },
} as const satisfies Record<ConversationJobKind, SessionJobPolicy>

type MissingPolicyKind = Exclude<ConversationJobKind, keyof typeof policyTable>
type ExtraPolicyKind = Exclude<keyof typeof policyTable, ConversationJobKind>
/** Fails to compile if a vocabulary kind is unmapped or an unknown kind is mapped. */
export type SessionJobPolicyExhaustive = MissingPolicyKind extends never ? ExtraPolicyKind extends never ? true : never : never
export const sessionJobPoliciesExhaustive: SessionJobPolicyExhaustive = true

export const sessionJobPolicies = policyTable

export const sessionJobCapabilities = Object.fromEntries(
  Object.entries(sessionJobPolicies).map(([kind, policy]) => [kind, policy.supported]),
) as { readonly [K in ConversationJobKind]: typeof sessionJobPolicies[K]["supported"] }

export type SupportedSessionJobKind = {
  [K in ConversationJobKind]: typeof sessionJobPolicies[K] extends { readonly supported: true } ? K : never
}[ConversationJobKind]

export const supportedSessionJobKinds = (Object.keys(sessionJobPolicies) as ConversationJobKind[])
  .filter((kind): kind is SupportedSessionJobKind => sessionJobPolicies[kind].supported)

export function isSupportedSessionJobKind(kind: ConversationJobKind): kind is SupportedSessionJobKind {
  return sessionJobPolicies[kind].supported
}
