import { bool, callJson, callOut, wasm, writeText } from "./runtime.js"

interface ProviderStoreConfig {
  path: string
  record: string
  account: string
  margin: number
  refused: string
  unavailable: string
  mismatch: string
  empty: { revision: number; credentials: []; managed: [] }
}

type Projection = { type: "oauth"; org: boolean; refresh: ""; expires: 0 }

export const agentProviderStoreBackend = {
  providerStoreConfig(): ProviderStoreConfig {
    return JSON.parse(callOut(wasm.provider_store_config)) as ProviderStoreConfig
  },
  providerStoreRoute(scoped: boolean, method: string) {
    return wasm.provider_store_route(Number(scoped), Number(method === "GET"), Number(method === "PUT"))
  },
  providerStoreAccept(saved: number, next: unknown, length: number): boolean {
    return bool(wasm.provider_store_accept(saved, typeof next === "number" ? next : NaN, length))
  },
  providerStoreNext(revision: number): number {
    return wasm.provider_store_next(revision)
  },
  providerStoreEdit(replacing: boolean[], append: boolean, managed: number[]): { credentials: number[]; managed: number[] } {
    return callJson({ replacing, append, managed }, wasm.provider_store_edit)
  },
  providerStoreExpiry(oauth: boolean[]): number {
    const { pointer, length } = writeText(JSON.stringify(oauth))
    return wasm.provider_store_expiry(pointer, length)
  },
  providerStoreDesired(oauth: boolean, expires: number, now: number): boolean {
    return bool(wasm.provider_store_desired(Number(oauth), expires, now))
  },
  providerStoreOrder(input: {
    account: boolean
    local: { managed: boolean; pending: boolean }[]
    desired: boolean[]
  }): { inspect: number[]; install: number[] } {
    return callJson(input, wasm.provider_store_order)
  },
  providerStoreAction(stage: "inspect" | "install", found: boolean, active = false) {
    return (["keep", "remove", "create", "activate"] as const)[wasm.provider_store_action(Number(stage === "install"), Number(found), Number(active))]
  },
  providerStoreProjection(oauth: boolean, stringOrg: boolean): Projection | null {
    return JSON.parse(callOut((p, l) => wasm.provider_store_projection(Number(oauth), Number(stringOrg), p, l))) as Projection | null
  },
}
