import { objectiveID } from "./objective-record"

/** The URL names a record. It grants no access, contains no owner or task
 * contents and never changes the signed-in account's active agent. */
export function objectivePath(id: string) {
  return "/workspace/?objective=" + objectiveID.parse(id)
}

export function objectiveLink(search: string): string | null | undefined {
  const params = new URLSearchParams(search)
  if (!params.has("objective")) return
  const parsed = objectiveID.safeParse(params.get("objective"))
  return params.size === 1 && parsed.success ? parsed.data : null
}
