import { describe, expect, test } from "bun:test"
import { handleSlackCommand, type SlackCommandServices, type SlackTurnObservation } from "../src/slack-commands"
import type { Form } from "../src/slack-forms"
import type { MemoryEntry, MemoryScope, MemorySelection } from "../src/memory"
import type { ModelSummary, SessionSummary } from "../src/slack-command-format"

const model: ModelSummary = { providerID: "opencode", id: "deepseek-v4.1-flash", type: "chat", enabled: true }
const session = (id: string, title = "Workspace session"): SessionSummary & { location: { directory: string } } => ({
  id, title, location: { directory: "/workspace" }, time: { updated: 10 },
})
const form: Form = {
  id: "form_1", title: "Choose a mode", fields: [
    { key: "mode", title: "Mode", type: "string", required: true, options: [
      { value: "fast", label: "Fast" }, { value: "careful", label: "Careful" },
    ] },
  ],
}

function fake(overrides: Partial<SlackCommandServices> = {}) {
  const replies: string[] = []
  const calls: Array<[string, ...unknown[]]> = []
  const service: SlackCommandServices = {
    getState: async () => ({ sessionID: "ses_current", phase: "running" }),
    runtime: () => ({ warm: true }),
    getDefaultModel: async () => "opencode/deepseek-v4.1-flash",
    getModels: async () => [model],
    getSession: async (id) => session(id),
    listSessions: async () => [session("ses_current"), session("ses_other")],
    switchModel: async (ref) => { calls.push(["switchModel", ref]) },
    selectSession: async (id) => { calls.push(["selectSession", id]) },
    newSession: async () => { calls.push(["newSession"]) },
    steer: async (text) => { calls.push(["steer", text]); return "🧭 Guidance added." },
    stop: async (...args) => { calls.push(["stop", ...args]); return "⏹️ Interrupted." },
    leave: async () => "👋 Stopped following this conversation.",
    listForms: async () => [form],
    answerForm: async (sessionID, formID, answer) => { calls.push(["answerForm", sessionID, formID, answer]) },
    cancelForm: async (sessionID, formID) => { calls.push(["cancelForm", sessionID, formID]) },
    usageText: async () => "Usage information",
    reply: async (text) => { replies.push(text) },
    setupUrl: "https://example.test/setup?token=never-in-chat",
    ...overrides,
  }
  return { service, replies, calls }
}

