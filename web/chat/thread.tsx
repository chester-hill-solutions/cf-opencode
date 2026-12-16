import { useEffect, useRef, useState, type ReactNode } from "react"
import {
  Alert, AlertDescription, Bubble, Button, Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle,
  LinkButton, Logo, Message, MessageScroller, Spinner, Status, Typography, type MessageScrollerHandle,
} from "@aboiteau/ui"
import { workProgressLabel } from "../../src/work-progress"
import { useChatQuestions } from "./questions"
import { WorkComposer } from "../workspace/work-composer"
import { dateTime, readTurn, type ListedTurn } from "../workspace/work-data"
import { useWork } from "../workspace/work-panel"
import type { WorkSubmission } from "../workspace/work-submissions"
import { WorkTurnControls, type TurnControlContext } from "../workspace/work-turn-controls"
import { useWorkReply } from "../workspace/work-turn-reply"
import { turnNotice } from "../workspace/work-turns"
import { ChatMessage } from "./message"

interface ThreadProps {
  conversation: string
  name: string
  scope: string | null
  fresh: boolean
  locked: boolean
  submission?: WorkSubmission
  onSubmissions(entries: WorkSubmission[]): void
  onAccepted(): void
  onDirty(value: boolean): void
  remember(text: string): void
}

function Prompt({ conversation, id, title, sent }: {
  conversation: string; id: string; title?(value: string): void; sent?: string
}) {
  const [result, setResult] = useState<string | null | undefined>(sent)
  const [revision, retry] = useState(0)
  /**
   * @effect Resolve an explicitly retained goal for the visible turn.
   * @effect-deps conversation, id, title, revision, sent
   * @effect-side-effects Abort the turn read when the message leaves view.
   * @effect-why-not-loader The user can reveal older messages within a conversation.
   */
  useEffect(() => {
    if (sent) return
    const controller = new AbortController()
    readTurn("", conversation, id, controller.signal).then(({ turn }) => {
      if (controller.signal.aborted || turn.id !== id) return
      const goal = turn.workOrder?.goal
      if (goal) title?.(goal)
      setResult(goal ?? "")
    }).catch(() => {
      if (!controller.signal.aborted) setResult(null)
    })
    return () => controller.abort()
  }, [conversation, id, title, revision, sent])
  if (result === undefined) return <Loading text="Loading message…" />
  if (result === null) return <Button variant="ghost" size="xs" onPress={() => retry(value => value + 1)}>Load message</Button>
  if (!result) return <p className="chat-muted">Original message not retained.</p>
  return (
    <Message author="You" align="end">
      <Bubble variant="muted" align="end" className="chat-user">{result}</Bubble>
    </Message>
  )
}

function Loading({ text }: { text: string }) {
  return <Status tone="busy" role="status"><Spinner aria-hidden="true" />{text}</Status>
}

function uncertainOutput(reason: ListedTurn["failureReason"]) {
  return reason === "operator_abandoned" || reason === "session_missing" || reason === "quota_stopped"
}

function EmptyReply({ replay, settling, failureReason }: { replay: string; settling: boolean; failureReason: ListedTurn["failureReason"] }) {
  if (settling) return <p className="chat-muted">No reply is available while settlement is pending.</p>
  if (uncertainOutput(failureReason) && replay !== "none") return <p className="chat-muted">No reply is currently retained.</p>
  return <p className="chat-muted">{replay === "expired" ? "This reply is no longer retained." : "No reply was recorded."}</p>
}

// The first live snapshot often has no text. Keep its status row until the stream
// delivers content so the scroller doesn't clamp to a transient shorter transcript.
function waitingForReply(reply: ReturnType<typeof useWorkReply>["reply"], live: boolean, error: string, reconnecting: boolean) {
  return !error && !reconnecting && (!reply || live && !reply.available)
}

function Reply({ turn, conversation, settling, failureReason }: {
  turn: ListedTurn; conversation: string; settling: boolean; failureReason: ListedTurn["failureReason"]
}) {
  const [revision, reload] = useState(0)
  const live = ["running", "accepted", "dispatched"].includes(turn.state)
  const { reply, error, reconnecting } = useWorkReply({ token: "", conversation, turnID: turn.id }, live, revision, failureReason)
  return <>
    {reply?.available && <ChatMessage text={reply.reply} live={live} />}
    {reconnecting && <Loading text="Reconnecting to the reply…" />}
    {error && <Alert variant="destructive" role="alert"><AlertDescription>Couldn’t refresh this reply. <Button variant="outline" size="xs"
      onPress={() => reload(current => current + 1)}>Retry reply</Button></AlertDescription></Alert>}
    {waitingForReply(reply, live, error, reconnecting) && <Loading text={live ? "Waiting for reply…" : "Loading reply…"} />}
    {reply && !reply.available && !live && <EmptyReply replay={reply.replay} settling={settling} failureReason={failureReason} />}
  </>
}

