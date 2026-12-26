import { useRef, useState } from "react"
import { Bookmark } from "lucide-react"
import { Button, Dialog, DialogDescription, DialogHeader, DialogTitle, Field, FieldLabel, Input } from "@aboiteau/ui"
import { objectiveID, objectiveRevisionLimit } from "../../src/objective-record"
import { objectiveLink } from "../../src/objective-link"
import type { AgentRef } from "../../src/tenancy"
import { activeAgent, type BrowserAgent } from "../shared/agent-scope"
import { useSession } from "../shared/session"
import { writeGoal } from "./goal-data"
import { closesReview, reservation } from "./goal-response"
import { GoalFields, LinkRow, SavedGoal } from "./goal-view"
import { useGoal, type GoalEditor } from "./use-goal"
import { GoalResponse, focusBody } from "./goal-response-view"

function Resume({ editor }: { editor: GoalEditor }) {
  const [id, setID] = useState("")
  const [problem, setProblem] = useState(false)
  function submit() {
    const parsed = objectiveID.safeParse(id.trim())
    setProblem(!parsed.success)
    if (parsed.success) void editor.load(parsed.data)
  }
  return <form className="objective-card goal-fields" onSubmit={event => { event.preventDefault(); submit() }}>
    <Field>
      <FieldLabel htmlFor="resume-goal">Goal ID</FieldLabel>
      <Input id="resume-goal" autoComplete="off" value={id} required placeholder="Paste the saved ID" maxLength={128}
        onChange={event => { setID(event.target.value); setProblem(false) }} aria-invalid={problem} />
    </Field>
    {problem && <p role="alert">Enter a valid goal ID.</p>}
    <Button type="submit" variant="outline" isDisabled={!!editor.pending}>Resume goal</Button>
  </form>
}

function DraftActions({ editor }: { editor: GoalEditor }) {
  const { view: { form, saved, retry }, discard, compare, load } = editor
  const latest = saved?.current.revision ?? 0
  return <>
    <Button variant="outline" onPress={discard}>Discard draft</Button>
    {retry ? <Button onPress={() => void load(retry)}>Check saved version</Button>
      : form?.revision === latest ? <Button key="save" type="submit" form="goal-plan">Save goal</Button>
      : <Button key="review" type="button" onPress={compare} isDisabled={latest >= objectiveRevisionLimit}>Review draft against latest</Button>}
  </>
}

function Actions({ editor }: { editor: GoalEditor }) {
  const { view: { form, saved, retry }, pending, edit, load } = editor
  if (pending) return <p role="status">{{ read: "Checking saved goal…", write: "Saving goal…",
    dispatch: "Requesting one response…", result: "Verifying response…", review: "Recording decision…", settle: "Reconciling cost…" }[pending]}</p>
  if (editor.view.confirming || editor.view.reply) return <>
    {editor.view.confirming && <p className="objective-note">Confirm the ${reservation} USD reservation at the end of the order.</p>}
    <Button variant="outline" onPress={() => {
      if (editor.canLeave()) editor.discard()
    }}>Back to goal</Button>
  </>
  if (form) return <DraftActions editor={editor} />
  if (retry) return <Button onPress={() => void load(retry)}>{saved ? "Refresh goal" : "Try again"}</Button>
  if (!saved) return <Button onPress={edit}>New goal</Button>
  return <>
    <Button variant="outline" onPress={() => void load(saved.objectiveID)}>Refresh goal</Button>
    <Button onPress={edit} isDisabled={saved.current.revision >= objectiveRevisionLimit}>Edit goal</Button>
  </>
}

