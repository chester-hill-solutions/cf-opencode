import { bearerAuthorized } from "../../src/control-auth"

export const WORK_REPLY_QUALIFICATION_ORIGIN = "https://aboiteau-work-reply-qualification.chester-hill-solutions.workers.dev"
export const WORK_REPLY_QUALIFICATION_KEY = "work-reply-qualification"
export const WORK_REPLY_QUALIFICATION_PATH = "/qualification/work-reply/"

function hasFixtureToken(request: Request, fixtureToken: string | undefined, apiToken: string | undefined): boolean {
  return !!fixtureToken && fixtureToken.length >= 32 && !!apiToken && fixtureToken !== apiToken &&
    bearerAuthorized(request.headers.get("authorization"), fixtureToken)
}

export function qualificationAction(request: Request, fixtureToken: string | undefined, apiToken: string | undefined) {
  const url = new URL(request.url)
  if (url.origin !== WORK_REPLY_QUALIFICATION_ORIGIN || url.search || url.hash || request.method !== "POST") return
  if (!hasFixtureToken(request, fixtureToken, apiToken) || !url.pathname.startsWith(WORK_REPLY_QUALIFICATION_PATH)) return

  const action = url.pathname.slice(WORK_REPLY_QUALIFICATION_PATH.length)
  return action === "inspect" || action === "restart" || action === "expire" ? action : undefined
}
