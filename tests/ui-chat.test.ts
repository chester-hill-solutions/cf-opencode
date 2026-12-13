import { expect, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { parseWorkOrder, workOrderPrompt, WORK_ORDER_GOAL_LIMIT } from "../src/work-order"
import { workPromptFingerprint, type WorkSubmission } from "../web/workspace/work-submissions"
import type { Conversation } from "../web/workspace/data"
import type { AgentRef } from "../src/tenancy"

const { ChatMessage } = await import("../web/chat/message" as string) as {
  ChatMessage(props: { text: string; live: boolean }): ReactNode
}
const { chatHistory } = await import("../web/chat/app" as string) as {
  chatHistory(rows: Conversation[], unresolved: WorkSubmission[], agent: AgentRef): Conversation[]
}

test("markup, tracking images and scripts in chat replies stay inert while code and lists remain readable", () => {
  const text = ["# Results", "", "- Use **typed** `responses`", "", "```js", "<script>attack()</script>", "```",
    "![image](https://example.invalid)", "<img src=x onerror=attack()>", "[link](javascript:attack())"].join("\n")
  const html = renderToStaticMarkup(createElement(ChatMessage, { text, live: false }))
  expect(html).toMatch(/<h3 data-slot="typography"[^>]*>Results<\/h3>/)
  expect(html).toContain("<strong>typed</strong>")
  expect(html).toMatch(/<code data-slot="typography"[^>]*>responses<\/code>/)
  expect(html).toContain('data-slot="code-block-viewport"')
  expect(html).toContain("&lt;script&gt;attack()&lt;/script&gt;")
  expect(html).not.toMatch(/<(script|img|a)[ >]/)
  expect(html).toContain("Copy reply")
  expect(renderToStaticMarkup(createElement(ChatMessage, { text, live: true }))).not.toContain("Copy reply")
})

test("chat history deduplicates pending submissions and excludes other agents and channels", () => {
  const agent = { tenantID: "mine", agentID: "default" }
  const key = "tenant:mine:agent:default:work-alpha"
  const pending = (conversation: string): WorkSubmission => ({
    conversation, kind: "pending", key: "pending", fingerprint: "fingerprint", startedAt: 10,
  })
  const otherAgent = "tenant:mine:agent:other:work-1"
  const rows = [key, otherAgent, "tenant:mine:agent:default:slack-channel"].map(key => ({ key, lastSeenAt: 8 }))
  const history = chatHistory(rows, [pending(key), pending(key + "-2"), pending(otherAgent)], agent)
  expect(history).toEqual([{ key: key + "-2", lastSeenAt: 10 }, { key, lastSeenAt: 8 }])
})

test("saving the goal is explicit and bounded, with a distinct recovery identity but no extra model instruction", async () => {
  const goal = "Review the queue"
  const marker = { retainGoal: true } as const
  expect(parseWorkOrder({}, goal)).toEqual({})
  expect(parseWorkOrder({ retainGoal: false }, goal).error).toBe("invalid_work_order")
  expect(parseWorkOrder(marker, "a".repeat(WORK_ORDER_GOAL_LIMIT + 1)).error).toBe("work_order_goal_too_long")
  const result = parseWorkOrder(marker, goal)
  if (!result.order) throw new Error("No goal recorded")
  expect(result.order).toEqual({ goal })
  expect(workOrderPrompt(goal, result.order)).toBe(goal)
  expect(await workPromptFingerprint("previous", goal, marker)).not.toEqual(await workPromptFingerprint("previous", goal))
})

test("assistant patch fences use the kit diff view without conferring review evidence", () => {
  for (const language of ["diff", "patch"]) {
    const text = ["```" + language, "--- a/file", "+++ b/file", "@@ -1 +1 @@", "-before", "+<img src=x>", "```"].join("\n")
    const html = renderToStaticMarkup(createElement(ChatMessage, { text, live: false }))
    expect(html).toContain('data-variant="diff"')
    expect(html).toContain("Suggested diff")
    expect(html).toContain('data-change="added"')
    expect(html).toContain('data-change="removed"')
    expect(html).toContain("+&lt;img src=x&gt;")
    expect(html).not.toContain("<img")
  }
})

const { questionTurn } = await import("../web/workspace/work-questions" as string) as {
  questionTurn(work: unknown): { id: string; key: string } | undefined
}

test("Chat only requests questions for the selected active browser turn, even without an approval count", () => {
  const active = { id: "active", sessionID: "session", state: "running", cancellation: { requested: false } }
  const work = {
    phase: "running", sessionID: "session", activeTurnID: active.id,
    turns: [{ ...active, id: "queued", state: "queued" }, active], pendingApprovals: 0, slackConnected: false,
  }
  expect(questionTurn(work)?.id).toBe(active.id)
  expect(questionTurn({ ...work, sessionID: "other", turns: [{ ...active, sessionID: "other" }] })?.key).not.toBe(questionTurn(work)?.key)
  const blocked = [
    { sessionID: null }, { activeTurnID: null }, { activeTurnID: "queued" }, { activeTurnID: "unknown" },
    { slackConnected: true }, { slackConnected: undefined }, { phase: "idle" }, { turns: [] },
    { turns: [{ ...active, sessionID: "different" }] }, { turns: [{ ...active, sessionID: undefined }] },
    { turns: [{ ...active, state: "completed" }] }, { turns: [{ ...active, cancellation: { requested: true } }] },
  ]
  for (const patch of blocked) expect(questionTurn({ ...work, pendingApprovals: 1, ...patch })).toBeUndefined()
})
