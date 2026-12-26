import { expect, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { turnList, type ConversationTurnList } from "../src/conversation/turn-list"
import type { ConversationState } from "../src/state"
import { previewTurnDeadline, resolveTurnDeadline, type TurnDeadlineContext } from "../src/turn-deadline"

// The UI project checks TSX separately from the Bun test project.
const { WorkTurns } = await import("../web/workspace/work-turns" as string) as {
  WorkTurns: (props: {
    token: string; conversation: string; work: ConversationTurnList; readRevision: number; onRefresh(): number; selection: null
  }) => ReactNode
}

const minute = 60_000
const start = 1_700_000_000_000
const policy = resolveTurnDeadline({ enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute })
const notice = "Deadline preview (read-only; execution is not automatically stopped)"

function render(elapsedMs: number, patch: Partial<TurnDeadlineContext> = {}) {
  const clock = { policy, runStartedAt: start, turnID: "turn_a", reservationID: "hold_a", ...patch }
  const { turnID, reservationID, runStartedAt } = clock
  if (!turnID) throw new Error("Expected a tracked fixture turn")
  const state: ConversationState = {
    phase: "running", pending: {}, seen: [], turnID, runStartedAt, budgetReservation: { reservationID, dispatched: true },
    turns: [{ id: turnID, state: "running", delivery: "queue", digest: "synthetic", acceptedAt: runStartedAt, reservationID }],
  }
  const deadline = previewTurnDeadline(state, runStartedAt + elapsedMs, clock)
  return renderToStaticMarkup(createElement(WorkTurns, {
    token: "test", conversation: "work:1", readRevision: 0, onRefresh: () => 0, selection: null,
    work: turnList(state, deadline),
  }))
}

for (const kind of ["approval", "question"] as const) {
  test(`Work hides the pause at the wall limit and after a late ${kind} answer`, () => {
    const waiting = { kind, sinceMs: start + 20 * minute }
    const before = render(80 * minute, { waiting })
    expect(before).toContain("within configured deadlines")
    expect(before).toContain("active 20m 0s remaining, wall 10m 0s remaining, 60m 0s paused")

    // The wait closes at minute 100, but credit ends at the 90-minute wall limit.
    for (const [markup, remaining] of [
      [render(90 * minute, { waiting }), 20],
      [render(100 * minute, { waiting }), 20],
      [render(100 * minute, { completedWaitMs: 70 * minute }), 10],
    ] as const) {
      expect(markup).toContain(notice)
      expect(markup).toContain("stop deadline due (wall clock limit)")
      expect(markup).toContain(`active ${remaining}m 0s remaining, wall 0s remaining`)
      expect(markup).not.toContain("paused")
    }
  })
}

test("Work hides completed pauses once the active deadline is due", () => {
  const closed = { completedWaitMs: 5 * minute }
  expect(render(44 * minute, closed)).toContain("steering threshold due; active 1m 0s remaining, wall 46m 0s remaining, 5m 0s paused")
  for (const elapsed of [45, 46]) {
    const markup = render(elapsed * minute, closed)
    expect(markup).toContain(notice)
    expect(markup).toContain("stop deadline due (active time limit)")
    expect(markup).toContain("active 0s remaining")
    expect(markup).not.toContain("paused")
  }
})

test.each([1, 499, 500, 999])("Work distinguishes positive %i ms from zero for both limits and pauses", ms => {
  expect(render(40 * minute - ms)).toContain("active under 1s remaining")
  const waiting = { kind: "approval", sinceMs: start + 20 * minute } as const
  expect(render(90 * minute - ms, { waiting })).toContain("wall under 1s remaining")
  expect(render(20 * minute + ms, { waiting })).toContain("under 1s paused")
})

test("Work shows only the successor preview and omits it when unavailable", () => {
  const successor = { runStartedAt: start + 100 * minute, turnID: "turn_b", reservationID: "hold_b" }
  const current = render(minute, successor)
  expect(current).toContain(notice)
  expect(current.match(/Deadline preview/g)).toHaveLength(1)
  expect(current).toContain("within configured deadlines; active 39m 0s remaining, wall 89m 0s remaining")
  expect(current).not.toMatch(/paused|stop deadline due/)
  expect(render(minute, { ...successor, policy: null })).not.toMatch(/Deadline preview|remaining|paused/)
})
