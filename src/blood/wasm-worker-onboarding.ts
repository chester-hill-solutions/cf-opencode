import { policyBackend as backend } from "./api-policy.js"
import { callOut, wasm } from "./runtime.js"

export interface WorkerOnboardingWasmExports {
  wizard_step(step: number, yes: boolean): number
  wizard_layout(out: number, length: number): number
}

export const wizard: {
  sections: Record<string, number>
  methods: Record<number, string>; suffixes: Record<number, string>
  settings: Record<number, string>; authorization: Record<number, string>
  key: string; integration: string; validate: string; update: string
  parseStatus: number; skip: "onboarding.snapshot.skipped"; reason: string
  put: string; consume: string
  proxy: string; reset: string; probe: string; checkpoint: string
  strip: string[]; branch: string; callback: string; scope: string
  exchange: string; back: string; redirect: number
  statuses: Record<number, string>
  failures: Record<number, { status: number; body: { error: string } }>
} = JSON.parse(callOut(wasm.wizard_layout))

export const advance = wasm.wizard_step

export function effect<T>(table: Record<number, T>, step: number): T {
  const value = table[step]
  if (value === undefined) throw new Error(`Invalid onboarding effect ${step}`)
  return value
}

export function wizardFailure(step: number) {
  const { body, status } = effect(wizard.failures, step)
  return Response.json(body, { status })
}

// A failed start check must still observe the disconnect suffix independently.
export function wizardRoute(parts: string[], request: Request) {
  const section = parts[2]
  let step = typeof section === "string" && Object.hasOwn(wizard.sections, section) ? wizard.sections[section] ?? 0 : 0
  while (wizard.suffixes[step] || wizard.methods[step]) {
    const matches = wizard.suffixes[step]
      ? parts[3] === wizard.suffixes[step]
      : request.method === wizard.methods[step]
    step = advance(step, matches)
  }
  return step
}

export function admittedPath(path: string | undefined, request: Request): path is string {
  return advance(10, Boolean(path && backend.isOnboardingProxyPath(path, request.method))) === 11
}

export function accepted<T extends { ok: boolean }>(stage: 12 | 15, result: T): result is Extract<T, { ok: true }> {
  return advance(stage, result.ok) === (stage === 12 ? 13 : 16)
}

export function needsBody(request: Request) {
  return advance(16, request.method === "GET" || request.method === "HEAD") === 18
}
