import { channelModel } from "./types"

/** Existing standard provider-channel rate card in USD per million tokens.
 * Does not price agent-selected models, subscriptions, batch, priority or hosted tools. */
export const channelRates = {
  model: channelModel,
  input: 0.10, cachedInput: 0.01, cacheWrite: 0.125, output: 0.50,
  longContext: { aboveInputTokens: 272_000, inputMultiplier: 2, output: 0.75 },
} as const

export const channelTokenLimit = 1_050_000
export const outputTokenLimit = 4096

/** Conservative rate-card bound. Count the full token cap at the most
 * expensive prompt rate, then add the full output allowance independently. */
export function channelChargeBoundUSD() {
  const rates = channelRates
  const prompt = Math.max(rates.input, rates.cachedInput, rates.cacheWrite) * Math.max(1, rates.longContext.inputMultiplier)
  const output = Math.max(rates.output, rates.longContext.output)
  return (prompt * channelTokenLimit + output * outputTokenLimit) / 1_000_000
}

export function channelCostUSD(input: number, output: number, cached: number, written: number) {
  const rates = channelRates
  const prompt = (input - cached - written) * rates.input + cached * rates.cachedInput + written * rates.cacheWrite
  const long = rates.longContext
  return (input > long.aboveInputTokens
    ? prompt * long.inputMultiplier + output * long.output
    : prompt + output * rates.output) / 1_000_000
}
