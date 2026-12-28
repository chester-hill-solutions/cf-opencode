import { callOut, wasm } from "./runtime.js"

type Failure = { status: number; headers?: Record<string, string>; body: { error: string; code?: string } }

export const onboarding: {
  provider: string; operation: string; method: string
  url: string; accept: string; agent: string; timeout: number; redirect: "manual"
  vault: string; onboarding: string; failures: Failure[]
} = JSON.parse(callOut(wasm.github_onboarding_layout))

export const Step = { method: 1, token: 2, verified: 3, stored: 4 } as const

export function refusal(stage: typeof Step[keyof typeof Step], fact: boolean, length = 0) {
  const code = wasm.github_onboarding_step(stage, Number(fact), length)
  if (!code) return
  const result = onboarding.failures[code]
  if (!result) throw new Error("Invalid GitHub onboarding step")
  return Response.json(result.body, { status: result.status, headers: result.headers })
}
