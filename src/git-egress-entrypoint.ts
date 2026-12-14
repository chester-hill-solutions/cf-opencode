import { WorkerEntrypoint } from "cloudflare:workers"
import type { Env } from "./env"
import { proxyGitRequest, type GitProxyScope } from "./git-egress"
import { readCredential } from "./credential-read"
import { conversationSettings, GITHUB_TOKEN_KEY } from "./vault"

/** RPC entrypoint: the only holder of the agent's GitHub token on this path. */
export class GitEgress extends WorkerEntrypoint<Env, { scope: GitProxyScope }> {
  protected upstream(request: Request): Promise<Response> {
    return fetch(request)
  }

  override async fetch(request: Request): Promise<Response> {
    return proxyGitRequest(request, this.ctx.props.scope, {
      credential: async () => readCredential(conversationSettings(this.env, this.ctx.props.scope.conversationID), GITHUB_TOKEN_KEY),
      fetch: (outbound) => this.upstream(outbound),
    })
  }
}
