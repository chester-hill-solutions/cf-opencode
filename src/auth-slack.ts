/**
 * Slack sign-in provider.
 *
 * AUTH-3 owns the OAuth flow. This stub is the interface the fixed dispatcher
 * in auth-routes.ts calls, so adding Slack never edits the dispatcher.
 */
import type { Env } from "./env"

export async function handleSlackAuthRoute(request: Request, env: Env): Promise<Response> {
  void request
  void env
  return Response.json({ error: "Slack sign-in is not implemented yet" }, { status: 501 })
}
