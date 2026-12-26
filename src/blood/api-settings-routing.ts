import { callOut, wasm } from "./runtime.js"

export type SettingsAction =
  | "intake" | "credential" | "canary" | "checkConversations" | "owner" | "acquireOwner"
  | "releaseOwner" | "access" | "internet" | "providers" | "quota" | "get"
  | "preferences" | "put" | "onboarding" | "cutover" | "snapshot" | "reconcile"
  | "cancel" | "today" | "increment" | "metrics" | "acquireLease" | "releaseLease"
  | "leases" | "checkAlerts" | "alerts" | "clearAlerts" | "sources" | "registry"
  | "memory" | "keys" | "putSecret" | "readSecret" | "deleteSecret" | "oauth"
  | "consume" | "auth"

type Probe = "provider" | "accounting"
type SettingsStep = Probe | SettingsAction
type SettingsSteps = Generator<Probe, SettingsAction>
type Rule = ["exact" | "prefix", string, "GET" | "POST" | "DELETE" | null, SettingsAction]
  | ["probe", Probe] | ["fallback", "auth"]

// The only crossing is a static plan read. Never marshal URLs or request data.
const rules: Rule[] = JSON.parse(callOut(wasm.settings_dispatch))

export function* settingsSteps(path: string, request: Pick<Request, "method">): SettingsSteps {
  for (const rule of rules) {
    if (rule[0] === "probe") {
      yield rule[1]
      continue
    }
    if (rule[0] === "fallback") return rule[1]
    const [kind, pattern, method, action] = rule
    if (kind === "prefix" ? path.startsWith(pattern) : path === pattern) {
      if (method === null || request.method === method) return action
    }
  }
  throw new Error("Missing Settings dispatch fallback")
}

interface SettingsHost {
  provider(): Promise<Response> | undefined
  accounting(): Promise<Response | undefined>
  handle(action: SettingsAction): Promise<Response>
}

// Provider claims synchronously; accounting can decline after awaiting storage.
export function dispatchSettings(steps: SettingsSteps, step: SettingsStep, host: SettingsHost): Promise<Response> {
  const next = () => dispatchSettings(steps, steps.next().value, host)
  if (step === "provider") return host.provider() ?? next()
  if (step === "accounting") return host.accounting().then(response => response ?? next())
  return host.handle(step)
}
