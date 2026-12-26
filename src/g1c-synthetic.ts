/**
 * Disposable staging-only synthetic model provider for the G1-C parity suite.
 *
 * Disabled unless the exact mode value is supplied in the Worker env and
 * forwarded to the conversation container. Production config omits it. The
 * fixture runs inside the OpenCode runtime image with zero paid inference.
 */
export const G1C_SYNTHETIC_PROVIDER_ENV = "G1_SYNTHETIC_PROVIDER" as const
export const G1C_SYNTHETIC_PROVIDER_MODE = "g1c-v1" as const
export const G1C_SYNTHETIC_PROVIDER_ID = "g1c-fixture" as const
export const G1C_SYNTHETIC_MODEL_ID = "fixture" as const
export const G1C_SYNTHETIC_MODEL_REF = `${G1C_SYNTHETIC_PROVIDER_ID}/${G1C_SYNTHETIC_MODEL_ID}` as const

/** Prompt tokens that select deterministic fixture behaviours without a provider. */
export const G1C_PROMPT_HOLD = "G1C_HOLD" as const
export const G1C_PROMPT_QUESTION = "G1C_QUESTION" as const
export const G1C_PROMPT_COMPLETE = "G1C_COMPLETE" as const

export function g1cSyntheticProviderMode(value: string | undefined): string | undefined {
  return value === G1C_SYNTHETIC_PROVIDER_MODE ? value : undefined
}

export function g1cSyntheticProviderEnabled(env: Record<string, string | undefined>): boolean {
  return g1cSyntheticProviderMode(env[G1C_SYNTHETIC_PROVIDER_ENV]) !== undefined
}

/** Forward only the exact staging mode; unset or malformed values stay off. */
export function g1cSyntheticContainerEnvironment(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const mode = g1cSyntheticProviderMode(env[G1C_SYNTHETIC_PROVIDER_ENV])
  return mode === undefined ? {} : { [G1C_SYNTHETIC_PROVIDER_ENV]: mode }
}
