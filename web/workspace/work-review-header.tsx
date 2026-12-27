import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { Button } from "@aboiteau/ui"
import type { WorkspacePatchRevision } from "../../src/workspace-patch"
import { workspaceReviewSummaryFilename } from "../shared/contracts/workspace-review-summary"
import { ApiError } from "../shared/api"
import { saveDownload } from "./save-download"
import { errorMessage, readReviewSummary } from "./work-data"
import { WorkOrderReview, type WorkOrderReviewSource } from "./work-order-review"

type ReviewSelection = WorkspacePatchRevision & { bindingID: string }
type SummaryScope = Pick<WorkOrderReviewSource, "token" | "conversation"> & {
  selection: ReviewSelection | null; turnID: string; revision: number
}
type SummaryResult = { scope: SummaryScope } & (
  { state: "pending" | "started" } | { state: "error"; message: string }
)

function summaryError(cause: unknown, turnID: string): string {
  if (cause instanceof ApiError && cause.status === 409) return "Review changed. Refresh review and download again."
  if (cause instanceof ApiError && cause.status === 404 && turnID) return "The selected Work turn is no longer available. Clear the selection or choose another turn."
  return errorMessage(cause)
}

function useReviewSummary({ token, conversation, revision, selection, turnID }: SummaryScope) {
  const scope = useMemo(() => ({ token, conversation, revision, selection, turnID }),
    [token, conversation, revision, selection, turnID])
  const [result, setResult] = useState<SummaryResult>()
  const request = useRef<AbortController | null>(null)
  const cancel = useCallback(() => {
    request.current?.abort()
    request.current = null
  }, [])

  /**
   * @effect Invalidate a pending download when Review closes or its exact selection changes.
   * @effect-deps scope, cancel
   * @effect-side-effects Abort the transport before an updated selection is committed to the screen.
   * @effect-why-not-loader A download requires an explicit button press.
   */
  useLayoutEffect(() => cancel, [scope, cancel])

  async function download() {
    if (!selection || request.current) return
    const controller = new AbortController()
    request.current = controller
    setResult({ scope, state: "pending" })
    try {
      const file = await readReviewSummary(token, conversation, {
        ...selection, ...(turnID ? { turnID } : {}),
      }, controller.signal)
      if (controller.signal.aborted) return
      saveDownload(file, workspaceReviewSummaryFilename(selection.commit))
      setResult({ scope, state: "started" })
    } catch (cause) {
      if (!controller.signal.aborted) setResult({ scope, state: "error", message: summaryError(cause, turnID) })
    } finally {
      if (request.current === controller) request.current = null
    }
  }

  return { download, cancel, result: result?.scope === scope ? result : undefined }
}

function ReviewSummaryStatus({ result }: { result?: SummaryResult }) {
  const failed = result?.state === "error"
  const message = failed ? result.message : result?.state === "started" ? "Review summary download started." : ""
  return <p role="status" aria-atomic="true" className={message ? failed ? "field-error" : "connection-note" : "sr-only"}>
    {message}
  </p>
}

export function WorkReviewHeader({ token, conversation, turns, selectedTurnID, revision, selection, actions, error }:
  WorkOrderReviewSource & { revision: number; selection: ReviewSelection | null; actions: ReactNode; error: ReactNode }) {
  const [choice, setChoice] = useState({ defaultTurnID: selectedTurnID, turnID: selectedTurnID ?? "" })
  if (choice.defaultTurnID !== selectedTurnID) setChoice({ defaultTurnID: selectedTurnID, turnID: selectedTurnID ?? "" })
  const { turnID } = choice
  const summary = useReviewSummary({ token, conversation, revision, selection, turnID })
  const downloading = summary.result?.state === "pending"

  function changeTurn(next: string) {
    if (next === turnID) return
    summary.cancel()
    setChoice({ defaultTurnID: selectedTurnID, turnID: next })
  }

  return <>
    <div className="work-actions">
      {actions}
      {selection && <Button size="sm" variant="outline" isPending={downloading} onPress={summary.download}>
        {downloading ? "Preparing summary…" : "Download review summary"}
      </Button>}
    </div>
    <ReviewSummaryStatus result={summary.result} />
    {error}
    <WorkOrderReview key={selectedTurnID} token={token} conversation={conversation} turns={turns} turnID={turnID} revision={revision}
      summaryAvailable={Boolean(selection)} onTurnChange={changeTurn} />
  </>
}
