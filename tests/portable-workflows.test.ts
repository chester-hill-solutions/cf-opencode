import { expect, test } from "bun:test"
import { flows, proofs } from "../bench/hybrid/workflows/catalog"
import { inventory, qualify } from "../bench/hybrid/workflows/check"
import { read, type Read } from "../bench/hybrid/workflows/discover"

function change(file: string, token: string, replacement: string): Read {
  return path => {
    const source = read(path)
    if (path !== file) return source
    expect(source).toContain(token)
    return source.replace(token, () => replacement)
  }
}

const mutations = [
  ["src/slack-workspace-commands.ts", 'if (args === "discard")', 'if (args === "erase")', "slack:workspace:erase"],
  ["src/conversation/native-check-tools.ts", '"native_writer"', '"new_writer"', "tool:new_writer_start"],
  ["src/index.ts", 'if (parts[1] === "health"', 'if (parts[1] === "health" && request.method === "DELETE") return healthCheck(env); if (parts[1] === "health"', "DELETE:/api/health"],
  ["src/index.ts", 'suffix.join("/") === "debug/messages"', 'suffix.join("/") === "debug/other"', "GET:/api/conversations/:key/debug/other"],
  ["src/index.ts", '"workspace/automation/run",', '"workspace/automation/new", "workspace/automation/run",', "admission:workspace/automation/new"],
  ["src/worker-routes.ts", 'parts[1] !== "alerts"', 'parts[1] !== "notices"', "GET:/api/notices"],
  ["src/index-messages.ts", '["queue", "steer", "interrupt"]', '["queue", "steer", "interrupt", "hold"]', "delivery:http:hold"],
  ["src/mcp.ts", '["queue", "steer", "interrupt"]', '["queue", "steer", "interrupt", "hold"]', "delivery:mcp:hold"],
  ["src/request-middleware.ts", '"/api/session/agent"', '"/api/session/agent2"', "entry:/api/session/agent2"],
  ["src/provider-channel/routes.ts", "POST /v1/chat/completions", "POST /v1/extra", "POST:/v1/extra"],
  ["src/agent-tool-route.ts", '"/api/agent/triage"', '"/api/agent/new", "/api/agent/triage"', "agent:/api/agent/new"],
  ["src/browser-work-scope.ts", "context|events|questions", "context|events|questions|history", "browser:GET:history"],
  ["tools/cli/main.ts", 'case "submit":', 'case "next": case "submit":', "cli:next"],
  ["src/mcp.ts", 'mcp.registerTool("submit"', 'mcp.registerTool("new", {}, async () => ({})); mcp.registerTool("submit"', "mcp:new"],
  ["scripts/build-ui.ts", 'output: "chat/index.html"', 'output: "new/index.html"', "web:new/index.html"],
  ["src/slack-commands.ts", "help: replyHelp,", "help: replyHelp, extra: replyHelp,", "slack:extra"],
  ["src/conversation/job-descriptors.ts", '"turn:observe":', '"turn:later": { id: "turn:later", fn: "later" }, "turn:observe":', "job:turn:later/later"],
  ["src/conversation/job-descriptors.ts", 'fn: "turnObserve"', 'fn: "later"', "job:turn:observe/later"],
  ["src/conversation/workspace-file-tools.ts", 'head: "workspace_head"', 'new: "workspace_new", head: "workspace_head"', "tool:workspace_new"],
  ["src/conversation/native-check-tools.ts", 'prefix + "_start"', 'prefix + "_restart"', "tool:native_writer_restart"],
  ["runtime/opencode/agent-capabilities/server.ts", 'name: "publish_workspace"', 'name: "preview_workspace"', "tool:preview_workspace"],
  ["src/workspace-features.ts", "pinnedStarts: env.", "newCapability: true, pinnedStarts: env.", "rollout:newCapability"],
  ["README.md", "GET /api/agent/models", "GET /api/agent/models\nGET /api/agent/new", "GET:/api/agent/new"],
] as const

for (const [file, token, replacement, entry] of mutations) {
  test("reject unassigned " + entry, () => {
    expect(() => inventory(flows, change(file, token, replacement))).toThrow(entry)
  })
}

test("registration and provenance are independent of the qualification decision", () => {
  const report = inventory()
  const known = new Map(report.registrations.map(entry => [entry.id, entry]))
  expect(known.has("PUT:/api/conversations/:key/automation")).toBe(false)
  for (const method of ["GET", "POST", "HEAD"]) expect(known.has(method + ":/api/onboarding/opencode")).toBe(false)
  expect(known.get("prefix:/api/onboarding/opencode/")?.workflow).toBe("account")
  expect(known.get("POST:/api/conversations/:key/messages/replay")?.workflow).toBe("replay")
  expect(known.get("POST:/api/conversations/:key/native-check/grant/revoke")?.workflow).toBe("check")
  expect(known.get("rollout:pinnedStarts")?.status).toBe("disabled")
  expect(known.has("GET:/api/alerts") && known.has("DELETE:/api/alerts")).toBe(true)
  expect(report.workflows.find(row => row.id === "lookup")).toMatchObject({ required: true, status: "proposed" })
  expect(report.workflows.find(row => row.id === "replay")?.profiles).toMatchObject({
    current: { evidence: "partial synthetic" }, standalone: { evidence: "missing" },
  })
  expect(report.workflows.every(row => row.profiles.standalone.blockers.includes(456))).toBe(true)
  expect(() => qualify(report)).toThrow("Unqualified")
})