function progressDetail(turn: ListedTurn, { failureReason, notice }: ReturnType<typeof turnNotice>) {
  if (!uncertainOutput(failureReason)) return ""
  const held = failureReason !== "operator_abandoned" && turn.accounting.state === "held"
  return ". " + notice + (held ? " Usage hold active" : "")
}

function Exchange({ turn, context, name, title, sent, questions }: {
  questions?: ReactNode
  turn: ListedTurn; context: TurnControlContext; name: string; title?(value: string): void; sent?: string
}) {
  const progress = context.work.lastProgress
  const label = progress?.turnID === turn.id ? progress.kind : turn.state
  const failure = turnNotice(turn)
  return (
    <div className="chat-exchange">
      <Prompt conversation={context.conversation} id={turn.id} title={title} sent={sent} />
      <Message author={name} avatar={<Logo />} timestamp={<time dateTime={turn.acceptedAt}>{dateTime(turn.acceptedAt)}</time>}
        footer={dockedTurn(context.work)?.id !== turn.id && <WorkTurnControls turn={turn} context={context} />}>
        {label !== "completed" && <Status className="chat-progress" role="status">
          {workProgressLabel[label]}{progressDetail(turn, failure)}
          {turn.queuePosition !== null && " · Position " + turn.queuePosition}
        </Status>}
        {turn.state !== "queued" && <Reply turn={turn} conversation={context.conversation}
          settling={label === "failed_unsettled"} failureReason={failure.failureReason} />}
      </Message>
      {questions}
    </div>
  )
}

function Welcome({ name }: { name: string }) {
  return (
    <Empty className="chat-welcome">
      <EmptyHeader className="max-w-xl">
        <EmptyMedia><Logo /></EmptyMedia>
        <EmptyTitle><Typography as="h1" variant="title">What would you like to build?</Typography></EmptyTitle>
        <EmptyDescription className="max-w-md">Ask {name} to explore a problem, write code or check a change. This agent can use tools and incur provider charges.</EmptyDescription>
      </EmptyHeader>
      <LinkButton href="/settings/#providers" variant="link">Model and provider settings →</LinkButton>
    </Empty>
  )
}

const recent = 4
const turnKey = (turn: ListedTurn) => turn.id
function ThreadBody({ context, name, sent, remember, viewport, questions }: {
  questions: ReactNode
  context: TurnControlContext; name: string; sent: Record<string, string>; remember(text: string): void
  viewport: React.RefObject<MessageScrollerHandle | null>
}) {
  const [count, show] = useState(recent)
  const { turns, activeTurnID } = context.work
  const visible = turns.filter((turn, index) => index < count || activeTurnID === turn.id).reverse()
  const first = turns.at(-1)?.id
  return (
    <MessageScroller ref={viewport} items={visible} label="Messages" getKey={turnKey}
      hasOlder={turns.length > visible.length} onLoadOlder={() => show(current => current + recent)}
      viewportClassName="chat-viewport" className="rounded-none border-0 bg-transparent"
      renderMessage={turn => <Exchange turn={turn} context={context} name={name}
        questions={turn.id === activeTurnID && questions} sent={sent[turn.id]} title={turn.id === first ? remember : undefined} />} />
  )
}

// Keep the stop acknowledgement and keyboard focus in the same place through settlement.
function dockedTurn(work: TurnControlContext["work"]) {
  if (work.slackConnected) return
  if (work.activeTurnID) return work.turns.find(item => item.id === work.activeTurnID)
  const latest = work.turns[0]
  return latest?.cancellation.requested ? latest : undefined
}

function ActiveControls({ context }: { context: TurnControlContext | null }) {
  const turn = context && dockedTurn(context.work)
  return turn && context ? <WorkTurnControls key={turn.id} turn={turn} context={context} /> : null
}

function turnContext(snapshot: ReturnType<typeof useWork>["snapshot"], props: ThreadProps,
  onRefresh: () => number, prompt: React.RefObject<HTMLTextAreaElement | null>) {
  const { conversation, submission } = props
  const recoverInWork = submission?.kind === "pending" && !submission.chat
  const onResume = recoverInWork ? undefined : () => prompt.current?.focus()
  return snapshot && { work: snapshot.work, token: "", conversation, readRevision: snapshot.revision, onRefresh, onResume }
}

