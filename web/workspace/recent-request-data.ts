import { recentRequests, requestReference, type RecentRequests } from "../../src/recent-requests"
import { parseConversationKey } from "../shared/contracts/tenancy"
import { sameBinding, scopeKey } from "../shared/agent-scope"
import { api, ApiError } from "../shared/api"
import { sessionSnapshot } from "../shared/session"
import { submissionCanReplay, workSubmissionScope, type WorkSubmission } from "./work-submissions"

const PAGE_SIZE = 5
export type PageCursor = { reference: string; direction: "newer" | "older" }
export type RequestPage =
  | { kind: "ready"; rows: RecentRequests["requests"]; offset: number; limited: boolean; older?: PageCursor; newer?: PageCursor }
  | { kind: "denied" | "unavailable" | "changed" }

function currentScope() {
  const current = sessionSnapshot()
  return current.status === "signed-in" ? scopeKey(current.session) : undefined
}

export async function localReference(scope: string | null, item: WorkSubmission) {
  const current = sessionSnapshot()
  if (!scope || current.status !== "signed-in" || !submissionCanReplay(item)) return
  const agent = parseConversationKey(item.conversation)
  if (!agent || !sameBinding(current.session, agent)) return
  if (scope !== await workSubmissionScope(current.session.user.id)) return
  const reference = await requestReference(item.conversation, item.key)
  return currentScope() === scopeKey(current.session) ? reference : undefined
}

function cursorFor(direction: PageCursor["direction"], item?: RecentRequests["requests"][number]): PageCursor | undefined {
  return item && { direction, reference: item.reference }
}

// Re-read on each page. A visible reference is only a position in the
// fresh response. Never send it to the server or use it to identify a draft.
function page({ requests, limited }: RecentRequests, cursor?: PageCursor): RequestPage {
  const position = requests.findIndex(item => item.reference === cursor?.reference)
  if (cursor && position < 0) return { kind: "changed" }
  const backward = cursor?.direction === "newer"
  const offset = backward ? Math.max(0, position - PAGE_SIZE) : position + 1
  const rows = requests.slice(offset, backward ? position : offset + PAGE_SIZE)
  if (cursor && !rows.length) return { kind: "changed" }
  return {
    kind: "ready", rows, offset, limited,
    newer: offset ? cursorFor("newer", rows[0]) : undefined,
    older: offset + rows.length < requests.length ? cursorFor("older", rows.at(-1)) : undefined,
  }
}

export async function readRequestPage(cancel: AbortSignal, cursor?: PageCursor): Promise<RequestPage> {
  const scope = currentScope()
  if (!scope) return { kind: "denied" }
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(15_000)])
  try {
    const value = await api<unknown>("", "/api/recent-requests", { signal })
    signal.throwIfAborted()
    if (scope !== currentScope()) return { kind: "denied" }
    return page(recentRequests.parse(value), cursor)
  } catch (error) {
    if (error instanceof ApiError && [401, 403, 409].includes(error.status)) return { kind: "denied" }
    return { kind: "unavailable" }
  }
}
