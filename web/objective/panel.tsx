import { useReducer, useRef } from "react"
import { FileJson } from "lucide-react"
import { Button, Dialog, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@aboiteau/ui"
import { readReceipt, type Snapshot } from "./receipt"
import { Report } from "./report"

type View =
  | { kind: "empty" | "reading" | "invalid" }
  | { kind: "review"; result: Awaited<ReturnType<typeof readReceipt>> }

function transition(current: View, next: View): View {
  return current.kind === "reading" || next.kind === "reading" ? next : current
}

const guidance: Record<Snapshot["state"], string> = {
  ready: "Prepared only. Execution requires the authorized local client.",
  running: "The original client was running when this file was created.",
  stopping: "A stop was requested. Confirm cleanup in the original client.",
  cancelled: "The run was cancelled. No result is available.",
  interrupted: "Outcome unknown. Check the original request before trying again.",
  completed: "Recover the original receipt by ID in the authorized local client.",
  failed: "The local checks failed. No result is available.",
}

function SnapshotHeader({ snapshot }: { snapshot: Snapshot }) {
  return <article className="objective-card">
    <h3>{snapshot.profile === "pilot" ? "Pilot" : "Execution"} snapshot · {snapshot.state}</h3>
    <p>{snapshot.goal}</p>
    {!snapshot.result && <p>{guidance[snapshot.state]}</p>}
    <p className="objective-note">This file records a point in time. Reopen a newer receipt to check for changes.</p>
    {!snapshot.result && <p>Worker progress, revision checks and cost are unknown without a result.</p>}
    <details>
      <summary>Run details</summary>
      <p>Request · <code>{snapshot.id}</code></p>
      <p>Pinned base · <code>{snapshot.baseCommit}</code></p>
      <p>Provider budget · $0.00 USD</p>
      {snapshot.startedAt !== undefined && <p>Started · {new Date(snapshot.startedAt).toLocaleString()}</p>}
      {snapshot.finishedAt !== undefined && <p>Finished · {new Date(snapshot.finishedAt).toLocaleString()}</p>}
    </details>
  </article>
}

function Instructions() {
  return <div className="objective-intro">
    <span className="objective-symbol"><FileJson size={28} aria-hidden="true" /></span>
    <h3>Inspect a JSON file</h3>
    <p>Open a pilot or execution receipt, or a saved status file. It shows what the local run recorded at that time.</p>
    <p className="objective-note">For a plan saved to your account, use <strong>Saved goal</strong> in Work.</p>
    <details>
      <summary>How to create a receipt</summary>
      <p>In a trusted Aboiteau checkout with dependencies installed, run this command and save its JSON output to a new file.</p>
      <code>bun --no-env-file scripts/objective-pilot.ts</code>
      <p>Each invocation starts a new fixed exercise with temporary Git repositories. It does not run a model, submit your own task or publish changes.</p>
    </details>
  </div>
}

function ReviewContents() {
  const file = useRef<HTMLInputElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const [view, setView] = useReducer(transition, { kind: "empty" })
  async function open(selected: File) {
    body.current?.focus()
    body.current?.scrollTo(0, 0)
    setView({ kind: "reading" })
    try {
      const result = await readReceipt(selected)
      setView({ kind: "review", result })
    } catch {
      setView({ kind: "invalid" })
    }
  }
  return <>
    <DialogHeader>
      <DialogTitle>Review local receipt</DialogTitle>
      <DialogDescription>Local file · Read only · Nothing uploaded</DialogDescription>
    </DialogHeader>
    <div className="objective-body" tabIndex={-1} ref={body}>
      {view.kind === "invalid" && <p role="alert" className="objective-warning">Couldn’t open this receipt. Choose an unmodified local objective JSON file up to 64 KiB.</p>}
      {view.kind === "review" ? <>
        {view.result.snapshot && <SnapshotHeader snapshot={view.result.snapshot} />}
        {view.result.review && <Report review={view.result.review} />}
      </> : <Instructions />}
    </div>
    <div className="objective-footer">
      <p className="objective-note">{view.kind === "review"
        ? "This snapshot checks consistency only. It cannot prove origin or authorize work."
        : "Closing clears the review. Keep the original file to reopen it."}</p>
      <input hidden ref={file} type="file" accept="application/json,.json" aria-label="Objective receipt"
        onChange={event => {
          const selected = event.currentTarget.files?.[0]
          event.currentTarget.value = ""
          if (selected) void open(selected)
        }} />
      <Button type="button" onPress={() => file.current?.click()} isDisabled={view.kind === "reading"}>
        <FileJson size={17} aria-hidden="true" />{view.kind === "review" ? "Open another" : "Open JSON receipt"}
      </Button>
      <span className="sr-only" role="status">{view.kind === "review" ? "Receipt opened" : ""}</span>
    </div>
  </>
}

export function ObjectivePanel() {
  return <DialogTrigger>
    <Button variant="outline" type="button"><FileJson size={16} aria-hidden="true" />Review local receipt</Button>
    <Dialog className="objective-panel">
      <ReviewContents />
    </Dialog>
  </DialogTrigger>
}
