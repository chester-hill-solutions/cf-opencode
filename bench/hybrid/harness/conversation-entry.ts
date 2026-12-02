import application from "../../../src/index"
import fixture from "./conversation-worker"
export { ConversationFixture, Settings } from "./conversation-worker"

export default {
  fetch(request: Request, env: Parameters<typeof fixture.fetch>[1], ctx: ExecutionContext) {
    if (new URL(request.url).pathname.startsWith("/api/")) return application.fetch(request, env, ctx)
    return fixture.fetch(request, env)
  },
}
