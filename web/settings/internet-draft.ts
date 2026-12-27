import type { AgentPreferences } from "../../src/agent-preferences"
import type { InternetPolicy } from "../../src/internet-policy"
import { allowsInternetHost, internetHostname, parseInternetPolicy } from "../shared/contracts/internet-policy"

export type InternetDraft = { internetMode: InternetPolicy["mode"]; internetHosts: string }

export function internetDraft(saved: AgentPreferences): InternetDraft {
  return { internetMode: saved.internet?.mode ?? "on", internetHosts: saved.internet?.hosts.join("\n") ?? "" }
}

export function validInternet({ internet, internetBounds }: AgentPreferences) {
  return [internet, internetBounds].every(value => value === undefined || !("error" in parseInternetPolicy(value)))
}

function draftPolicy({ internetMode: mode, internetHosts }: InternetDraft) {
  const hosts = mode === "filtered" ? internetHosts.split(/\r?\n/).map(host => host.trim()).filter(Boolean) : []
  return parseInternetPolicy({ mode, hosts })
}

export function internetError(draft: InternetDraft) {
  const policy = draftPolicy(draft)
  return "error" in policy ? policy.error : undefined
}

export function internetChanged(draft: InternetDraft, saved: AgentPreferences) {
  const initial = internetDraft(saved)
  return !!saved.internet && (draft.internetMode !== initial.internetMode ||
    (draft.internetMode === "filtered" && draft.internetHosts !== initial.internetHosts))
}

export function internetPatch(draft: InternetDraft, saved: AgentPreferences) {
  if (!internetChanged(draft, saved)) return {}
  const policy = draftPolicy(draft)
  if ("error" in policy) throw new Error("Cannot submit an invalid internet policy.")
  return { internet: policy }
}

/** Preview the same normalized hostname matcher as the sandbox. No network I/O. */
export function previewHost(draft: InternetDraft, input: string, ceiling?: InternetPolicy) {
  if (!input.trim()) return
  const host = internetHostname(input.trim())
  const policy = draftPolicy(draft)
  if ("error" in policy) return "invalid-policy"
  if (!host) return "invalid-host"
  const policies = ceiling ? [policy, ceiling] : [policy]
  return allowsInternetHost(policies, host) ? "allowed" : "blocked"
}