function hasMessages(work: TurnControlContext["work"] | undefined) {
  return !!work?.turns.length
}

function canCompose(props: ThreadProps, context: TurnControlContext | null, error: string) {
  return !!props.scope && !error && (props.fresh || !!context)
}

function ActivityRows({ turns }: { turns: ListedTurn[] }) {
  if (!turns.length) return <p>No recent turns are visible. Your request may already be running.</p>
  return (
    <ul className="grid gap-2">
      {turns.map(turn => <li key={turn.id}>
        <Status>{turn.state}</Status> {dateTime(turn.acceptedAt)} · {turn.id}
      </li>)}
    </ul>
  )
}

function RecentActivity({ conversation, back }: { conversation: string; back(): void }) {
  const { snapshot, error, denied, refresh } = useWork("", conversation)
  const heading = useRef<HTMLHeadingElement>(null)
  const ready = Boolean(snapshot || error)
  /**
   * @effect Focus the read-only activity heading on lookup and access changes.
   * @effect-deps ready, denied
   * @effect-side-effects Move focus within the selected conversation.
   * @effect-why-not-loader The user requested this view from the composer.
   */
  useEffect(() => { if (ready) heading.current?.focus() }, [ready, denied])
  const turns = snapshot?.work.turns
  return (
    <section className="chat-start" aria-labelledby="chat-recent-turns">
      <div className="grid gap-3 p-4">
        <h2 ref={heading} id="chat-recent-turns" tabIndex={-1}>Recent turns</h2>
        {!ready && <Loading text="Reading recent activity…" />}
        {error && <p role="alert">{denied ? "Access to this conversation changed. Recheck access before returning."
          : "Recent activity is unavailable. Check your connection."}</p>}
        {turns && <ActivityRows turns={turns} />}
        {ready && <Button type="button" variant="outline" onPress={denied ? refresh : back}>
          {denied ? "Recheck access" : "Back to message"}
        </Button>}
      </div>
    </section>
  )
}

export function ChatThread(props: ThreadProps) {
  const { conversation, name, fresh, locked, scope } = props
  const [viewing, setViewing] = useState(false)
  const { snapshot, error, refresh } = useWork("", conversation, !fresh)
  const prompt = useRef<HTMLTextAreaElement>(null)
  const [sent, setSent] = useState<Record<string, string>>({})
  const viewport = useRef<MessageScrollerHandle>(null)
  const work = snapshot?.work
  const context = turnContext(snapshot, props, refresh, prompt)
  const questions = useChatQuestions(context, Boolean(error))
  function back() {
    setViewing(false)
    requestAnimationFrame(() => prompt.current?.focus())
  }
  function accepted(turnID: string, text: string) {
    viewport.current?.scrollToLatest()
    if (!hasMessages(work)) props.remember(text)
    setSent(current => ({ ...current, [turnID]: text }))
    props.onAccepted()
    refresh()
    prompt.current?.focus()
  }
  return (
    <div className="chat-thread" inert={locked}>
      {viewing ? <RecentActivity conversation={conversation} back={back} /> : context && hasMessages(context.work) ? <ThreadBody context={context} name={name} sent={sent}
        remember={props.remember} viewport={viewport} questions={questions.inline} />
        : <div className="chat-start"><ThreadStart name={name} ready={fresh || !!work} error={error} /></div>}
      <div className="chat-dock" hidden={viewing}>
        {error && <Alert variant="destructive" role="alert"><AlertDescription className="chat-attention">Conversation status unavailable. {error}{" "}
          <Button type="button" size="sm" variant="outline" onPress={refresh}>Reconnect</Button></AlertDescription></Alert>}
        {questions.attention}
        {work?.slackConnected ? <p>Continue this conversation in Slack.</p> : (
          <WorkComposer onActivity={() => setViewing(true)} token="" conversation={conversation} scope={scope} promptRef={prompt} submission={props.submission}
            onSubmissions={props.onSubmissions} onAccepted={accepted} bindingSaving={!canCompose(props, context, error)}
            chat={{ queued: !!work?.activeTurnID, onDirty: props.onDirty, controls: <ActiveControls context={context} /> }} />
        )}
      </div>
    </div>
  )
}

function ThreadStart({ name, ready, error }: { name: string; ready: boolean; error: string }) {
  if (error) return null
  if (!ready) return <Loading text="Loading messages…" />
  return <Welcome name={name} />
}
