import type { JobDescriptorJson, JobPayloadJson } from "./types.js"
import { BloodRefusalError, bool, callText, jsonForBlood, wasm, writeText } from "./runtime.js"

// Keep the standalone storage executable independent of unrelated backend portals.
export const jobDescriptors = {
  jobDescriptor(kind: string): JobDescriptorJson | undefined {
    try {
      const raw = callText((p, l, o, ol) => wasm.job_descriptor(p, l, o, ol), kind)
      return JSON.parse(raw) as JobDescriptorJson
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  jobKindForFunction(fnName: string): string | undefined {
    try {
      return callText((p, l, o, ol) => wasm.job_kind_for_function(p, l, o, ol), fnName)
    } catch (error) {
      if (error instanceof BloodRefusalError && error.code === -2) return undefined
      throw error
    }
  },
  parseJobPayload(value: unknown): JobPayloadJson {
    const raw = callText((p, l, o, ol) => wasm.parse_job_payload(p, l, o, ol), jsonForBlood(value))
    return JSON.parse(raw) as JobPayloadJson
  },
  sameJobOwner(left: unknown, right: unknown): boolean {
    const input = writeText(jsonForBlood([left, right]))
    return bool(wasm.same_job_owner(input.pointer, input.length))
  },
  coalescedJobTime(prior: unknown, next: unknown, now: number): number {
    const input = writeText(jsonForBlood({ prior: prior === undefined ? null : prior, next, now }))
    return wasm.coalesced_job_time(input.pointer, input.length)
  },
}
