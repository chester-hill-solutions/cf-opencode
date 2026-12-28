import { expect, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { turnList, type ConversationTurnList } from "../src/conversation/turn-list"
import type { ConversationState } from "../src/state"
import { previewTurnDeadline, resolveTurnDeadline, type TurnDeadlineContext } from "../src/turn-deadline"

// The UI project checks TSX separately from the Bun test project.
const { WorkTurns } = await import("../web/workspace/work-turns" as string) as {
  WorkTurns: (props: {
    token: string; conversation: string; work: ConversationTurnList; readRevision: number; onRefresh(): number
    selection: { turnID: string; request: number } | null
  }) => ReactNode
}

const minute = 60_000
const start = 1_700_000_000_000
const policy = resolveTurnDeadline({ enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute })
const notice = "Deadline preview (read-only; execution is not automatically stopped)"

function render(elapsedMs: number, patch: Partial<TurnDeadlineContext> = {}, selectedOlderID?: string) {
  const clock = { policy, runStartedAt: start, turnID: "turn_a", reservationID: "hold_a", ...patch }
  const { turnID, reservationID, runStartedAt } = clock
  if (!turnID) throw new Error("Expected a tracked fixture turn")
  const state: ConversationState = {
    phase: "running", pending: {}, seen: [], turnID, runStartedAt, budgetReservation: { reservationID, dispatched: true },
    turns: [{ id: turnID, state: "running", delivery: "queue", digest: "synthetic", acceptedAt: runStartedAt, reservationID }],
  }
  if (selectedOlderID) state.turns?.unshift({
    id: selectedOlderID, state: "completed", delivery: "queue", digest: "older",
    acceptedAt: runStartedAt - 2 * minute, finishedAt: runStartedAt - minute,
  })
  const deadline = previewTurnDeadline(state, runStartedAt + elapsedMs, clock)
  return renderToStaticMarkup(createElement(WorkTurns, {
    token: "test", conversation: "work:1", readRevision: 0, onRefresh: () => 0,
    selection: selectedOlderID ? { turnID: selectedOlderID, request: 1 } : null,
    work: turnList(state, deadline),
  }))
}

function expectClocks(markup: string, active: string, wall: string) {
  expect(markup).toContain('role="status"')
  expect(markup).toContain(`Current turn · ${notice}`)
  expect(markup.match(/>(?:active|wall) [^<]+(?=<)/g)).toEqual([">active " + active, ">wall " + wall])
}

for (const kind of ["approval", "question"] as const) {
  test(`Work hides the pause at the wall limit and after a late ${kind} answer`, () => {
    const waiting = { kind, sinceMs: start + 20 * minute }
    const before = render(80 * minute, { waiting })
    expect(before).toContain("within configured deadlines")
    expectClocks(before, "20m 0s remaining, 20m 0s elapsed, effective limit 40m 0s",
      "10m 0s remaining, 80m 0s elapsed, effective limit 90m 0s")
    expect(before).toContain("60m 0s paused")

    // The wait closes at minute 100, but credit ends at the 90-minute wall limit.
    for (const [markup, remaining, elapsed] of [
      [render(90 * minute, { waiting }), 20, 90],
      [render(100 * minute, { waiting }), 20, 100],
      [render(100 * minute, { completedWaitMs: 70 * minute }), 10, 100],
    ] as const) {
      expect(markup).toContain("stop deadline due (wall clock limit)")
      expectClocks(markup, `${remaining}m 0s remaining, ${40 - remaining}m 0s elapsed, effective limit 40m 0s`,
        `0s remaining, ${elapsed}m 0s elapsed, limit reached`)
      expect(markup).not.toContain("paused")
    }
  })
}

test("Work hides completed pauses once the active deadline is due", () => {
  const closed = { completedWaitMs: 5 * minute }
  const before = render(44 * minute, closed)
  expect(before).toContain("steering threshold due")
  expectClocks(before, "1m 0s remaining, 39m 0s elapsed, effective limit 40m 0s",
    "46m 0s remaining, 44m 0s elapsed, effective limit 90m 0s")
  expect(before).toContain("5m 0s paused")
  for (const elapsed of [45, 46]) {
    const markup = render(elapsed * minute, closed)
    expect(markup).toContain("stop deadline due (active time limit)")
    expectClocks(markup, `0s remaining, ${elapsed - 5}m 0s elapsed, limit reached`,
      `${90 - elapsed}m 0s remaining, ${elapsed}m 0s elapsed, effective limit 90m 0s`)
    expect(markup).not.toContain("paused")
  }
})

test("Work uses the server's stop reason when both clocks have expired", () => {
  const tie = render(90 * minute, { completedWaitMs: 50 * minute })
  expect(tie).toContain("stop deadline due (wall clock limit)")
  expectClocks(tie, "0s remaining, 40m 0s elapsed, limit reached", "0s remaining, 90m 0s elapsed, limit reached")
  const late = render(100 * minute, { completedWaitMs: 5 * minute })
  expect(late).toContain("stop deadline due (active time limit)")
  expectClocks(late, "0s remaining, 95m 0s elapsed, limit reached", "0s remaining, 100m 0s elapsed, limit reached")
  for (const markup of [tie, late]) expect(markup).not.toMatch(/effective limit|paused/)
})

test("Work sums the updated clock values before rounding each effective limit", () => {
  const updated = resolveTurnDeadline({
    enabled: true, maxActiveMs: 60 * minute, maxWallMs: 90 * minute,
    stopAfterMs: 55 * minute + 800, wallAfterMs: 85 * minute + 800,
  })
  // Both elapsed and remaining round down by 400 ms. Their sum rounds up.
  const markup = render(20 * minute + 400, { policy: updated })
  expect(markup).toContain("warning threshold due")
  expectClocks(markup, "35m 0s remaining, 20m 0s elapsed, effective limit 55m 1s",
    "65m 0s remaining, 20m 0s elapsed, effective limit 85m 1s")
})

test.each([1, 499, 500, 999])("Work distinguishes positive %i ms from zero for both limits and pauses", ms => {
  expect(render(40 * minute - ms)).toContain("active under 1s remaining")
  const waiting = { kind: "approval", sinceMs: start + 20 * minute } as const
  expect(render(90 * minute - ms, { waiting })).toContain("wall under 1s remaining")
  expect(render(20 * minute + ms, { waiting })).toContain("under 1s paused")
})

test("Work labels the current turn's preview when an older selected turn is pinned first", () => {
  const markup = render(25 * minute, {}, "turn_older")
  const rows = markup.match(/<li\b[^>]*>.*?<\/li>/g) ?? []
  expect(rows).toHaveLength(2)
  expect(rows[0]).toContain('aria-label="Selected run turn"')
  expect(rows[0]).toContain(">turn_older<")
  expect(rows[1]).toContain(">turn_a<")
  expect(markup.match(/Deadline preview/g)).toHaveLength(1)
  expect(markup).toContain("warning threshold due")
  expectClocks(markup, "15m 0s remaining, 25m 0s elapsed, effective limit 40m 0s",
    "65m 0s remaining, 25m 0s elapsed, effective limit 90m 0s")
})

test("Work shows only the successor preview and omits it when unavailable", () => {
  const successor = { runStartedAt: start + 100 * minute, turnID: "turn_b", reservationID: "hold_b" }
  const current = render(minute, successor)
  expect(current.match(/Deadline preview/g)).toHaveLength(1)
  expect(current).toContain("within configured deadlines")
  expectClocks(current, "39m 0s remaining, 1m 0s elapsed, effective limit 40m 0s",
    "89m 0s remaining, 1m 0s elapsed, effective limit 90m 0s")
  expect(current).not.toMatch(/paused|stop deadline due/)
  expect(render(minute, { ...successor, policy: null })).not.toMatch(/Deadline preview|remaining|paused/)
})
