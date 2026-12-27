import { useCallback, useState } from "react"
import { Alert, AlertDescription, Button } from "@aboiteau/ui"
import { workTurnPath } from "../shared/contracts/work-turn-link"
import { workAttentionLabel } from "../shared/contracts/work-progress"
import { conversationLink } from "../shared/work-link"
import { questionTurn, WorkQuestions } from "../workspace/work-questions"
import type { TurnControlContext } from "../workspace/work-turn-controls"

type Work = TurnControlContext["work"]

interface AttentionProps {
  work: Work
  conversation: string
  waiting: boolean
}

function workLink({ work, conversation }: AttentionProps) {
  return (work.activeTurnID && workTurnPath(conversation, work.activeTurnID)) || conversationLink(conversation)
}

function statusLabel(work: Work, waiting: boolean) {
  if (work.attention && work.attention !== "approval") return workAttentionLabel[work.attention]
  if (work.settlementBlocked) return workAttentionLabel.settlement
  if (!waiting && (work.pendingApprovals || work.attention)) return workAttentionLabel.approval
  return undefined
}

function Attention(props: AttentionProps) {
  const { work, waiting } = props
  const label = statusLabel(work, waiting)
  if (!label && !waiting) return null
  return (
    <Alert variant="warning"><AlertDescription className="chat-attention">
      {waiting && <Button variant="outline" size="sm" type="button" onPress={() => {
        const heading = document.getElementById("questions-heading")
        heading?.focus()
        heading?.scrollIntoView({ block: "start" })
      }}>View requests</Button>}
      {label && <span role="status">{label}</span>}
      <a href={workLink(props)} target="_blank" rel="noopener noreferrer">Review in Work ↗</a>
    </AlertDescription></Alert>
  )
}

function noticeKey(work: Work | undefined, key: string | undefined) {
  if (key || !work || work.activeTurnID || work.slackConnected) return key
  return JSON.stringify([work.sessionID, work.turns[0]?.id])
}

export function useChatQuestions(context: TurnControlContext | null, disabled: boolean) {
  const work = context?.work
  const turn = questionTurn(work)
  const key = turn?.key
  const [waitingFor, setWaiting] = useState<string>()
  const [notice, setNotice] = useState<{ key?: string; text: string }>()
  const onWaiting = useCallback((waiting: boolean) => setWaiting(waiting ? key : undefined), [key])
  const feedback = notice && notice.key === noticeKey(work, key) && notice.text
  const inline = context && turn && (
    <WorkQuestions key={key} token={context.token} conversation={context.conversation} turnID={turn.id}
      inline={{ onWaiting, expected: context.work.pendingApprovals > 0 }} stale={disabled}
      onNotice={text => setNotice({ key, text })} onRefresh={context.onRefresh} />
  )
  const attention = context && <>
    {feedback && <p className="chat-answer-status" role="status">{feedback}</p>}
    <Attention work={context.work} conversation={context.conversation} waiting={!!key && waitingFor === key} />
  </>
  return { inline, attention }
}
