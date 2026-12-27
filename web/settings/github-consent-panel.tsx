import { useCallback, useEffect, useReducer, useRef, useState } from "react"
import { Button, Status } from "@aboiteau/ui"
import type { GithubConsentView } from "../../src/agent-credential-consent"
import { githubConsentDecisionPath, githubConsentPath } from "../shared/contracts/agent-credential-consent"
import { ApiError } from "../shared/api"
import { agentApi } from "./agent-api"
import {
  consentActions,
  consentFailureMessage,
  consentStatusLabel,
  consentStatusTone,
  parseGithubConsentList,
  type ConsentAction,
} from "./github-consent"

type Props = { disabled: boolean; name: string; paused?: boolean }

function actionLabel(action: ConsentAction) {
  if (action === "allow") return "Allow once"
  if (action === "deny") return "Deny"
  return "Revoke"
}

function actionNotice(action: ConsentAction) {
  if (action === "allow") return "Approved once. The agent can use one inspection within five minutes or before the connection changes."
  if (action === "deny") return "Denied. The agent must request a new approval."
  return "Access revoked. A check already admitted may still finish."
}

type RowControlProps = {
  item: GithubConsentView
  pending: string | undefined
  blocked: boolean
  paused: boolean
  onDecide: (requestId: string, action: ConsentAction) => void
  onConfirm: (requestId: string | undefined) => void
}

function RowReview({ item, pending, blocked, onDecide, onConfirm }: RowControlProps) {
  return <div role="alertdialog" aria-label={"Revoke approval for " + item.resource}>
    <p>Revoke access for <code>{item.resource}</code>? Pending and unadmitted uses stop immediately.
      An inspection already admitted may still finish and stay visible in history.</p>
    <div className="agent-name-actions">
      <Button size="sm" variant="destructive" pending={pending === item.requestId + ":revoke"}
        pendingLabel="Revoking…" isDisabled={blocked} onPress={() => onDecide(item.requestId, "revoke")}>
        Confirm revoke
      </Button>
      <Button size="sm" variant="ghost" isDisabled={blocked} onPress={() => onConfirm(undefined)}>Keep approval</Button>
    </div>
  </div>
}

function RowActions({ item, pending, blocked, paused, onDecide, onConfirm }: RowControlProps) {
  const actions = consentActions(item, paused)
  return <div className="agent-name-actions">
    {actions.map(action => <Button key={action} size="sm"
      variant={action === "allow" ? "default" : "outline"}
      pending={pending === item.requestId + ":" + action}
      pendingLabel={actionLabel(action) + "…"} isDisabled={blocked}
      aria-label={actionLabel(action) + " for " + item.resource}
      onPress={() => action === "revoke" ? onConfirm(item.requestId) : onDecide(item.requestId, action)}>
      {actionLabel(action)}
    </Button>)}
  </div>
}

function Row({ item, pending, confirmRevoke, blocked, paused, onDecide, onConfirm }: {
  item: GithubConsentView
  pending: string | undefined
  confirmRevoke: string | undefined
  blocked: boolean
  paused: boolean
  onDecide: (requestId: string, action: ConsentAction) => void
  onConfirm: (requestId: string | undefined) => void
}) {
  const controls = { item, pending, blocked, paused, onDecide, onConfirm }
  return <li>
    <div className="agent-name-heading">
      <Status tone={consentStatusTone(item)}>{consentStatusLabel(item)}</Status>
      <strong><code>{item.resource}</code></strong>
    </div>
    <p>
      <span>{item.operation}</span> · revision <code>{item.revision}</code> · requested by <code>{item.actorId}</code>
      {item.decidedBy ? <> · decided by <code>{item.decidedBy}</code></> : null}
      <br />Request <code>{item.requestId}</code> · expires {new Date(item.expiresAt).toLocaleString()}
      {item.receiptId ? <> · receipt <code>{item.receiptId}</code></> : null}
    </p>
    {confirmRevoke === item.requestId ? <RowReview {...controls} /> : <RowActions {...controls} />}
  </li>
}

