import type { IntegrationInfo, ModelInfo } from "@opencode/client"

export interface ChatModelOption {
  ref: string
  name: string
  providerID: string
  id: string
  enabled: boolean
}

type Model = Pick<ModelInfo, "providerID" | "id" | "type" | "name" | "enabled" | "variants">

/** Project live OpenCode models without leaking headers, plugin options or request templates. */
export function chatModelOptions(data: readonly Model[]): ChatModelOption[] {
  const options: ChatModelOption[] = []
  for (const item of data) {
    if (item.type && item.type !== "chat") continue
    const { providerID, name, id } = item
    const ref = providerID + "/" + id
    const base = { ref, name, id, providerID, enabled: item.enabled === true }
    options.push(base)
    for (const variant of item.variants ?? []) options.push({ ...base, ref: ref + "#" + variant.id })
  }
  return options
}

export type SignInMethod = { type: "key" | "oauth"; id: string; label: string }

/** Only methods usable without supplying plugin-specific answers. The host
 * decides which OAuth grants it can safely handle and which credentials it owns. */
export function standardSignInMethods(methods: IntegrationInfo["methods"]): SignInMethod[] {
  const options: SignInMethod[] = []
  for (const method of methods) {
    if (method.type !== "key" && method.type !== "oauth") continue
    if (method.form?.some(field => "required" in field && field.required && !("default" in field))) continue
    if (method.type === "key") options.push({ type: "key", id: "key", label: method.label ?? "API key" })
    else options.push({ type: "oauth", id: method.id, label: method.label })
  }
  return options
}

/** A cold 2.6.4 server can answer 200 before plugin discovery finishes.
 * Only retry read-only, incomplete snapshots. Never retry a rejected request
 * or infer a connection from non-empty model data. */
export function readCatalog<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  pause: (delay: number) => Promise<void> = delay => new Promise(resolve => setTimeout(resolve, delay)),
): Promise<T> {
  async function attempt(delay: number): Promise<T> {
    const value = await read()
    if (ready(value) || delay > 1600) return value
    await pause(delay)
    return attempt(delay * 2)
  }
  return attempt(100)
}
