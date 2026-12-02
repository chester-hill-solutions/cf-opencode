import application from "../../../src/index"
import { RepositoryImportConversation, Settings } from "./repository-import-conversation"

export { RepositoryImportConversation, Settings }

export default {
  fetch(request: Request, env: Parameters<typeof application.fetch>[1], ctx: ExecutionContext) {
    if (!new URL(request.url).pathname.startsWith("/api/")) return new Response(null, { status: 404 })
    return application.fetch(request, env, ctx)
  },
}
