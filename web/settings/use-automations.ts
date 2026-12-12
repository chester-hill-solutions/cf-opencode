import type { AutomationWebhook } from "../../src/workspace-automation"
import { readHook } from "./webhook-data"
import { useRef, useState } from "react"
import type { AgentRef } from "../../src/tenancy"
import { ApiError } from "../shared/api"
import { parseConversations } from "../workspace/data"
import { automationPath, readAutomation, runAutomation, saveAutomation } from "../workspace/work-data"
import { reasonText, settings, scheduleUpdate } from "../workspace/automation-settings"
import { agentApi } from "./agent-api"
import { accessDenied, agentConversation, completeSchedule, loadSchedules, validStatus, type Schedule, type ScheduleIndex } from "./automation-data"

type Action = "webhook" | "list" | "edit" | "sources" | "lookup" | "toggle" | "remove" | "run"
type Panel = { kind: "webhook"; item: Schedule; hook: AutomationWebhook | null; scope: string } | { kind: "lookup"; keys: string[] } | { kind: "edit" | "remove"; item: Schedule }

function problem(action: Action, cause: unknown) {
  if (accessDenied(cause)) return "Check your active agent and sign in again to manage automations."
  if (cause instanceof ApiError && cause.status === 409) return action === "remove"
    ? "This schedule changed or still has work in progress. Cancel and refresh before trying again."
    : "This schedule may have changed. Refresh automations and review the saved task."
  if (action === "webhook") return "Couldn’t load the webhook. Retry or refresh automations."
  if (action === "edit") return "Couldn’t load the schedule. Refresh automations and try again."
  if (action === "list") return "Couldn’t load automations. Refresh to try again."
  if (action === "lookup") return "Use a persistent conversation key from this agent’s Work history."
  if (action === "run") return "Couldn’t confirm the run. Retry Run now on this schedule to check the same request."
  return "Couldn’t confirm the change. Refresh automations to check the saved schedule."
}

function useAutomationView(onDirtyChange: (value: boolean) => void) {
  const [index, setIndex] = useState<ScheduleIndex>()
  const [panel, setPanel] = useState<Panel>()
  const [action, setAction] = useState<Action>()
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const active = useRef(false)
  function open(next?: Panel) {
    setError("")
    setNotice("")
    setPanel(next)
    onDirtyChange(!!next)
  }

  async function perform(kind: Action, task: () => Promise<void>) {
    if (active.current) return
    active.current = true
    setAction(kind)
    setNotice("")
    setError("")
    try { await task() } catch (cause) {
      if (accessDenied(cause) || kind === "list") { open(); setIndex(undefined) }
      setError(problem(kind, cause))
    } finally { setAction(undefined); active.current = false }
  }

  function replace(item: Schedule, message: string) {
    setIndex(previous => {
      const items = previous?.items.filter(row => row.conversation !== item.conversation) ?? []
      return { items: item.status.rule ? [item, ...items] : items, partial: previous?.partial ?? true, legacy: previous?.legacy ?? true }
    })
    open()
    setNotice(message)
  }

  return { index, panel, error, action, notice, open, perform, replace, setIndex, setError }
}

export function useAutomations(agent: AgentRef, scope: string, onDirtyChange: (value: boolean) => void) {
  const attempts = useRef(new Map<string, string>())

  const { open, perform, replace, setIndex, setError, ...view } = useAutomationView(onDirtyChange)
  const refresh = () => perform("list", async () => { setIndex(await loadSchedules(agent, scope)) })

  const chooseSource = () => perform("sources", async () => {
    try {
      const data = await agentApi<unknown>("/api/conversations", { signal: AbortSignal.timeout(15_000) })
      open({ kind: "lookup", keys: parseConversations(data, agent).map(item => item.key) })
    } catch (cause) {
      if (accessDenied(cause)) throw cause
      open({ kind: "lookup", keys: [] })
      setError("Couldn’t load conversations. You can still paste an exact conversation key.")
    }
  })

  const lookup = (conversation: string) => perform("lookup", async () => {
    if (!agentConversation(conversation, agent)) throw new Error()
    const status = await readAutomation("", conversation, AbortSignal.timeout(15_000))
    if (!validStatus(status) || !status.scope) throw new Error()
    if (status.rule) return replace({ conversation, status }, "Found an existing schedule. Review it before editing.")
    open({ kind: "edit", item: { conversation, status } })
  })

  const edit = (item: Schedule) => perform("edit", async () => {
    open({ kind: "edit", item: await completeSchedule(item, scope) })
  })

  const webhook = (item: Schedule) => perform("webhook", async () => {
    const current = await completeSchedule(item, scope)
    const hook = await readHook(current, scope)
    setIndex(index => index && { ...index, items: index.items.map(row => row.conversation === current.conversation ? current : row) })
    open({ kind: "webhook", item: current, hook, scope })
  })

  const toggle = (item: Schedule) => perform("toggle", async () => {
    const { conversation, status } = await completeSchedule(item, scope)
    const { rule, scope: workspace, slackDelivery, slackDestination } = status
    if (!rule || !workspace) return
    const input = { draft: settings(rule), ruleID: rule.ruleID, revision: rule.revision, scope: workspace }
    const next = await saveAutomation("", conversation, scheduleUpdate(input, !rule.enabled, slackDelivery, slackDestination?.url))
    if (!validStatus(next) || !next.rule) throw new Error()
    replace({ conversation, status: next }, next.rule.enabled ? "Automation resumed." : "Automation paused.")
  })

  const run = ({ conversation, status }: Schedule) => perform("run", async () => {
    if (!status.rule) return
    const id = JSON.stringify([conversation, status.rule.ruleID, status.rule.revision])
    const requestID = attempts.current.get(id) ?? crypto.randomUUID()
    attempts.current.set(id, requestID)
    const { run } = await runAutomation("", conversation, requestID, status.rule)
    if (!run?.runID) throw new Error()
    attempts.current.delete(id)
    replace({ conversation, status: { ...status, runs: [run] } },
      run.status === "queued" ? "Run accepted. Follow progress in Work." : reasonText(run))
  })

  const remove = ({ conversation, status }: Schedule) => perform("remove", async () => {
    if (!status.rule) return
    const body = { expectedRuleID: status.rule.ruleID, expectedRevision: status.rule.revision }
    const result = await agentApi<{ ok: true }>(automationPath(conversation), { method: "DELETE", body })
    if (!result.ok) throw new Error()
    replace({ conversation, status: { ...status, rule: null } }, "Automation and run list removed. Work history is unchanged.")
  })

  return { ...view, webhook, refresh, open, chooseSource, lookup, replace, edit, toggle, run, remove }
}

export type Automations = ReturnType<typeof useAutomations>
