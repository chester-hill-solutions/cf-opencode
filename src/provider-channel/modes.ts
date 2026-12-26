export type ProviderChannelModeEnv = { PROVIDER_CHANNEL_MODES?: string }

/** Pure provider-channel mode parsing shared by routes and read-only pricing. */
export function enabledModes({ PROVIDER_CHANNEL_MODES: value }: ProviderChannelModeEnv) {
  const both = value === "both" || value === "brokered-both"
  return { model: both || value === "model", agent: both || value === "agent" || value === "brokered-agent" }
}

export function brokerEnabled(env: ProviderChannelModeEnv) {
  return env.PROVIDER_CHANNEL_MODES === "brokered-agent" || env.PROVIDER_CHANNEL_MODES === "brokered-both"
}
