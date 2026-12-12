import { useSyncExternalStore } from "react"
import type { TeamRole } from "../../src/workspace-team"
import type { BrowserSession } from "./session"

export type BrowserAgent = { tenantID: string; agentID: string; name: string; personal: boolean; slack: boolean; role?: TeamRole; workspaceName?: string }

function workspaceFields(fields: Partial<BrowserAgent>) {
  if (fields.workspaceName !== undefined && typeof fields.workspaceName !== "string") return false
  if (fields.role !== undefined && !["admin", "owner", "member", "legacy"].includes(fields.role)) return false
  return true
}

function isAgent(value: unknown): value is BrowserAgent {
  if (!value || typeof value !== "object") return false
  const fields = value as Partial<BrowserAgent>
  if (!workspaceFields(fields)) return false
  return typeof fields.agentID === "string" && typeof fields.tenantID === "string" &&
    typeof fields.name === "string" && typeof fields.personal === "boolean" && typeof fields.slack === "boolean"
}

export function sessionAgents(value: unknown) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(isAgent)) return null
  return value
}

export function sameBinding(session: BrowserSession, target: Pick<BrowserAgent, "agentID" | "tenantID">) {
  const { binding } = session
  return !!binding && typeof binding === "object" && "agentID" in binding && "tenantID" in binding &&
    binding.agentID === target.agentID && binding.tenantID === target.tenantID
}

export function activeAgent(session: BrowserSession) {
  return session.agents?.find(option => sameBinding(session, option))
}

export function scopeKey(session: BrowserSession) {
  return JSON.stringify([session.user.id, session.session.id, session.agentScope, session.binding, activeAgent(session)?.role])
}

const writes = new Set<() => void>()
let active = 0

function subscribe(notify: () => void) {
  writes.add(notify)
  return () => { writes.delete(notify) }
}

export const hasPendingWrites = () => active > 0

export function usePendingWorkRequests() {
  return useSyncExternalStore(subscribe, hasPendingWrites, () => false)
}

export async function trackWrite<T>(write: () => Promise<T>) {
  active++
  for (const notify of writes) notify()
  try { return await write() } finally {
    active--
    for (const notify of writes) notify()
  }
}

interface Tab extends EventTarget {
  BroadcastChannel?: typeof BroadcastChannel
  document: EventTarget & { visibilityState: string }
  location: { pathname: string }
  history: { replaceState(state: null, title: string, path: string): void }
}

// The shared session client also runs in DOM-free command and test hosts.
const tab = (globalThis as { window?: Tab }).window
const channelName = "aboiteau-session-change"

/** A hint only. No identifiers or credentials travel between tabs. */
export function notifyTabs() {
  if (!tab?.BroadcastChannel) return
  const channel = new tab.BroadcastChannel(channelName)
  channel.postMessage("changed")
  channel.close()
}

export function watchTabs(check: () => void) {
  if (!tab) return
  const { document } = tab
  const channel = tab.BroadcastChannel ? new tab.BroadcastChannel(channelName) : undefined
  const visible = () => { if (document.visibilityState === "visible") check() }
  channel?.addEventListener("message", check)
  tab.addEventListener("focus", check)
  tab.addEventListener("pageshow", check)
  document.addEventListener("visibilitychange", visible)
  return () => {
    channel?.close()
    tab.removeEventListener("focus", check)
    tab.removeEventListener("pageshow", check)
    document.removeEventListener("visibilitychange", visible)
  }
}


export function clearAgentIntent() {
  if (tab && /^\/(workspace|settings|chat)\/?$/.test(tab.location.pathname)) {
    tab.history.replaceState(null, "", tab.location.pathname)
  }
}
