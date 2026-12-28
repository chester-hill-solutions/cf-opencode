import { expect, test } from "bun:test"
import { checkFailure, effects, repairEnabled, reply, steerNotice } from "../src/blood/api-conversation-route"
import { applyPlan, cleanupRefusal, cleanupWork, dispatch, operatorRequest, ordered, slackRequest } from "../src/conversation/request-boundary"

test("passive access can decline without reading method or probing native checks", async () => {
  const path = "/workspace-access/migrate"
  const request = new Request("https://conversation" + path)
  Object.defineProperty(request, "method", { get() { throw new Error("unexpected method") } })
  const calls: string[] = []
  const response = await dispatch(effects("passive", path), {
    access: () => { calls.push("access"); return undefined },
    read: () => { calls.push("read"); return new Response("passive") },
  }, request, path)
  expect(calls).toEqual(["access", "read"])
  expect(await response.text()).toBe("passive")
})

test("passive automation and GitHub read their methods independently", async () => {
  const path = "/workspace/automation/github/review"
  const request = new Request("https://conversation" + path)
  const methods = ["POST", "GET"]
  Object.defineProperty(request, "method", { get: () => methods.shift() })
  const response = await dispatch(effects("passive", path), {
    native: () => undefined,
    github: () => new Response("github"),
  }, request, path)
  expect(await response.text()).toBe("github")
  expect(methods).toHaveLength(0)
})

test("a rejected migration never starts lifecycle", async () => {
  const calls: string[] = []
  const task = ordered(effects("unhandled"), {
    migrate: async () => { calls.push("migrate"); throw new Error("migration") },
    lifecycle: async () => { calls.push("lifecycle"); return new Response() },
  })
  await expect(task).rejects.toThrow("migration")
  expect(calls).toEqual(["migrate"])
})

test("cutover allows extra fields; upgrade rejects them without reading the plan id", async () => {
  const id = "a".repeat(64)
  let reads = 0
  const body = { extra: true, get expectedPlanID() { reads++; return id } }
  const apply = async (plan: { expectedPlanID: string }) => {
    expect(reads).toBe(2)
    return new Response(plan.expectedPlanID)
  }
  expect((await applyPlan("upgrade", body, apply)).status).toBe(400)
  expect(reads).toBe(0)
  expect(await (await applyPlan("cutover", body, apply)).text()).toBe(id)
  expect(reads).toBe(3)
  const request = new Request("https://conversation/recovery", { method: "POST", body: "{" })
  const response = await operatorRequest(request, () => { throw new Error("unexpected parse") })
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: "valid JSON is required" })
})

test("Slack cleanup takes priority, except for the workspace command; failed notices stay best effort", async () => {
  for (const text of ["hello", " <@abc> !WORKSPACE status"]) {
    const calls: string[] = []
    const request = new Request("https://conversation/slack", { method: "POST", body: JSON.stringify({ event: { text, channel: "c" } }) })
    const response = await slackRequest(request, {
      workspacePending: async () => { calls.push("workspace"); return true },
      repairPending: async () => { calls.push("repair"); return true },
      adapter: () => ({
        postChunked: async () => { calls.push("notice"); throw new Error("delivery") },
        onEvent: async () => { throw new Error("unexpected event") },
      }),
    })
    expect(response.status).toBe(409)
    expect(calls).toEqual(text === "hello" ? ["workspace", "notice"] : ["workspace", "repair", "notice"])
    expect(await response.json()).toEqual(reply(text === "hello" ? "discardBlocked" : "repairBlocked").body)
  }
})

test("cleanup skips later work probes once blocked and returns fresh refusals", async () => {
  const unreachable = (): never => { throw new Error("unexpected probe") }
  for (const phase of ["admitting", "running", "settling", "queued"] as const) {
    const response = cleanupWork({ phase, seen: [], pending: {} }, unreachable, unreachable)
    expect(response?.status).toBe(409)
  }
  expect(cleanupRefusal("cleanupRelease", true)).toBeUndefined()
  for (let i = 0; i < 2; i++) {
    const refusal = cleanupRefusal("cleanupRelease", false)
    expect(refusal?.status).toBe(503)
    expect(await refusal?.json()).toEqual({ ok: false, error: "container lease release is pending; state was kept" })
  }
})

test("Slack check refusals distinguish native errors from code-shaped values", () => {
  const code = "WORKSPACE_CHECK_RUNTIME_NOT_WARM"
  expect(checkFailure(Object.assign(new Error(), { code }))).toStartWith("Check not queued:")
  expect(checkFailure({ code })).toStartWith("Check could not be queued.")
})

test("steer notices preserve lazy observations and the original error text", () => {
  const idle = { error: "no_active_turn", get ok(): never { throw Error("unexpected") } }
  expect(steerNotice(idle)).toStartWith("No running turn to steer.")
  expect(steerNotice({ ok: true, get outcome(): never { throw Error("unexpected") } })).toStartWith("Guidance accepted;")
  const error = "private\ud800"
  expect(steerNotice({ ok: false, error, outcome: "ambiguous" }))
    .toBe(`Steering outcome is unknown; do not resend automatically: ${error}`)
  expect(steerNotice({ ok: false })).toBe("Steering was refused: undefined")
})

test("provider repair checks the canary channel before reading a thread key", () => {
  const channel = "C0A5YNXLP6C"
  expect(repairEnabled("other", () => { throw Error("unexpected") })).toBe(false)
  expect(repairEnabled(channel, () => channel + ":1.2")).toBe(true)
  expect(repairEnabled(channel, () => channel + ":1x2")).toBe(false)
  expect(repairEnabled(channel, () => "other:1.2")).toBe(false)
})
