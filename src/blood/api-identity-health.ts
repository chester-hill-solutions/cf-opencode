import { callOut, wasm } from "./runtime.js"
import { IdentityStep } from "./wasm-identity-health.js"

export { IdentityStep }

export function identityStep(step: IdentityStep, yes: boolean): IdentityStep {
  return wasm.identity_step(step, Number(yes))
}

export function identityResult(step: IdentityStep) {
  if (step === IdentityStep.Healthy) return { ok: true }
  return { ok: false, detail: callOut((p, n) => wasm.identity_detail(step, p, n)) }
}