function PanelBody(props: {
  items: GithubConsentView[] | undefined
  loading: boolean
  pending: string | undefined
  confirmRevoke: string | undefined
  blocked: boolean
  paused: boolean
  notice: string
  error: string
  onDecide: (requestId: string, action: ConsentAction) => void
  onConfirm: (requestId: string | undefined) => void
}) {
  const { items, loading, pending, confirmRevoke, blocked, paused, notice, error, onDecide, onConfirm } = props
  return <>
    {notice && <p role="status" tabIndex={-1}>{notice}</p>}
    {error && <p role="alert" tabIndex={-1}>{error}</p>}
    {loading && !items && <p role="status">Loading approval requests…</p>}
    {items && items.length === 0 && <p role="status">No repository inspection requests yet.</p>}
    {items && items.length > 0 && <ul className="github-consent-list">
      {items.map(item => <Row key={item.requestId} item={item} pending={pending} confirmRevoke={confirmRevoke}
        blocked={blocked} paused={paused} onDecide={onDecide} onConfirm={onConfirm} />)}
    </ul>}
  </>
}

type ApprovalList =
  | { phase: "unavailable" }
  | { phase: "loading" | "failed"; items?: GithubConsentView[] }
  | { phase: "ready"; items: GithubConsentView[] }

type ApprovalEvent =
  | { type: "refresh" }
  | { type: "loaded"; items: GithubConsentView[] }
  | { type: "rejected"; cause: unknown }

function reduceApprovals(list: ApprovalList, event: ApprovalEvent): ApprovalList {
  switch (event.type) {
    case "refresh":
      return list.phase === "ready" ? { phase: "loading", items: list.items } : { phase: "loading" }
    case "loaded":
      return { phase: "ready", items: event.items }
    case "rejected":
      return event.cause instanceof ApiError && event.cause.status === 404
        ? { phase: "unavailable" } : { phase: "failed" }
  }
}

export function GithubConsentPanel({ disabled, name, paused = false }: Props) {
  const [list, dispatch] = useReducer(reduceApprovals, { phase: "loading" })
  const [pending, setPending] = useState<string>()
  const [confirmRevoke, setConfirmRevoke] = useState<string>()
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const lock = useRef(false)

  const load = useCallback(async () => {
    if (lock.current) return
    lock.current = true
    dispatch({ type: "refresh" })
    setError("")
    try {
      const items = parseGithubConsentList(await agentApi<unknown>(githubConsentPath))
      dispatch({ type: "loaded", items })
    } catch (cause) {
      dispatch({ type: "rejected", cause })
    } finally {
      lock.current = false
    }
  }, [])

  /**
   * @effect Load this agent's pending and recent credential approvals once.
   * @effect-deps load
   * @effect-side-effects Read owner-only consent status from the current agent.
   * @effect-why-not-loader The pilot can be disabled server-side, in which case the section stays hidden.
   */
  useEffect(() => { void load() }, [load])

  async function decide(requestId: string, action: ConsentAction) {
    if (lock.current) return
    lock.current = true
    setPending(requestId + ":" + action)
    setError("")
    setNotice("")
    try {
      await agentApi<GithubConsentView>(githubConsentDecisionPath, { body: { requestId, decision: action } })
      setConfirmRevoke(undefined)
      setNotice(actionNotice(action))
      lock.current = false
      await load()
    } catch (cause) {
      setError(consentFailureMessage(cause))
    } finally {
      lock.current = false
      setPending(undefined)
    }
  }

  if (list.phase === "unavailable") return null
  const loading = list.phase === "loading"
  const loadError = list.phase === "failed" ? "Couldn’t load approval requests. Try refreshing." : ""
  const blocked = disabled || loading || Boolean(pending)
  function handleDecide(requestId: string, action: ConsentAction) { void decide(requestId, action) }
  return <div className="agent-name github-consent">
    <h3>Repository inspection approvals</h3>
    <p>Allow <strong>{name}</strong> to inspect one connected repository’s metadata once. Each approval is one use,
      expires automatically and never reveals the GitHub credential. A connection change or disconnect cancels it.</p>
    {paused && <p role="status">GitHub repository inspection is paused by the operator. Review history and revoke
      requests here; new requests, allows and denies are unavailable until the operator resumes.</p>}
    <PanelBody items={list.items} loading={loading} pending={pending} confirmRevoke={confirmRevoke} blocked={blocked}
      paused={paused} notice={notice} error={loadError || error} onDecide={handleDecide} onConfirm={setConfirmRevoke} />
    <div className="agent-name-actions">
      <Button size="sm" variant="ghost" pending={loading} pendingLabel="Refreshing…" isDisabled={disabled || Boolean(pending)}
        onPress={() => void load()}>Refresh approvals</Button>
    </div>
  </div>
}
