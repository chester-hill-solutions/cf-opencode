import { WorkerEntrypoint } from "cloudflare:workers"
import type { Env } from "./env"
import { modelCredential } from "./provider-channel/keys"
import { parseConversationKey } from "./tenancy"
import { proxyProviderRequest, type ProviderProxyScope } from "./provider-egress"

/** RPC entrypoint: the only holder of the agent's provider credential on this path. */
export class ProviderEgress extends WorkerEntrypoint<Env, ProviderProxyScope> {
  protected upstream(request: Request): Promise<Response> {
    return fetch(request)
  }

  /** Per-agent credential from the agent Settings DO + vault; never deployment-wide. */
  protected async credential(scope: ProviderProxyScope): Promise<string | undefined> {
    const agent = parseConversationKey(scope.conversationID)
    return agent ? (await modelCredential(this.env, agent))?.key : undefined
  }

  override async fetch(request: Request): Promise<Response> {
    return proxyProviderRequest(request, this.ctx.props, {
      credential: () => this.credential(this.ctx.props),
      fetch: (outbound) => this.upstream(outbound),
    })
  }
}