const invalid = [
  [{ negative: " " }, "Missing negative"],
  [{ authorizer: "" }, "Missing authorizer"],
  [{ reviewer: "" }, "Missing reviewer"],
  [{ record: "" }, "Missing record"],
  [{ owner: "Runtime or Web" }, "Ambiguous owner"],
  [{ entries: ["cli:submit"] }, "Ambiguous owner"],
  [{ entries: ["removed:submit"] }, "Stale registration"],
  [{ current: undefined }, "Missing proof"],
  [{ candidate: "replay" }, "Misassigned proof"],
  [{ optional: true }, "Cannot override required path"],
] as const
for (const [patch, reason] of invalid) {
  test("invalid replay obligation " + JSON.stringify(patch) + " fails closed", () => {
    const rows = structuredClone(flows)
    const replay = rows.find(row => row.id === "replay")
    if (!replay) throw new Error("Missing replay")
    if ("entries" in patch) replay.entries.push(...patch.entries)
    else Object.assign(replay, patch)
    expect(() => inventory(rows)).toThrow(reason)
  })
}

test("missing checks, disabled tests and comments cannot stand in for executable evidence", () => {
  const { replay, ...others } = proofs
  expect(() => inventory(flows, read, others)).toThrow("Missing proof replay")
  expect(() => inventory(flows, change(replay.file, 'it("' + replay.test, 'it.skip("' + replay.test))).toThrow("Stale proof replay")
  const assertion = "expect(runtimeBorrows).toBe(0)"
  expect(() => inventory(flows, change(replay.file, assertion, "// " + assertion))).toThrow("Stale proof replay")
})

test("unimplemented paths are mandatory and documented flags must still exist", () => {
  expect(() => inventory(flows.filter(row => row.id !== "lookup"))).toThrow("Missing proposed path lookup")
  expect(() => inventory(flows, path => read(path).replaceAll("WORKSPACE_PINNED_STARTS", "OTHER_FLAG"))).toThrow("Stale flag")
})

test("branch MCP and its tools require explicit rollout, even for reads", () => {
  const report = inventory()
  const branch = report.registrations.filter(entry => entry.workflow === "branch")
  expect(branch.map(entry => entry.id)).toContain("entry:/mcp/branches")
  expect(branch.map(entry => entry.id)).toContain("mcp:read_branch")
  expect(branch.every(entry => entry.status === "disabled")).toBe(true)
  expect(report.workflows.find(row => row.id === "branch")?.status).toBe("disabled")
  expect(() => inventory(flows, change("src/branch-mcp.ts", 'env.WORKSPACE_PINNED_STARTS !== "true"', "false"))).toThrow("Review branch")
})

test("qualification keeps JSON parseable and explains blocked outcomes on stderr", () => {
  const run = Bun.spawnSync([process.execPath, "bench/hybrid/workflows/check.ts", "--qualify", "--json"])
  expect(run.exitCode).toBe(1)
  expect(JSON.parse(run.stdout.toString()).workflows.length).toBe(flows.length)
  const message = run.stderr.toString()
  expect(message).toContain("current " + flows.length + ", standalone " + flows.length)
  expect(message).toContain("Hand off a task")
  expect(message).toContain("#134")
  expect(message).toContain("--json")
  expect(message).not.toContain("at qualify")
})

test("provider keys scope models, retrieval and cancellation independently", () => {
  const { registrations } = inventory()
  const routes = new Map(registrations.map(entry => [entry.id, entry.workflow]))
  expect(routes.get("GET:/v1/models/:alias")).toBe("providerModels")
  expect(routes.get("GET:/v1/responses/:id")).toBe("providerRetained")
  expect(routes.get("POST:/v1/responses/:id/cancel")).toBe("providerRetained")
  const file = "src/provider-channel/routes.ts"
  expect(() => inventory(flows, change(file, '"/v1/models/" + grant.alias', '"/v1/catalog/" + grant.alias'))).toThrow('Unmapped provider model alias')
  expect(() => inventory(flows, change(file, "\\/responses\\/", "\\/other\\/"))).toThrow("Unmapped provider response route")
  expect(() => inventory(flows, change(file, "\\/cancel", "\\/stop"))).toThrow("Unmapped provider response route")
})