function DraftEditor({ editor }: { editor: GoalEditor }) {
  const { view: { form, saved, retry }, pending, load, update } = editor
  const [invalid, setInvalid] = useState(false)
  if (!form) return null
  const comparing = (saved?.current.revision ?? 0) !== form.revision
  const save = () => {
    if (retry || comparing) return
    const write = writeGoal(form.draft, form.revision)
    setInvalid(!write)
    if (write) void load(form.id, write)
  }
  return <form id="goal-plan" className="goal-fields" onSubmit={event => { event.preventDefault(); save() }}>
      <h3 tabIndex={-1} ref={focusBody}>{saved ? "Your draft" : "New goal"}</h3>
      <p className="objective-note">Use only details you want saved. Keep passwords, tokens and private links out of this plan.</p>
      {closesReview(saved) && <p className="objective-warning">
        Saving a new revision closes review of the original response. You can still read it, but can’t request another.
      </p>}
      <GoalFields draft={form.draft} disabled={!!pending || comparing || !!retry}
        update={next => { setInvalid(false); update(next) }} />
      {invalid && <p role="alert" className="objective-warning" ref={focusBody} tabIndex={-1}>
        Complete all required fields, remove duplicate or empty questions and keep the plan under 32 KiB.
      </p>}
      {!saved && <>
        <p className="objective-note">Keep this ID or copy the link to find this goal later. It will open after your first save.</p>
        <LinkRow id={form.id} />
      </>}
    </form>
}

function Current({ editor }: { editor: GoalEditor }) {
  const { view: { form, saved, stale }, pending } = editor
  if (form && (!saved || saved.current.revision === form.revision)) return null
  if (saved) return <>
    <SavedGoal goal={saved} stale={!!stale} />
    {saved.current.revision === objectiveRevisionLimit && <p>{objectiveRevisionLimit} revisions saved. You can still read this goal but can’t add another revision.</p>}
  </>
  if (pending) return null
  return <>
    <p>Save a plan here or reopen it with its ID. Use the same account, workspace and agent to see it on another device.</p>
    <Resume editor={editor} />
  </>
}

function Content({ editor, agent }: { editor: GoalEditor; agent?: BrowserAgent }) {
  const { view: { form, saved, problem, notice } } = editor
  return <div className="objective-body goal-fields" key={form?.id ?? saved?.current.revision ?? "start"}>
    {problem && <p key={problem} role="alert" ref={focusBody} tabIndex={-1} className="objective-warning">{problem}</p>}
    {notice && <p role="status" tabIndex={-1} ref={focusBody}>{notice}</p>}
    <GoalResponse editor={editor} agent={agent} />
    {!editor.view.confirming && !editor.view.reply && <Current editor={editor} />}
    <DraftEditor editor={editor} />
  </div>
}

function GoalDialog({ agent, initial, close }: { agent: AgentRef; initial?: string | null; close(): void }) {
  const editor = useGoal(agent, initial)
  const session = useSession()
  const current = session.status === "signed-in" ? activeAgent(session.session) : undefined
  const writing = editor.pending && ["write", "dispatch", "review", "settle"].includes(editor.pending)
  function dismiss() {
    if (writing || !editor.canLeave()) return
    if (!editor.view.form || window.confirm("Discard this unsaved goal draft?")) close()
  }
  return <Dialog className="objective-panel" isOpen onOpenChange={open => { if (!open) dismiss() }}
    showCloseButton={!writing} isDismissable={!editor.pending}>
    <DialogHeader>
      <DialogTitle>Saved goal</DialogTitle>
      <DialogDescription>Private plan · {current?.name || "This agent"}. Saving starts no work and authorizes no spending.</DialogDescription>
    </DialogHeader>
    <Content editor={editor} agent={current} />
    <div className="objective-footer"><Actions editor={editor} /></div>
  </Dialog>
}

export function GoalLauncher({ agent }: { agent: AgentRef }) {
  const [initial, setInitial] = useState(() => objectiveLink(window.location.search))
  const [open, setOpen] = useState(initial !== undefined)
  const trigger = useRef<HTMLButtonElement>(null)
  function close() {
    setOpen(false)
    const url = new URL(window.location.href)
    if (url.searchParams.has("objective")) {
      url.searchParams.delete("objective")
      window.history.replaceState(window.history.state, "", url)
    }
    setInitial(undefined)
    requestAnimationFrame(() => trigger.current?.focus())
  }
  return <>
    <Button ref={trigger} variant="outline" type="button" onPress={() => setOpen(true)}>
      <Bookmark size={16} aria-hidden="true" />Saved goal
    </Button>
    {open && <GoalDialog agent={agent} initial={initial} close={close} />}
  </>
}
