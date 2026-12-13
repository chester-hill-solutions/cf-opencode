import { useEffect, useRef, useState } from "react"
import { objectiveID, type ObjectiveWrite } from "../../src/objective-record"
import type { AgentRef } from "../../src/tenancy"
import { api, ApiError } from "../shared/api"
import { readGoal, makeDraft, sameIntent, writeGoal, type Draft, type Goal } from "./goal-data"
import { runAction, type GoalAction, type ReviewDraft } from "./goal-response"

function rememberAddress(id: string) {
  const url = new URL(window.location.href)
  url.searchParams.delete("objective")
  if (url.search || url.hash) return
  url.searchParams.set("objective", id)
  window.history.replaceState(window.history.state, "", url)
}

async function goalRequest(agent: AgentRef, id: string, signal: AbortSignal, write?: ObjectiveWrite) {
  const path = "/api/objectives/" + objectiveID.parse(id)
  const value = await api<unknown>("", path, {
    ...(write ? { method: "PUT", body: write } : {}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  })
  return readGoal(value, id, agent)
}

type Form = { id: string; revision: number; draft: Draft }
type Screen = {
  saved?: Goal; form?: Form; stale?: boolean; notice?: string; problem?: string; retry?: string
  confirming?: boolean; reply?: string; review?: ReviewDraft
}
type Pending = "read" | "write" | GoalAction["type"]

function actionFailure(saved: Goal, action: GoalAction, cause: unknown): Screen {
  if (cause instanceof ApiError && [401, 403, 404].includes(cause.status)) return failure({}, saved.objectiveID, cause, false)
  if (cause instanceof ApiError && cause.status === 429 && action.type === "dispatch") {
    return { saved, stale: true, retry: saved.objectiveID, problem: "Request or daily budget limit reached. Refresh before trying again." }
  }
  const problem = {
    dispatch: "Request unconfirmed. Check the current goal before taking any further action.",
    result: "Couldn’t verify this response. Refresh to check the current result.",
    settle: "Settlement unconfirmed. Refresh to check the current cost.",
    review: "Decision unconfirmed. Check the current goal before reviewing again.",
  }[action.type]
  return { saved, stale: true, retry: saved.objectiveID, problem }
}

function failure(previous: Screen, id: string, cause: unknown, saving: boolean): Screen {
  const status = cause instanceof ApiError ? cause.status : 0
  if (status === 401 || status === 403) return { problem: "Access changed. Sign in again or check your selected agent." }
  if (status === 404 || status === 409) return missingOrChanged(previous, id, status)
  if (status === 413 || status === 422) return { ...previous, problem: "Check the fields and shorten the plan before saving." }
  return { ...previous, retry: id, stale: !!previous.saved, problem: saving
    ? "Save unconfirmed. Check the saved version before trying again."
    : "Couldn’t refresh this goal. Previously displayed information may be out of date." }
}

function missingOrChanged(previous: Screen, id: string, status: number): Screen {
  if (previous.form?.revision === 0) return { form: previous.form, problem: status === 404
    ? "No saved version found. You can try saving this draft again."
    : "Couldn’t create another goal. Check the account limit or resume an existing goal." }
  if (status === 409) return {
    ...previous, stale: true, retry: id, problem: "Another revision was saved. Compare the latest version before editing further.",
  }
  return { problem: "Goal unavailable. Check the ID, account and active agent." }
}

function confirmed(previous: Screen, saved: Goal, write?: ObjectiveWrite): Screen {
  const { form } = previous
  if (!form) return { saved, notice: previous.retry ? "Status refreshed." : undefined }
  if (sameIntent(saved.current, write ?? writeFrom(form))) return { saved, notice: "Goal saved." }
  if (form.revision === saved.current.revision) return { saved, form, notice: "The last save wasn’t recorded. Your draft is still here." }
  return { saved, form, problem: "Your draft differs from the latest revision. Review both before continuing." }
}

function writeFrom({ draft, revision }: Form) {
  const value = writeGoal(draft, revision)
  if (!value) throw new Error("Invalid draft")
  return value
}

export function useGoal(agent: AgentRef, initial?: string | null) {
  const [view, setView] = useState<Screen>(initial === null ? { problem: "Invalid goal link. Enter a single goal ID." } : {})
  const [pending, setPending] = useState<Pending | null>(initial ? "read" : null)
  const request = useRef<AbortController | null>(null)
  const { tenantID, agentID } = agent

  /**
   * @effect Open one user-selected goal in the verified session.
   * @effect-deps initial, tenantID, agentID
   * @effect-side-effects Cancel late replies on close, sign-out and scope changes.
   * @effect-why-not-loader Work resolves its active agent and session in the browser.
   */
  useEffect(() => {
    if (initial) {
      const controller = new AbortController()
      request.current = controller
      void goalRequest({ tenantID, agentID }, initial, controller.signal).then(saved => {
        if (!controller.signal.aborted) setView({ saved })
      }, cause => {
        if (!controller.signal.aborted) setView(failure({}, initial, cause, false))
      }).finally(() => {
        if (request.current === controller) {
          request.current = null
          setPending(null)
        }
      })
    }
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [initial, tenantID, agentID])

  async function perform(kind: Pending, task: (signal: AbortSignal) => Promise<Screen>, failed: (cause: unknown) => Screen) {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setPending(kind)
    try {
      const next = await task(controller.signal)
      if (!controller.signal.aborted) setView(next)
    } catch (cause) {
      if (!controller.signal.aborted) setView(failed(cause))
    } finally {
      if (request.current === controller) {
        request.current = null
        setPending(null)
      }
    }
  }

  function load(id: string, write?: ObjectiveWrite) {
    return perform(write ? "write" : "read", async signal => {
      rememberAddress(id)
      const saved = await goalRequest(agent, id, signal, write)
      if (view.saved && saved.current.revision < view.saved.current.revision) throw new Error("Older revision")
      return confirmed(view, saved, write)
    }, cause => failure(view, id, cause, !!write))
  }

  function act(action: GoalAction) {
    const { saved, stale, form, confirming, reply } = view
    if (!saved || stale || form) return
    if (action.type === "dispatch" && !confirming) return
    if (action.type === "review" && !reply) return
    void perform(action.type, signal => runAction(saved, action, signal), cause => actionFailure(saved, action, cause))
  }

  const edit = () => {
    const { saved } = view
    setView({ saved, form: { id: saved?.objectiveID ?? crypto.randomUUID(), revision: saved?.current.revision ?? 0, draft: makeDraft(saved?.current) } })
  }
  const update = (draft: Draft) => {
    if (view.form && !view.retry) setView({ ...view, form: { ...view.form, draft }, notice: undefined, problem: undefined })
  }
  const compare = () => {
    if (view.form && view.saved) setView({
      saved: view.saved, form: { ...view.form, revision: view.saved.current.revision },
      notice: "Your draft is ready to review. Saving creates a new revision with these fields.",
    })
  }
  const discard = () => setView(view.stale ? { ...view, form: undefined } : { saved: view.saved })
  const confirm = () => setView({ saved: view.saved, confirming: true })
  const review = (draft: ReviewDraft) => setView({ ...view, review: draft })
  const canLeave = () => !view.review || window.confirm("Discard this unsaved decision?")
  return { view, pending, load, edit, update, compare, discard, confirm, act, review, canLeave }
}
export type GoalEditor = ReturnType<typeof useGoal>