describe("handleSlackCommand", () => {
  test("returns false only for ordinary text", async () => {
    const { service } = fake()
    expect(await handleSlackCommand("hello there", service)).toBe(false)
  })

  test("handles help and !help. without querying usage", async () => {
    let usageCalls = 0
    const { service, replies } = fake({ usageText: async () => { usageCalls++; return "quota" } })
    expect(await handleSlackCommand("!help", service)).toBe(true)
    expect(await handleSlackCommand("!help.", service)).toBe(true)
    expect(replies[0]).toContain("!model")
    expect(replies[0]).toContain("follow-up replies")
    expect(replies[0]).toContain("!leave")
    expect(replies[0]).toContain("queue while a turn is active")
    expect(replies[0]).toContain("!steer <text>")
    expect(replies[0]).toContain("interrupt the active turn and keep queued follow-ups")
    expect(replies[0]).toContain("When idle, clear the queue")
    expect(replies[0]).toContain("!stop <text>")
    expect(replies[0]).toContain("Workspace first")
    expect(replies[0]).toContain("repository is optional")
    expect(replies[0]).toContain("nested agent checkouts are not eligible")
    expect(usageCalls).toBe(0)
  })

  test("unknown bang command is consumed and gets help", async () => {
    const { service, replies } = fake()
    expect(await handleSlackCommand("!provider-secret do this", service)).toBe(true)
    expect(replies[0]).toContain("!help")
  })

  test("setup/connect only posts the setup URL and never its token", async () => {
    const { service, replies } = fake()
    await handleSlackCommand("!connect", service)
    expect(replies[0]).toContain("https://example.test/setup")
    expect(replies[0]).not.toContain("token=")
    await handleSlackCommand("!setup", service)
    expect(replies[1]).not.toContain("token=")
  })

  test("setup uses the host URL serializer and strips credentials from the query and fragment", async () => {
    for (const [setupUrl, location] of [
      ["HTTPS://Example.TEST:443/a/../b/./c?q=1", "https://example.test/b/c"],
      ["https://example.test", "https://example.test/"],
      ["https://bücher.example/🍁#private", "https://xn--bcher-kva.example/%F0%9F%8D%81"],
      ["https://host:invalid/é?secret", "https://host:invalid/é"],
      ["/réglages?secret", "/réglages"],
    ] as const) {
      const { service, replies } = fake({ setupUrl })
      await handleSlackCommand("!setup", service)
      expect(replies).toEqual([`Open account setup: ${location}`])
    }
  })

  test("sessions use host collation for ties and keep the service array intact", async () => {
    const ids = ["ses_Z", "ses_a", "ses_é", "ses_ä"]
    const rows = ids.map(id => session(id, id))
    const { service, replies } = fake({ listSessions: async () => rows })
    await handleSlackCommand("!sessions", service)
    for (const [i, id] of [...ids].sort((a, b) => a.localeCompare(b)).entries()) {
      expect(replies[0]).toContain(`${i + 1}. *${id}*`)
    }
    expect(rows.map(row => row.id)).toEqual(ids)
  })

  test("model listing works without a session and does not depend on usage", async () => {
    const { service, replies } = fake({ getState: async () => ({}), usageText: async () => { throw new Error("quota") } })
    expect(await handleSlackCommand("!model", service)).toBe(true)
    expect(replies[0]).toContain("opencode/deepseek-v4.1-flash")
    expect(replies[0]).toContain("Current model")
  })

  test("model can be selected before the first prompt", async () => {
    const { service, replies, calls } = fake({ getState: async () => ({}) })
    await handleSlackCommand("!model opencode/deepseek-v4.1-flash#high", service)
    expect(calls).toContainEqual(["switchModel", "opencode/deepseek-v4.1-flash#high"])
    expect(replies[0]).toContain("now uses")
  })

  test("model ids may contain nested slashes and are matched against the live catalogue", async () => {
    const nested: ModelSummary = { providerID: "openrouter", id: "anthropic/claude-x", type: "chat", enabled: true }
    const { service, calls, replies } = fake({ getModels: async () => [nested] })
    await handleSlackCommand("!model openrouter/anthropic/claude-x", service)
    expect(calls).toContainEqual(["switchModel", "openrouter/anthropic/claude-x"])
    expect(replies[0]).toContain("openrouter/anthropic/claude-x")
  })

  test("invalid, unavailable, deprecated, and non-chat model refs never switch", async () => {
    const { service, replies, calls } = fake({ getModels: async () => [
      model,
      { providerID: "p", id: "old", type: "chat", status: "deprecated" },
      { providerID: "p", id: "embed", type: "embedding" },
    ] })
    await handleSlackCommand("!model p/old", service)
    await handleSlackCommand("!model p/embed", service)
    await handleSlackCommand("!model no-slash", service)
    expect(calls.filter(([name]) => name === "switchModel")).toHaveLength(0)
    expect(replies).toHaveLength(3)
  })

  test("empty or unavailable model catalogue fails closed", async () => {
    const empty = fake({ getModels: async () => [] })
    await handleSlackCommand("!model opencode/deepseek-v4.1-flash", empty.service)
    expect(empty.calls).toHaveLength(0)
    expect(empty.replies[0]).toContain("No enabled chat models")
    expect(empty.replies[0]).toContain("!setup")
    const unavailable = fake({ getModels: async () => { throw new Error("offline") } })
    await handleSlackCommand("!model", unavailable.service)
    expect(unavailable.replies[0]).toContain("catalogue is unavailable")
    expect(unavailable.replies[0]).toContain("!setup")
  })

  test("sessions show only sorted current-directory non-child rows and number ten", async () => {
    const rows: Array<SessionSummary & { parentID?: string; location?: { directory?: string } }> =
      Array.from({ length: 11 }, (_, i) => ({ ...session(`ses_${String(i).padStart(2, "0")}`, `title ${i}`), time: { updated: i } }))
    rows.splice(1, 0, { ...session("ses_child"), parentID: "ses_parent" })
    rows.splice(2, 0, { ...session("ses_wrong"), location: { directory: "/other" } })
    const { service, replies } = fake({ listSessions: async () => rows, getState: async () => ({}) })
    await handleSlackCommand("!sessions", service)
    expect(replies[0]).toContain("1. *title 10*")
    expect(replies[0]).toContain("10. *title 1*")
    expect(replies[0]).not.toContain("ses_child")
    expect(replies[0]).not.toContain("ses_wrong")
    expect(replies[0]).toContain("…and 1 more")
  })

  test("pasted older session ids are verified and wrong-directory ids cannot be selected", async () => {
    const { service, replies, calls } = fake({
      listSessions: async () => [session("ses_recent")],
      getSession: async (id) => id === "ses_old" ? session(id) : { ...session(id), location: { directory: "/elsewhere" } },
    })
    await handleSlackCommand("!session ses_old", service)
    await handleSlackCommand("!session ses_recent", service)
    expect(calls).toContainEqual(["selectSession", "ses_old"])
    expect(calls).not.toContainEqual(["selectSession", "ses_recent"])
    expect(replies[1]).toContain("No session matches")
  })

  test("answer parses typed option values and cancel uses the first pending form", async () => {
    const { service, replies, calls } = fake()
    await handleSlackCommand("!answer 2", service)
    expect(calls[0]).toEqual(["answerForm", "ses_current", "form_1", { mode: "careful" }])
    expect(replies[0]).toContain("Answered")
    await handleSlackCommand("!cancel", service)
    expect(calls[1]).toEqual(["cancelForm", "ses_current", "form_1"])
  })

  test("invalid checkpoint dates fail before reading retention", async () => {
    let reads = 0
    const { service, replies } = fake({
      getState: async () => ({ sourceCheckpoint: { capturedAt: 8_640_000_000_000_001, base: "a".repeat(40), bytes: 1 } }),
      workspace: {
        repository: async () => Response.json({ workspaceRepository: null }), check: async () => "", checks: async () => "",
        workspace: async () => { reads++; return Response.json({}) },
      },
    })
    await handleSlackCommand("!status", service)
    expect(replies[0]).toContain("Invalid Date")
    expect(reads).toBe(0)
  })

  test("status reports phase, pending questions, queue, and errors", async () => {
    const { service, replies } = fake({ getState: async () => ({
      sessionID: "ses_current", phase: "queued", queue: [{ id: "q<1>`", text: "private *input* <x>" }],
      lastTurnError: "turn failed", settlementError: "checkpoint failed",
    }) })
    await handleSlackCommand("!status", service)
    expect(replies[0]).toContain("Phase: queued")
    expect(replies[0]).toContain("1 message queued")
    expect(replies[0]).toContain("private ＊input＊ &lt;x&gt;")
    expect(replies[0]).toContain("q&lt;1&gt;ˋ")
    expect(replies[0]).toContain("Pending question")
    expect(replies[0]).toContain("Last turn error")
    expect(replies[0]).toContain("Settlement error")
    expect(replies[0]).not.toContain("private input")
  })

  test("status distinguishes a general workspace from an immutable registered root without dispatching work", async () => {
    const general = fake({ getState: async () => ({ phase: "idle" }) })
    await handleSlackCommand("!status", general.service)
    expect(general.replies[0]).toContain("Workspace: general; a repository is optional")
    expect(general.replies[0]).not.toContain("Full workspace checkpoint pending.")
    expect(general.calls).toEqual([])
    const registered = fake({ getState: async () => ({ phase: "idle", workspaceRepository: {
      schemaVersion: 1, bindingID: "11111111-1111-4111-8111-111111111111", status: "pending", baseCommit: null,
      repository: "https://github.com/owner/repo", baseBranch: "main", workingBranch: "task/work",
    } }) })
    await handleSlackCommand("!status", registered.service)
    expect(registered.replies[0]).toContain("Registered root (pending): https://github.com/owner/repo")
    expect(registered.calls).toEqual([])
  })

  test("status before a session still reports phase, model, queue, and errors", async () => {
    const { service, replies } = fake({ getState: async () => ({
      phase: "admitting", modelOverride: "openrouter/anthropic/claude-x", queue: [{ text: "pending" }],
      lastTurnError: "startup failed", settlementError: "usage settlement pending",
    }) })
    await handleSlackCommand("!status", service)
    expect(replies[0]).toContain("No session mapped here yet.")
    expect(replies[0]).toContain("Phase: admitting")
    expect(replies[0]).toContain("Model: `openrouter/anthropic/claude-x`")
    expect(replies[0]).toContain("1 message queued")
    expect(replies[0]).toContain("Last turn error")
    expect(replies[0]).toContain("Settlement error")
  })

  test.each([true, false])("status reports source recovery independently of checkpointPending=%s", async checkpointPending => {
    const blocked = fake({ getState: async () => ({
      phase: "idle", checkpointPending,
      sourceRestoreFailure: { schemaVersion: 1, reason: "head_mismatch", at: 1_700_000_000_000, base: "a".repeat(40), head: "b".repeat(40) },
    }) })
    await handleSlackCommand("!status", blocked.service)
    expect(blocked.replies[0]).toContain("Source recovery blocked:")
    expect(blocked.replies[0]).toContain("not at the source checkpoint commit")
    expect(blocked.replies[0]).toContain("Next: Reset the checkout to the expected commit")
    expect(blocked.replies[0]).toContain("Expected commit aaaaaaa; the checkout is at bbbbbbb")

    const verified = fake({ getState: async () => ({
      phase: "idle", checkpointPending,
      sourceCheckpoint: { capturedAt: 1_700_000_000_000, base: "a".repeat(40), bytes: 123 },
      lastProgress: { turnID: "turn_later", kind: "completed", observedAt: 1_700_000_010_000 },
      sourceCheckpointFailure: { phase: "source", reason: "timeout", at: 1_700_000_020_000 },
      workspaceCheckpointFailure: { phase: "workspace", reason: "unavailable", at: 1_700_000_030_000 },
    }) })
    await handleSlackCommand("!status", verified.service)
    expect(verified.replies[0]).toContain("Verified source checkpoint:")
    expect(verified.replies[0]).toContain("base aaaaaaa")
    expect(verified.replies[0]).toContain("Last progress: Turn completed")
    expect(verified.replies[0]).toContain("Latest source capture: Source capture timed out")
    expect(verified.replies[0]).toContain("Full checkpoint failure: Workspace capture unavailable")

    const clean = fake({ getState: async () => ({ phase: "idle", checkpointPending }) })
    await handleSlackCommand("!status", clean.service)
    expect(clean.replies[0]).not.toContain("Source recovery")
    expect(clean.replies[0]).not.toContain("Verified source checkpoint")

    for (const { replies } of [blocked, verified, clean]) {
      expect(replies[0]?.split("\n").includes("Full workspace checkpoint pending.")).toBe(checkpointPending)
      expect(replies[0]).not.toMatch(/capturing|retry/i)
    }
  })

  test("steer requires text and delegates the trimmed guidance", async () => {
    const { service, replies, calls } = fake()
    await handleSlackCommand("!steer", service)
    expect(replies[0]).toContain("!steer <text>")
    expect(calls).toHaveLength(0)
    await handleSlackCommand("!steer   keep the answer concise  ", service)
    expect(calls).toContainEqual(["steer", "keep the answer concise"])
    expect(replies[1]).toContain("Guidance added")
  })

  test("stop delegates bare and explicit follow-up requests", async () => {
    const { service, calls } = fake()
    await handleSlackCommand("!stop", service)
    await handleSlackCommand("!stop   continue with the summary  ", service)
    expect(calls).toContainEqual(["stop"])
    expect(calls).toContainEqual(["stop", "continue with the summary"])
  })

  test("status explains an overdue observation without claiming automatic stop", async () => {
    const { service, replies } = fake({ getState: async () => ({
      sessionID: "ses_current",
      phase: "running",
      turnObservation: {
        policy: "observe_and_alert", thresholdMs: 900_000, executionDeadlineEnforced: false,
        runStartedAt: 100, elapsedMs: 900_000, overdue: true,
        timeoutObserved: false, timeoutObservedAt: null, settlement: "active",
      },
    }) })
    await handleSlackCommand("!status", service)
    expect(replies[0]).toContain("15-minute observation threshold")
    expect(replies[0]).toContain("not automatically stopped")
    expect(replies[0]).not.toContain("runtime stopped")
  })

  test("status shows a read-only deadline preview with effective limits, pauses and stop reason", async () => {
    const observation = {
      policy: "observe_and_alert" as const, thresholdMs: 30 * 60_000, executionDeadlineEnforced: false as const,
      runStartedAt: 100, elapsedMs: 50 * 60_000, overdue: true,
      timeoutObserved: false, timeoutObservedAt: null, settlement: "active" as const,
    }
    const stop = fake({ getState: async () => ({
      sessionID: "ses_current", phase: "running",
      turnObservation: {
        ...observation,
        deadlinePreview: {
          enforced: false, asOfMs: 100, activeElapsedMs: 41 * 60_000, wallElapsedMs: 50 * 60_000,
          remainingActiveMs: 0, remainingWallMs: 40 * 60_000, remainingMs: 0, due: "stop", stopReason: "active",
        },
      },
    }) })
    await handleSlackCommand("!status", stop.service)
    const reply = stop.replies[0] ?? ""
    expect(reply).toContain("Deadline preview (read-only; execution is not automatically stopped)")
    expect(reply).toContain("stop deadline due (active time limit)")
    expect(reply).toContain("active deadline reached (41m elapsed, 0s remaining)")
    expect(reply).not.toContain("effective active 41m")
    expect(reply).toContain("effective wall 1h 30m")
    expect(reply).not.toContain("paused")
    for (const hidden of [
      "turnDeadlineClock", "warnAfterMs", "steerAfterMs", "stopAfterMs", "wallAfterMs",
      "completedWaitMs", "previousNowMs", "openQuestions", "openApprovals", "reservationID",
    ]) {
      expect(reply).not.toContain(hidden)
    }
    const paused = fake({ getState: async () => ({
      sessionID: "ses_current", phase: "running",
      turnObservation: {
        ...observation,
        deadlinePreview: {
          enforced: false, asOfMs: 100, activeElapsedMs: 25 * 60_000, wallElapsedMs: 50 * 60_000,
          remainingActiveMs: 15 * 60_000, remainingWallMs: 40 * 60_000, remainingMs: 15 * 60_000,
          due: null, stopReason: null,
        },
      },
    }) })
    await handleSlackCommand("!status", paused.service)
    expect(paused.replies[0]).toContain("within configured deadlines")
    expect(paused.replies[0]).toContain("effective active 40m")
    expect(paused.replies[0]).toContain("15m remaining")
    expect(paused.replies[0]).toContain("25m paused")
    const wall = fake({ getState: async () => ({
      sessionID: "ses_current", phase: "running",
      turnObservation: {
        ...observation,
        deadlinePreview: {
          enforced: false, asOfMs: 100, activeElapsedMs: 20 * 60_000, wallElapsedMs: 90 * 60_000,
          remainingActiveMs: 20 * 60_000, remainingWallMs: 0, remainingMs: 0, due: "stop", stopReason: "wall",
        },
      },
    }) })
    await handleSlackCommand("!status", wall.service)
    expect(wall.replies[0]).toContain("stop deadline due (wall clock limit)")
    expect(wall.replies[0]).toContain("effective active 40m")
    expect(wall.replies[0]).toContain("wall deadline reached (1h 30m elapsed, 0s remaining)")
    expect(wall.replies[0]).not.toContain("paused")
  })

  async function deadlineStatus(preview: NonNullable<SlackTurnObservation["deadlinePreview"]>, stopVerified?: boolean) {
    const { service, replies, calls } = fake({ getState: async () => ({
      sessionID: "ses_current", phase: "running",
      turnObservation: {
        policy: "observe_and_alert", thresholdMs: 30 * 60_000, executionDeadlineEnforced: false,
        runStartedAt: 100, elapsedMs: preview.wallElapsedMs, overdue: preview.wallElapsedMs >= 30 * 60_000,
        timeoutObserved: false, timeoutObservedAt: null, settlement: "active",
        deadlinePreview: preview, stopVerified,
      },
    }) })
    expect(await handleSlackCommand("!status", service)).toBe(true)
    expect(calls).toEqual([])
    expect(replies).toHaveLength(1)
    return replies[0] ?? ""
  }

  test("!status shows 1h 0m 59s remaining on a 90-minute wall clock", async () => {
    const reply = await deadlineStatus({
      enforced: false, asOfMs: 1_741_100, activeElapsedMs: 1_741_000, wallElapsedMs: 1_741_000,
      remainingActiveMs: 659_000, remainingWallMs: 3_659_000, remainingMs: 659_000,
      due: "warn", stopReason: null,
    })
    expect(reply).toContain("Deadline preview (read-only; execution is not automatically stopped)")
    expect(reply).toContain("effective active 40m (29m 1s elapsed, 10m 59s remaining)")
    expect(reply).toContain("effective wall 1h 30m (29m 1s elapsed, 1h 0m 59s remaining)")
    expect(reply).not.toMatch(/paused|30-minute observation threshold/)
  })

  test("!status retains seconds after an hour and rounds each raw deadline sum", async () => {
    const reply = await deadlineStatus({
      enforced: false, asOfMs: 7_260_500, activeElapsedMs: 3_601_000, wallElapsedMs: 7_260_400,
      remainingActiveMs: 3_659_000, remainingWallMs: 3_600_400, remainingMs: 3_600_400,
      due: null, stopReason: null,
    })
    expect(reply).toContain("effective active 2h 1m (1h 0m 1s elapsed, 1h 0m 59s remaining)")
    // Each wall component rounds down by 400 ms, but the effective limit rounds up.
    expect(reply).toContain("effective wall 3h 1m 1s (2h 1m elapsed, 1h 0m remaining)")
    expect(reply).toContain("1h 0m 59s paused")
  })

  test("!status preserves overrun seconds, hour rollover and stop precedence", async () => {
    const late = {
      enforced: false, asOfMs: 7_199_700, activeElapsedMs: 3_659_000, wallElapsedMs: 7_199_600,
      remainingActiveMs: 0, remainingWallMs: 400, remainingMs: 0, due: "stop", stopReason: "active",
    } as const
    const reply = await deadlineStatus(late)
    expect(reply).toContain("stop deadline due (active time limit)")
    expect(reply).toContain("active deadline reached (1h 0m 59s elapsed, 0s remaining)")
    expect(reply).toContain("effective wall 2h 0m (2h 0m elapsed, under 1s remaining)")
    expect(reply).not.toMatch(/effective active|paused/)
    for (const [verified, notice] of [
      [false, "Stop requested; termination has not been verified."],
      [true, "Turn stop verified."],
    ] as const) {
      const stopped = await deadlineStatus(late, verified)
      expect(stopped).toContain(notice)
      expect(stopped).not.toContain("Deadline preview")
    }
  })

  test("new, stop, leave, usage, and callback errors are consumed", async () => {
    const { service, replies, calls } = fake()
    for (const command of ["!new", "!stop", "!leave", "!usage"]) expect(await handleSlackCommand(command, service)).toBe(true)
    expect(calls).toContainEqual(["newSession"])
    expect(calls).toContainEqual(["stop"])
    expect(replies).toContain("Usage information")
    const quota = fake({ usageText: async () => { throw new Error("daily quota exceeded") } })
    await handleSlackCommand("!usage", quota.service)
    expect(quota.replies[0]).toContain("!setup")
    const broken = fake({ newSession: async () => { throw new Error("unavailable") } })
    expect(await handleSlackCommand("!new", broken.service)).toBe(true)
    expect(broken.replies[0]).toContain("Couldn't run")
  })
})

