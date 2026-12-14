import { channelModel } from "./provider-channel/types"
import { PROVIDER_PROXY_ID } from "./provider-egress"
import { providerProxyBaseURL } from "./provider-proxy-base"

const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const PROXY_TOKEN = /^prx_[0-9a-f]{64}$/

export interface ProviderProxyConfig {
  model: string
  providers: Record<string, {
    name: string
    package: string
    settings: { baseURL: string; apiKey: string }
    models: Record<string, {
      name: string
      limit: { context: number; output: number }
    }>
  }>
}

/** Build the single-provider OpenCode config for the scoped egress credential. */
export function providerProxyConfig(model: string, token: string): ProviderProxyConfig {
  if (!MODEL_NAME.test(model)) throw new TypeError("invalid provider proxy model name")
  if (!PROXY_TOKEN.test(token)) throw new TypeError("invalid provider proxy token")

  return {
    model: `${PROVIDER_PROXY_ID}/${model}`,
    providers: {
      [PROVIDER_PROXY_ID]: {
        name: "Scoped provider proxy",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: `${providerProxyBaseURL()}/v1`,
          apiKey: token,
        },
        models: {
          [model]: {
            name: "Scoped provider model",
            // Leave room for OpenCode's installed system and tool definitions.
            limit: { context: 32768, output: 1024 },
          },
        },
      },
    },
  }
}

/** The root control process constructs the route. Clients cannot inject
 * provider packages, arbitrary origins or unscoped account credentials. */
export function brokerConfig(model?: string, token?: string) {
  if (token === undefined) return
  const config = providerProxyConfig(channelModel, token)
  if (config.model !== model) throw new TypeError("unexpected provider proxy model")
  return config
}
