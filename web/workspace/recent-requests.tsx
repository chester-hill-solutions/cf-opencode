import { useEffect, useRef, useState } from "react"
import { History } from "lucide-react"
import {
  Button, Dialog, DialogDescription, DialogHeader, DialogTitle, DialogTrigger, ScrollArea, Separator, Status,
} from "@aboiteau/ui"
import { localReference, readRequestPage, type PageCursor, type RequestPage } from "./recent-request-data"
import type { WorkSubmission } from "./work-submissions"

type View = RequestPage | null
const failures = {
  denied: "Your access changed. Check your account and agent before refreshing.",
  unavailable: "Recent requests are unavailable. Check your connection and refresh.",
  changed: "The list changed. Refresh to see your latest requests.",
}

export function RequestResults({ view, local }: { view: View; local?: string }) {
  if (!view) return <p role="status">Checking recent requests…</p>
  if (view.kind !== "ready") return <p role="alert">{failures[view.kind]}</p>
  if (!view.rows.length) return <p role="status">No verified requests found in these recent attempts. Your request may still be running.</p>
  return <>
    <p role="status" className="objective-note mb-2">
      Requests {view.offset + 1}–{view.offset + view.rows.length} · Local time
      {view.limited && " · Some older requests may be missing."}
    </p>
    <ol className="grid gap-2" aria-label="Requests, newest first">
      {view.rows.map(({ reference, state, acceptedAt }) => (
        <li className="objective-card" key={reference}>
          <div className="objective-row">
            <Status tone={state === "running" ? "busy" : state === "completed" ? "success" : "neutral"}>
              {state.charAt(0).toUpperCase() + state.slice(1)}
            </Status>
            {local === reference && <strong>Matches this tab’s reference</strong>}
            <time dateTime={acceptedAt}>{new Date(acceptedAt).toLocaleString("en-CA", { dateStyle: "medium", timeStyle: "medium" })}</time>
          </div>
          <div className="objective-note mt-1">Reference <code>{reference}</code></div>
        </li>
      ))}
    </ol>
  </>
}

function useReference(scope: string | null, item?: WorkSubmission) {
  const [result, setResult] = useState<{ item: WorkSubmission; scope: string | null; reference: string }>()
  /**
   * @effect Derive a local hint only for the unresolved request in this scope.
   * @effect-deps scope, item
   * @effect-side-effects Discard a digest when the pending request changes.
   * @effect-why-not-loader This marker only exists in this tab.
   */
  useEffect(() => {
    if (!item) return
    let current = true
    void localReference(scope, item).then(reference => {
      if (current && reference) setResult({ item, scope, reference })
    }).catch(() => undefined)
    return () => { current = false }
  }, [scope, item])
  return result && result.item === item && result.scope === scope ? result.reference : undefined
}

export function LocalRequestReference({ scope, item }: { scope: string | null; item: WorkSubmission }) {
  const local = useReference(scope, item)
  return local ? <> Local reference <code>{local}</code>.</> : null
}

function RequestButtons({ view, load }: { view: View; load(cursor?: PageCursor): Promise<void> }) {
  const page = view?.kind === "ready" ? view : undefined
  return <div className="objective-footer">
    <Button type="button" className="min-h-11 px-2" variant="outline" isDisabled={!view} onPress={() => void load()}>Refresh</Button>
    {page?.newer && <Button type="button" className="min-h-11 px-2" variant="outline"
      aria-label="Newer requests" onPress={() => void load(page.newer)}>Newer</Button>}
    {page?.older && <Button type="button" className="min-h-11 px-2"
      aria-label="Older requests" onPress={() => void load(page.older)}>Older</Button>}
  </div>
}

interface Props {
  conversation?: string
  recovery: { scope: string | null; entries: WorkSubmission[] }
}

export function RecentRequestsButton({ recovery, conversation }: Props) {
  const [view, setView] = useState<View>(null)
  const request = useRef<AbortController | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const selected = recovery.entries.find(entry => entry.conversation === conversation && entry.kind === "pending")
  const local = useReference(recovery.scope, view?.kind === "ready" ? selected : undefined)
  /**
   * @effect Discard reads when the signed-in session or selected agent unmounts.
   * @effect-deps none
   * @effect-side-effects Abort any outstanding read.
   * @effect-why-not-loader Only an explicit dialog action reads request status.
   */
  useEffect(() => () => request.current?.abort(), [])

  async function load(cursor?: PageCursor) {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setView(null)
    body.current?.focus()
    body.current?.scrollTo(0, 0)
    const next = await readRequestPage(controller.signal, cursor)
    if (!controller.signal.aborted) setView(next)
  }

  function toggle(open: boolean) {
    if (open) return void load()
    request.current?.abort()
    setView(null)
  }

  return <DialogTrigger onOpenChange={toggle}>
    <Button variant="outline" type="button"><History size={17} aria-hidden="true" />My recent requests</Button>
    <Dialog className="objective-panel">
      <DialogHeader>
        <DialogTitle>My recent requests</DialogTitle>
        <DialogDescription>Your verified requests for this agent from up to 60 recent attempts in the last 7 days. Older or unverified requests may be missing.</DialogDescription>
      </DialogHeader>
      <ScrollArea className="objective-body" role="region" aria-label="Request status" tabIndex={0} ref={body}>
        {view?.kind === "ready" && recovery.entries.some(entry => entry.kind !== "receipt") && (
          <p className="mb-3">This tab hasn’t received a receipt. Check before sending again.
            {local && <> Local reference <code>{local}</code>.</>}
          </p>
        )}
        <RequestResults view={view} local={local} />
      </ScrollArea>
      <div>
        <Separator />
        <RequestButtons view={view} load={load} />
      </div>
    </Dialog>
  </DialogTrigger>
}
