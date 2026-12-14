import { GIT_PROXY_HOST, createGitProxyGrant, type GitOperation } from "./git-egress"

interface Binding { fetch(request: Request): Promise<Response> }

interface Container {
  running?: boolean
  interceptOutboundHttp?(host: string, binding: Binding): Promise<void>
}

type Exports = Record<string, unknown>

/**
 * Install the per-conversation Git egress interceptor and return the scoped
 * grant token. The container holds only this token; the agent's GitHub
 * credential stays in the Worker.
 */
export async function installGitEgress(
  ctx: { exports: Exports },
  container: Container,
  conversationID: string,
  operation: GitOperation = "fetch",
): Promise<string | undefined> {
  const handler = Reflect.get(ctx.exports, "GitEgress") as ((input: { props: { scope: unknown } }) => Binding) | undefined
  if (typeof handler !== "function" || !container.interceptOutboundHttp) return undefined
  const { scope, token } = await createGitProxyGrant(conversationID, operation)
  await container.interceptOutboundHttp(GIT_PROXY_HOST, handler({ props: { scope } }))
  return token
}

/** Re-install the interceptor with a push grant just before a publication push. */
export function installPushGitEgress(ctx: { exports: Exports }, container: Container | undefined, conversationID: string) {
  return container?.running ? installGitEgress(ctx, container, conversationID, "push") : Promise.resolve(undefined)
}
