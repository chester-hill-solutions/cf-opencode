import { channelModel } from "./types"

/** Existing standard provider-channel rate card in USD per million tokens.
 * Does not price agent-selected models, subscriptions, batch, priority or hosted tools. */
export const channelRates = {
  model: channelModel,
  input: 0.10, cachedInput: 0.01, cacheWrite: 0.125, output: 0.50,
  longContext: { aboveInputTokens: 272_000, inputMultiplier: 2, output: 0.75 },
} as const

export function channelCostUSD(input: number, output: number, cached: number, written: number) {
  const rates = channelRates
  const prompt = (input - cached - written) * rates.input + cached * rates.cachedInput + written * rates.cacheWrite
  const long = rates.longContext
  return (input > long.aboveInputTokens
    ? prompt * long.inputMultiplier + output * long.output
    : prompt + output * rates.output) / 1_000_000
}