test("workspace help makes permanent repository-free work and explicit retention first-class", async () => {
  const f = fake()
  await handleSlackCommand("!help", f.service)
  expect(f.replies[0]).toContain("remain repository-free permanently")
  expect(f.replies[0]).toContain("no git initialization, commit or remote")
  expect(f.replies[0]).toContain("persistent is the default")
  expect(f.replies[0]).toContain("!workspace disposable [name]")
  expect(f.replies[0]).toContain("finish/idle never auto-discards")
  expect(f.calls).toEqual([])
})

test("workspace status and normal status read retention passively without starting model/session work", async () => {
  const requests: string[] = []
  const f = fake({ getState: async () => ({}), workspace: {
    repository: async () => Response.json({ workspaceRepository: null }), check: async () => "", checks: async () => "",
    workspace: async request => { requests.push(request.method + " " + new URL(request.url).pathname); return Response.json({ workspace: { schemaVersion: 1, profileID: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", revision: 2, retention: "disposable", name: "Scratch <notes>", status: "active" } }) },
  } })
  expect(await handleSlackCommand("!workspace", f.service)).toBe(true)
  expect(f.replies[0]).toContain("disposable")
  expect(f.replies[0]).toContain("Scratch &lt;notes&gt;")
  expect(f.replies[0]).toContain("checkpoint")
  await handleSlackCommand("!status", f.service)
  expect(f.replies[1]).toContain("Retention: disposable")
  expect(requests).toEqual(["GET /workspace/profile", "GET /workspace/profile"])
  expect(f.calls).toEqual([])
})

test("ordinary descriptions of temporary work never become retention changes or discard commands", async () => {
  const f = fake()
  expect(await handleSlackCommand("temporary disposable analysis", f.service)).toBe(false)
  expect(f.calls).toEqual([])
  expect(f.replies).toEqual([])
})

describe("harness-first commands with no execution", () => {
  // Every runtime-backed reader throws: a command that reaches for one fails
  // loudly here, which is how "never start a runtime to answer" is asserted.
  const cold = (overrides: Partial<SlackCommandServices> = {}) => fake({
    runtime: () => ({ warm: false }),
    getModels: async () => { throw new Error("cold: model catalogue") },
    getSession: async () => { throw new Error("cold: session") },
    listSessions: async () => { throw new Error("cold: sessions") },
    listForms: async () => { throw new Error("cold: forms") },
    ...overrides,
  })

  test("!status answers from durable state and reports the runtime as cold", async () => {
    const f = cold({
      getState: async () => ({
        sessionID: "ses_current", phase: "idle", modelOverride: "p/chat-b",
        lastProgress: { turnID: "turn_stop", kind: "stop_confirmed", observedAt: 1760000000000 },
        attention: "settlement",
        queue: [{ id: "q1", text: "queued follow-up" }],
      }),
    })
    expect(await handleSlackCommand("!status", f.service)).toBe(true)
    expect(f.replies[0]).toContain("Runtime: cold (harness mode)")
    expect(f.replies[0]).toContain("Session `ses_current`")
    expect(f.replies[0]).toContain("Phase: idle")
    expect(f.replies[0]).toContain("Last progress: Interruption confirmed")
    expect(f.replies[0]).toContain("The usage hold remains active.")
    expect(f.replies[0]).toContain("Model: `p/chat-b`")
    expect(f.replies[0]).toContain("1 message queued")
    expect(f.replies[0]).toContain("not shown while it is cold")
    expect(f.replies).toHaveLength(1)
  })

  test("!status reports whether a paused settlement is retrying or needs an operator", async () => {
    const nextRetryAt = 1_760_000_060_000
    const retrying = cold({
      getState: async () => ({
        sessionID: "ses_current",
        phase: "settling",
        lastProgress: { turnID: "turn_active", kind: "completed_unsettled", observedAt: 1_760_000_000_000 },
        attention: "settlement",
        settlement: {
          state: "retrying", reason: "usage report failed", attempts: 2,
          pausedAt: 1_759_999_000_000, lastAttemptAt: 1_759_999_500_000, nextRetryAt, hold: true,
        },
      }),
    })
    expect(await handleSlackCommand("!status", retrying.service)).toBe(true)
    const retryingText = retrying.replies[0] ?? ""
    expect(retryingText).toContain("Turn completed; usage settlement pending")
    expect(retryingText).toContain("Settlement is retrying")
    // The settlement line already states the hold; the generic label must not repeat it.
    expect(retryingText.match(/The usage hold remains/g)).toHaveLength(1)

    const exhausted = cold({
      getState: async () => ({
        sessionID: "ses_current",
        phase: "idle",
        lastProgress: { turnID: "turn_active", kind: "completed_unsettled", observedAt: 1_760_000_000_000 },
        attention: "settlement",
        settlement: {
          state: "needs_operator", reason: "usage report failed", attempts: 9,
          pausedAt: 1_759_999_000_000, lastAttemptAt: 1_759_999_500_000, nextRetryAt: null, hold: true,
        },
      }),
    })
    expect(await handleSlackCommand("!status", exhausted.service)).toBe(true)
    const exhaustedText = exhausted.replies[0] ?? ""
    expect(exhaustedText).toContain("Settlement needs an operator; no automatic retry remains.")
    expect(exhaustedText).toContain("The usage hold remains.")
  })

  test("!status reports an automatic retry with its attempt and reason", async () => {
    const f = cold({
      getState: async () => ({
        sessionID: "ses_current",
        phase: "running",
        lastProgress: { turnID: "turn_active", kind: "retrying", observedAt: 1_760_000_060_000 },
        retry: {
          attempts: 1, limit: 3, nextAttemptAt: 1_760_000_060_000,
          reason: "Service unavailable", prompted: false,
        },
      }),
    })
    expect(await handleSlackCommand("!status", f.service)).toBe(true)
    const text = f.replies[0] ?? ""
    expect(text).toContain("Transient failure; retrying automatically")
    expect(text).toContain("Automatic retry 1/3")
    expect(text).toContain("Service unavailable")
  })

  test("!status reports an ambiguous continuation without implying a resend", async () => {
    const f = cold({
      getState: async () => ({
        sessionID: "ses_current",
        phase: "running",
        lastProgress: { turnID: "turn_active", kind: "running", observedAt: 1_760_000_060_000 },
        retry: {
          attempts: 1, limit: 3, nextAttemptAt: 1_760_000_060_000,
          reason: "Service unavailable", prompted: false, delivery: "unknown",
        },
      }),
    })
    expect(await handleSlackCommand("!status", f.service)).toBe(true)
    const text = f.replies[0] ?? ""
    expect(text).toContain("Automatic retry 1/3 (continuation outcome unknown; not resending)")
    expect(text).not.toContain("next attempt")
  })

  test("harness-only commands answer in one reply each", async () => {
    const f = cold({
      usageText: async () => "Usage information",
      workspace: {
        repository: async () => Response.json({ workspaceRepository: null }),
        check: async () => "Check not queued: the workspace is not warm.",
        checks: async () => "No checks requested here.",
      },
    })
    for (const text of ["!help", "!usage", "!workspace", "!repo", "!checks"]) {
      expect(await handleSlackCommand(text, f.service)).toBe(true)
    }
    expect(f.replies).toHaveLength(5)
    expect(f.calls).toEqual([])
    expect(f.replies.join("\n")).toContain("!status")
  })

  test("session-dependent commands say they need an execution instead of starting one", async () => {
    const f = cold()
    for (const text of ["!sessions", "!session 1", "!model", "!answer", "!cancel", "!steer keep going", "!new"]) {
      expect(await handleSlackCommand(text, f.service)).toBe(true)
    }
    expect(f.replies).toHaveLength(7)
    for (const reply of f.replies) expect(reply).toContain("needs the code runtime")
    expect(f.calls).toEqual([])
  })

  test("!model still reports the saved model while the catalogue is unavailable", async () => {
    const f = cold({ getState: async () => ({ modelOverride: "p/chat-a" }) })
    await handleSlackCommand("!model", f.service)
    expect(f.replies[0]).toContain("Current model: `p/chat-a`")
    expect(f.replies[0]).toContain("needs the code runtime")
  })

  test("!new without a mapped session needs no runtime", async () => {
    const f = cold({ getState: async () => ({}) })
    expect(await handleSlackCommand("!new", f.service)).toBe(true)
    expect(f.replies[0]).toContain("fresh session")
    expect(f.calls).toContainEqual(["newSession"])
  })
})

describe("memory commands", () => {
  const memoryFake = (personal = true) => {
    const team: MemoryEntry[] = []
    const user: MemoryEntry[] = []
    return {
      personal,
      context: async () => ({ team, user }),
      remember: async (scope: MemoryScope, text: string) => {
        const entry: MemoryEntry = { id: String(team.length + user.length + 1), text, at: 1 }
        if (scope === "team") team.push(entry)
        else user.push(entry)
        return { ok: true as const, entry }
      },
      forget: async ({ scope, index, expectedId }: MemorySelection) => {
        const list = scope === "team" ? team : user
        const entry = list[index - 1]
        if (entry?.id !== expectedId) return { ok: false as const, error: "Run !memory again" }
        list.splice(index - 1, 1)
        return { ok: true as const, entry }
      },
    }
  }

  test("shared commands work cold for team notes and leave personal notes untouched", async () => {
    const memory = memoryFake(false)
    await memory.remember("user", "private-marker")
    const f = fake({ memory, runtime: () => ({ warm: false }) })
    for (const text of ["!remember team shared", "!memory", "!remember private-new", "!forget 1", "!forget team 1"]) {
      await handleSlackCommand(text, f.service)
    }
    expect(f.replies[1]).toContain("1. shared")
    expect(f.replies[2]).toContain("DM")
    expect(f.replies[3]).toContain("DM")
    expect(f.replies[4]).toContain("!forget team 1 confirm 2")
    expect((await memory.context()).team).toHaveLength(1)
    await handleSlackCommand("!forget team 1 confirm 2", f.service)
    expect(f.replies[5]).toContain("Forgot: shared")
    expect(f.replies.join(" ")).not.toContain("private-")
    expect(await memory.context()).toMatchObject({ team: [], user: [{ text: "private-marker" }] })
    expect(f.calls).toEqual([])
  })

  test("stores a personal note by default and a shared one on request", async () => {
    const memory = memoryFake()
    const f = fake({ memory })
    await handleSlackCommand("!remember I prefer terse replies", f.service)
    await handleSlackCommand("!remember team we deploy with --containers-rollout none", f.service)
    expect(f.replies[0]).toContain("Noted: I prefer terse replies")
    expect(f.replies[1]).toContain("Remembered for the team: we deploy with --containers-rollout none")
    const { team, user } = await memory.context()
    expect(team.map((entry) => entry.text)).toEqual(["we deploy with --containers-rollout none"])
    expect(user.map((entry) => entry.text)).toEqual(["I prefer terse replies"])
  })

  test("lists both scopes with the numbers !forget uses", async () => {
    const memory = memoryFake()
    const f = fake({ memory })
    await handleSlackCommand("!remember team we use bun", f.service)
    await handleSlackCommand("!remember I like short answers", f.service)
    await handleSlackCommand("!memory", f.service)
    const listing = f.replies.at(-1) ?? ""
    expect(listing).toContain("*Team*")
    expect(listing).toContain("1. we use bun")
    expect(listing).toContain("*You*")
    expect(listing).toContain("1. I like short answers")
    await handleSlackCommand("!forget team 1", f.service)
    expect(f.replies.at(-1)).toContain("we use bun")
    expect(f.replies.at(-1)).toContain("!forget team 1 confirm 1")
    await handleSlackCommand("!forget team 1 confirm 1", f.service)
    expect(f.replies.at(-1)).toContain("Forgot: we use bun")
    await handleSlackCommand("!forget 1", f.service)
    expect(f.replies.at(-1)).toContain("I like short answers")
    expect(f.replies.at(-1)).toContain("!forget 1 confirm 2")
    await handleSlackCommand("!forget 1 confirm 2", f.service)
    expect(f.replies.at(-1)).toContain("Forgot: I like short answers")
  })

  test("reports a refusal instead of pretending it saved", async () => {
    const f = fake({ memory: { ...memoryFake(), remember: async () => ({ ok: false as const, error: "That is already remembered." }) } })
    await handleSlackCommand("!remember we use bun", f.service)
    expect(f.replies[0]).toContain("already remembered")
  })

  test("is empty until something is remembered and explains the syntax on misuse", async () => {
    const f = fake({ memory: memoryFake() })
    await handleSlackCommand("!memory", f.service)
    expect(f.replies[0]).toContain("Nothing is remembered yet")
    await handleSlackCommand("!forget nope", f.service)
    expect(f.replies[1]).toContain("where n is the number")
    await handleSlackCommand("!remember", f.service)
    expect(f.replies[2]).toContain("!remember <something>")
  })

  test("answers while cold: memory never needs an execution", async () => {
    const f = fake({
      runtime: () => ({ warm: false }),
      getModels: async () => { throw new Error("cold: model catalogue") },
      getSession: async () => { throw new Error("cold: session") },
      listSessions: async () => { throw new Error("cold: sessions") },
      listForms: async () => { throw new Error("cold: forms") },
      memory: memoryFake(),
    })
    await handleSlackCommand("!remember team we use stow", f.service)
    await handleSlackCommand("!memory", f.service)
    expect(f.replies[1]).toContain("we use stow")
    expect(f.calls).toEqual([])
  })
})
