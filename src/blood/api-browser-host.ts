import type { BrowserHostSpec, BrowserIdentity } from "../browser-host.js"
import { callOut, wasm, writePair } from "./runtime.js"

type BrowserField = "conversation" | "image" | "memory" | "cpus" | "mode" | "root" | "support"
  | "uid" | "gid" | "pidsLimit" | "origin" | "userAgentLength" | keyof BrowserIdentity

type Launch = Pick<BrowserHostSpec, "mode" | "uid" | "gid" | "memory" | "cpus" | "pidsLimit"> & {
  prefix: string
  run: string[]
  origin: string
  identity: [keyof BrowserIdentity, string][]
  headedMode: BrowserHostSpec["mode"]
  headed: string
  stop: string[]
  status: string[]
}

export const browserHostBackend = {
  browserHostLaunch(): Launch {
    return JSON.parse(callOut(wasm.browser_host_launch)) as Launch
  },
  browserHostError(field: BrowserField, text = "", flag = false, number = 0): string {
    const pair = writePair(field, text)
    return callOut((out, size) => wasm.browser_host_error(
      pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength, number, Number(flag), out, size,
    ))
  },
}
