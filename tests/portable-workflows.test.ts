import { expect, test } from "bun:test"
import { evidenceMatrix } from "../bench/hybrid/workflows/matrix"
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
  ["src/conversation/native-check-tools.ts", '"native_writer_inspect"', '"native_writer_other"', "tool:native_writer_other"],
  ["runtime/opencode/agent-capabilities/credential-consent-spec.ts", 'name: "github_repository_inspection"', 'name: "other_inspection"', "tool:other_inspection"],
  ["src/agent-credential-consent.ts", '"/api/agent/credential-consent"', '"/api/agent/new-consent"', "agent:/api/agent/new-consent"],
  ["src/conversation/workspace-file-tools.ts", 'discard: "workspace_discard_edit"', 'discard: "workspace_erase_edit"', "tool:workspace_erase_edit"],
  ["src/branch-status-app.ts", 'server.registerResource("branch-status"', 'server.registerResource("unreviewed"', "resource:unreviewed"],
  ["blood/backend/workspace_team_route.blood", '"GET members" =>', '"GET guests" => "guests", "GET members" =>', "GET:/api/workspace/guests"],
  ["src/slack-workspace-commands.ts", 'if (args === "discard")', 'if (args === "erase")', "slack:workspace:erase"],
  ["blood/backend/native_check_tools.blood", '"native_writer_start"', '"new_writer_start"', "tool:new_writer_start"],
  ["blood/backend/worker_routes.blood", '"health" | "usage"', '"health" => r#"{"action":"health","method":"DELETE"}"#,\n            "usage"', "DELETE:/api/health"],
  ["blood/backend/worker_routes.blood", 'value == "/debug/messages"', 'value == "/debug/other"', "GET:/api/conversations/:key/debug/other"],
  ["blood/backend/worker_routes.blood", "value == AM_MANUAL_RUN_PATH", 'value == "/workspace/automation/new" || value == AM_MANUAL_RUN_PATH', "admission:workspace/automation/new"],
  ["blood/backend/worker_routes.blood", '"alerts" => if value == "alerts"', '"alerts" => if value == "notices"', "GET:/api/notices"],
  ["blood/backend/message_pipeline.blood", 'mode != "interrupt"', 'mode != "interrupt" && mode != "hold"', "delivery:http:hold"],
  ["src/mcp.ts", '["queue", "steer", "interrupt"]', '["queue", "steer", "interrupt", "hold"]', "delivery:mcp:hold"],
  ["src/request-middleware.ts", '"/api/session/agent"', '"/api/session/agent2"', "entry:/api/session/agent2"],
  ["blood/backend/channel_routes.blood", "POST /v1/chat/completions", "POST /v1/extra", "POST:/v1/extra"],
  ["src/agent-tool-route.ts", '"/api/agent/triage"', '"/api/agent/new", "/api/agent/triage"', "agent:/api/agent/new"],
  ["src/browser-work-scope.ts", "context|events|questions", "context|events|questions|history", "browser:GET:history"],
  ["tools/cli/main.ts", 'case "submit":', 'case "next": case "submit":', "cli:next"],
  ["src/mcp.ts", 'mcp.registerTool("submit"', 'mcp.registerTool("new", {}, async () => ({})); mcp.registerTool("submit"', "mcp:new"],
  ["scripts/build-ui.ts", 'output: "chat/index.html"', 'output: "new/index.html"', "web:new/index.html"],
  ["src/slack-commands.ts", "help: replyHelp,", "help: replyHelp, extra: replyHelp,", "slack:extra"],
  ["blood/backend/job_descriptors.blood", 'if kind == "turn:observe"', 'if kind == "turn:later" { return .Some("later") }\n    if kind == "turn:observe"', "job:turn:later/later"],
  ["blood/backend/job_descriptors.blood", 'return .Some("turnObserve")', 'return .Some("later")', "job:turn:observe/later"],
  ["src/conversation/workspace-file-tools.ts", 'head: "workspace_head"', 'new: "workspace_new", head: "workspace_head"', "tool:workspace_new"],
  ["blood/backend/native_check_tools.blood", '"native_writer_start"', '"native_writer_restart"', "tool:native_writer_restart"],
  ["runtime/opencode/agent-capabilities/server.ts", 'name: "commit_workspace"', 'name: "preview_workspace"', "tool:preview_workspace"],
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
  expect(report.workflows.find(row => row.id === "lookup")).toMatchObject({ required: true, status: "current" })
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
  expect(() => inventory(flows.filter(row => row.id !== "interactive"))).toThrow("Missing proposed path interactive")
  expect(() => inventory(flows, path => read(path).replaceAll("WORKSPACE_PINNED_STARTS", "OTHER_FLAG"))).toThrow("Stale flag")
})

test("branch MCP and its tools require explicit rollout, even for reads", () => {
  const report = inventory()
  const branch = report.registrations.filter(entry => entry.workflow === "branch")
  expect(branch.map(entry => entry.id)).toContain("entry:/mcp/branches")
  expect(branch.map(entry => entry.id)).toContain("mcp:read_branch")
  expect(branch.map(entry => entry.id)).toContain("resource:branch-status")
  expect(branch.every(entry => entry.status === "disabled")).toBe(true)
  expect(report.workflows.find(row => row.id === "branch")?.status).toBe("disabled")
  expect(() => inventory(flows, change("src/branch-mcp.ts", "env.WORKSPACE_PINNED_STARTS !== branchMcp.enabled", "false"))).toThrow("Review branch")
  expect(() => inventory(flows, change("blood/backend/branch_mcp.blood", 'enabled: "true"', 'enabled: "false"'))).toThrow("Review branch")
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
  const file = "blood/backend/channel_routes.blood"
  expect(() => inventory(flows, change("src/blood/api-channel-routes.ts", 'defaults.modelsPath + "/" + grant.alias', '"/v1/catalog/" + grant.alias'))).toThrow("Unmapped provider model alias")
  expect(() => inventory(flows, change(file, "/v1/responses/resp_", "/v1/other/resp_"))).toThrow("Unmapped provider response route")
  expect(() => inventory(flows, change(file, 'text.ends_with("/cancel")', 'text.ends_with("/stop")'))).toThrow("Unmapped provider response route")
})

const delegatedMutations = [
  ["src/agent-github.ts", 'CONSENT_DISCOVER: "github.inspect"', 'CONSENT_DISCOVER: "work.use"'],
  ["src/agent-credential-consent-route.ts", 'case "discover":', 'case "enumerate":'],
  ["src/agent-credential-consent.ts", 'case "discover":', 'case "enumerate":'],
  ["src/provider-channel/modes.ts", 'value === "brokered-both"', 'value === "off"'],
  ["src/provider-channel/modes.ts", 'env.PROVIDER_CHANNEL_MODES === "brokered-agent"', 'env.PROVIDER_CHANNEL_MODES !== "brokered-agent"'],
  ["blood/backend/provider_keys.blood", '"access" => if !pk_enabled(f)', '"access" => if false'],
  ["blood/backend/provider_keys.blood", "if !pk_enabled(f) { return pk_error", "if false { return pk_error"],
  ["blood/backend/provider_keys.blood", "action: if pk_isolated(f)", "action: if false"],
  ["src/provider-channel/modes.ts", 'both || value === "model"', "true"],
  ["src/provider-channel/routes.ts", "await authenticateProvider(env, request)", "null"],
  ["src/provider-channel/routes.ts", 'if (limited?.status === 503) return refusal("unavailable")', ""],
  ["blood/backend/worker_routes.blood", 'value: "missing"', 'value: "slack"'],
  ["blood/backend/slack_ingress.blood", '"/slack/events"', '"/slack/other"'],
  ["src/blood/api-worker-routes.ts", "return table.fallback", 'return "slack"'],
  ["src/api-key-http.ts", 'capabilities.includes("settings:write")', 'capabilities.includes("usage:read")'],
  ["src/api-key-http.ts", 'request.method === "PUT" && !actor', 'request.method === "GET" && !actor'],
  ["src/request-middleware.ts", 'actor.kind === "apiKey" && isAgentPreferencesPath(url)', "false"],
  ["src/browser-work-scope.ts", '!can(workspace, "agent.configure")', 'false'],
  ["src/conversation.ts", "target.channel === env.CHECK_SLACK_CHANNEL_ID", "true"],
  ["src/slack-workspace-commands.ts", 'args === "now"', 'args === "bypass"'],
  ["blood/backend/work_run_transfer_route.blood", 'parts[2] == "claim"', 'parts[2] == "export"'],
  ["src/objective-route.ts", "(dispatch|result|review|settle)", "(dispatch|result|review|settle|approve)"],
  ["blood/backend/onboarding.blood", 'parts[3] == "oauth"', 'parts[3] == "other"'],
  ["blood/backend/automations.blood", "path == AM_INDEX_PATH", 'path == "/workspace/automation/extra" || path == AM_INDEX_PATH'],
  ["blood/backend/github_review_automation.blood", '"/workspace/automation/github/review/connection"', '"/workspace/automation/github/review/extra"'],
  ["src/conversation/workspace-checks.ts", 'operation !== "freshness"', 'operation !== "freshness" && operation !== "other"'],
  ["src/conversation/workspace-sync.ts", 'request.method === "PUT"', 'request.method === "PATCH"'],
  ["src/conversation/source-checkpoint.ts", "`${WORKSPACE_SOURCE_CHECKPOINT}/patch`", "`${WORKSPACE_SOURCE_CHECKPOINT}/raw`"],
  ["blood/backend/workspace_check_collector.blood", 'operation != "source" && operation != "freshness"', 'operation != "other" && operation != "source" && operation != "freshness"'],
  ["src/index.ts", 'url.searchParams.get("lookup")', 'url.searchParams.get("repeat")'],
  ["src/api-key-scope.ts", '"messages/replay": "conversations:read"', '"messages/replay": "conversations:submit"'],
  ["src/api-key-scope.ts", '"workspace/automation/github/preview": "conversations:read"', '"workspace/automation/github/preview": "settings:write"'],
  ["src/workspace-permissions.ts", '["work.use", "usage.read"]', '["work.use", "usage.read", "members.manage"]'],
  ["src/workspace-features.ts", "raw === undefined || flags?.nameSuggestions === true", "true"],
] as const

for (const [file, token, replacement] of delegatedMutations) {
  test("reject unreviewed dispatch or authority in " + file, () => {
    expect(() => inventory(flows, change(file, token, replacement))).toThrow("Unreviewed routing or permissions in " + file)
  })
}

test("method leaves, permission classes and receipts stay distinct from submission", () => {
  const report = inventory()
  const routes = new Map(report.registrations.map(entry => [entry.id, entry]))
  const workspace = "/api/conversations/:key/workspace/"
  expect(routes.get("GET:/api/recent-requests")?.workflow).toBe("lookup")
  expect(routes.get("POST:" + workspace + "automation/run?lookup=1")?.workflow).toBe("occurrence")
  expect(routes.get("POST:" + workspace + "automation/run")?.workflow).toBe("trigger")
  expect(routes.get("GET:" + workspace + "checks/:id/freshness")?.workflow).toBe("check")
  expect(routes.get("GET:/api/objectives/:id/result")?.workflow).toBe("goal")
  expect(routes.get("POST:/api/work-run-transfers/offers/:id/claim")?.workflow).toBe("transfer")
  expect(report.documentation["PUT:" + workspace + "automation/github/review"]).toBe("PUT:" + workspace + "automation/github/review")
})

test("scoped API keys and browser team roles remain separate", () => {
  const report = inventory()
  const routes = new Map(report.registrations.map(entry => [entry.id, entry]))
  expect(routes.get("POST:/api/conversations/:key/messages/replay")?.apiKeyCapability).toBe("conversations:read")
  expect(routes.get("delivery:http:queue")?.apiKeyCapability).toBe("conversations:submit")
  expect(routes.get("delivery:mcp:steer")?.apiKeyCapability).toBe("conversations:control")
  expect(routes.get("GET:/api/conversations/:key/recovery")?.apiKeyCapability).toBeUndefined()
  expect(report.permissions.workspace.member).not.toContain("members.manage")
  expect(report.permissions.workspace.admin).toContain("members.manage")
})

test("the two profiles have independent blockers and the installed lookup suite", () => {
  const report = inventory()
  expect(report.evidence.find(item => item.key === "recent")?.command).toBe("bun run test:workers test/auth-foundation.test.ts")
  expect(report.workflows.every(row => row.profiles.current.blockers.includes(477))).toBe(true)
  expect(report.workflows.find(row => row.id === "jobs")?.profiles.standalone.blockers).toContain(487)
  expect(report.workflows.find(row => row.id === "jobs")?.profiles.current.blockers).not.toContain(487)
})

test("an injected registered capability cannot borrow another workflow's oracle", () => {
  const load = change("src/mcp.ts", 'mcp.registerTool("submit"', 'mcp.registerTool("fixture_without_oracle", {}, async () => ({})); mcp.registerTool("submit"')
  const rows = structuredClone(flows)
  const model = rows.find(row => row.id === "settings")
  if (!model) throw new Error("Missing settings")
  const entries = ["mcp:fixture_without_oracle"]
  expect(() => inventory([...rows, { ...model, entries, id: "fixture" }], load)).toThrow("Missing reviewed oracle fixture")
  model.entries.push(...entries)
  expect(() => inventory(rows, load)).toThrow("Changed obligation settings")
})

test("removing a gap or changing a negative to a placeholder does not qualify a workflow", () => {
  for (const patch of [{ gaps: [] }, { negative: "optional" }]) {
    const rows = flows.map(row => row.id === "native" ? { ...row, ...patch } : row)
    expect(() => inventory(rows)).toThrow("Changed obligation native")
  }
})

test("a dead lookup helper or missing revocation assertion is not a check", () => {
  const { recent } = proofs
  expect(() => inventory(flows, change(recent.suite, "registerRecentRequests(authEnv", "// registerRecentRequests(authEnv"))).toThrow("Stale lookup suite")
  const assertion = 'expect(await inFlight.json()).not.toHaveProperty("requests")'
  expect(() => inventory(flows, change(recent.file, assertion, "// " + assertion))).toThrow("Stale lookup suite")
})

test("a retired caller cannot inherit the reviewed publication path", () => {
  const { registrations } = inventory()
  expect(registrations.find(item => item.id === "POST:/api/agent/publish")).toMatchObject({ workflow: "agentPublish", status: "disabled" })
  expect(registrations.find(item => item.id === "POST:/api/conversations/:key/workspace/publish")).toMatchObject({ workflow: "publish", status: "current" })
})

test("empty inventories and self-declared host results cannot qualify", () => {
  const report = inventory()
  expect(() => qualify({ ...report, workflows: [] })).toThrow("Incomplete qualification inventory")
  const row = report.workflows.find(item => item.id === "files")
  if (!row) throw new Error("Missing files")
  row.profiles.current = { evidence: "verified", blockers: [] }
  expect(() => qualify(report)).toThrow("Unsupported qualification claim files")
})

const workspaceFile = "src/conversation/workspace-file-tools.ts"
const readRegistration = "tools.add(readFileTool(options, readPaths))"

test("actual workspace tool registrations must match the manifest one to one", () => {
  const source = read(workspaceFile)
  const start = source.indexOf("tools.add({")
  const end = source.indexOf("if (readPaths.length)", start)
  expect(end).toBeGreaterThan(start)
  const head = source.slice(start, end)
  const computed = head.replace("tools.add", 'tools["add"]')
  expect(() => inventory(flows, change(workspaceFile, head, head + computed))).toThrow("Unsupported workspace tool registration")
  const fixture = head.replace("workspaceToolNames.head", '"fixture_without_oracle"')
  expect(() => inventory(flows, change(workspaceFile, head, head + fixture))).toThrow("fixture_without_oracle")
  expect(() => inventory(flows, change(workspaceFile, head, head + head))).toThrow("duplicate workspace tool head")
  expect(() => inventory(flows, change(workspaceFile, readRegistration, "return"))).toThrow("Unregistered tool:workspace_read_file")
  expect(() => inventory(flows, change(workspaceFile, "name: workspaceToolNames.read", "name: lookup()"))).toThrow("Undeclared workspace tool")
  expect(() => inventory(flows, change(workspaceFile, readRegistration, "tools.add(unknownFactory())"))).toThrow("Unsupported registry")
})

test("all provider surfaces carry the disabled default and supported isolation modes", () => {
  const report = inventory()
  for (const id of ["providerModels", "provider", "providerRetained"]) {
    expect(report.workflows.find(row => row.id === id)).toMatchObject({
      required: true, status: "disabled", rollout: {
        flag: "PROVIDER_CHANNEL_MODES", defaultMode: "off", supported: {
          off: { model: false, agent: false, brokeredAgent: false },
          model: { model: true, agent: false, brokeredAgent: false },
          agent: { model: false, agent: true, brokeredAgent: false },
          both: { model: true, agent: true, brokeredAgent: false },
          "brokered-agent": { model: false, agent: true, brokeredAgent: true },
          "brokered-both": { model: true, agent: true, brokeredAgent: true },
        },
      },
    })
    expect(report.registrations.filter(entry => entry.workflow === id).every(entry => entry.status === "disabled")).toBe(true)
  }
  const config = '"PROVIDER_CHANNEL_MODES": "off"'
  for (const replacement of ['"PROVIDER_CHANNEL_MODES": "both"', '"UNRELATED": "off"']) {
    expect(() => inventory(flows, change("wrangler.jsonc", config, replacement))).toThrow("Review PROVIDER_CHANNEL_MODES default")
  }
})

test("preference routes distinguish the live API key from the browser selection", () => {
  const routes = new Map(inventory().registrations.map(entry => [entry.id, entry]))
  expect(routes.get("PUT:/api/agent/preferences")).toMatchObject({
    file: "src/api-key-http.ts", workflow: "keyPreferences", apiKeyCapability: "settings:write",
  })
  expect(routes.get("GET:/api/agent/preferences")).toMatchObject({ file: "src/api-key-http.ts", workflow: "keyPreferences" })
  expect(routes.get("GET:/api/agent/preferences")?.apiKeyCapability).toBeUndefined()
  for (const method of ["GET", "PUT"]) {
    const browser = routes.get("browser:" + method + ":/api/agent/preferences")
    expect(browser).toMatchObject({ file: "src/browser-work-scope.ts", workflow: "settings" })
    expect(browser?.apiKeyCapability).toBeUndefined()
  }
})

test("refusals cannot supply positive host evidence", () => {
  const { workflows } = inventory()
  const denials: (keyof typeof proofs)[] = ["authority", "browserReplay", "cleanup", "isolation", "memoryAudience", "retired", "unsupported"]
  expect(workflows.flatMap(row => row.denial ?? []).sort()).toEqual(denials)
  for (const row of workflows) {
    expect(denials).not.toContain(row.current)
    expect(denials).not.toContain(row.candidate)
  }
  expect(workflows.find(row => row.id === "delete")).toMatchObject({
    denial: "cleanup", profiles: { current: { evidence: "missing" }, standalone: { evidence: "missing" } },
  })
  for (const host of ["current", "candidate"]) {
    const rows = flows.map(row => row.id === "delete" ? { ...row, [host]: "cleanup" } : row)
    expect(() => inventory(rows)).toThrow("Misassigned proof delete")
  }
})

test("private notes require a foreign audience refusal and unchanged original storage", () => {
  for (const check of ['expect(await command("!memory", "peer", "U2")).not.toContain("purple ink")',
    'expect(await memory.context("U1")).toEqual(original)']) {
    expect(() => inventory(flows, change(proofs.memoryAudience.file, check, ""))).toThrow("Stale proof memoryAudience")
  }
})

test("a refused preference write alone cannot witness an authorized update", () => {
  const assertion = "expect(written.status).toBe(200)"
  expect(() => inventory(flows, change(proofs.preferences.file, assertion, ""))).toThrow("Stale proof preferences")
})

test("local observations never fill matched Linux strata or imply zero cost", async () => {
  const report = inventory()
  const matrix = await evidenceMatrix(report)
  expect(matrix.sourceReviewRequired).toBe(false)
  expect(matrix.protocol).toMatchObject({ status: "not-measured", executionEligible: false })
  expect(matrix.inventory.workflows.map(row => row.id)).toEqual(report.workflows.map(row => row.id))
  for (const row of matrix.inventory.workflows) {
    expect(row.current.blockers).toContain(477)
    expect(row.standalone.blockers).toContain(456)
  }
  const { local, matched } = matrix
  expect(local.light.findings[0]?.status).toBe("pass")
  expect(local.mixed.findings.map(row => [row.criterion, row.status])).toEqual([
    ["mixed.starts", "pass"], ["mixed.ack", "pass"], ["mixed.readback", "pass"],
    ["mixed.spend", "blocked"], ["mixed.eviction", "blocked"],
  ])
  expect(local.native.findings.map(row => row.status)).toEqual(["fail", "pass"])
  expect(matched).toMatchObject({ hybrid: "blocked", allNative: "blocked", independentNativeQualification: "not-assessed" })
  expect(matched.metrics.find(row => row.name === "cost")).toMatchObject({ status: "blocked", value: null })
  expect(matched.metrics.find(row => row.name === "restoreMsAndOutcome")?.value).toBeNull()
  expect([...matched.metrics, ...matched.gates, ...matched.decisions].every(row => row.status === "blocked")).toBe(true)
  expect(matched.schedule.every(row => row.matchedRows === 0 && row.failures === null && row.status === "blocked")).toBe(true)
  for (const arm of ["all-native", "hybrid"]) {
    const slots = matched.schedule.filter(row => row.arm === arm)
    expect(slots.filter(row => row.minimum === 3 && !row.stratum.includes("fault"))).toHaveLength(6)
    expect(slots.filter(row => row.minimum === 3 && row.stratum.includes("fault"))).toHaveLength(4)
    for (const stratum of ["fresh", "warm.60s", "warm.300s", "restoredCold", "emptyCache", "idleStorage.300s"]) {
      expect(slots.find(row => row.stratum === stratum)?.minimum).toBe(30)
    }
  }
  expect(JSON.stringify(matrix)).not.toContain("/private/")
})

test("missing, altered or substituted mixed evidence cannot taint the independent native result", async () => {
  const report = inventory()
  const { local } = await evidenceMatrix(report)
  const path = local.mixed.path
  const missing = await evidenceMatrix(report, file => {
    if (file === path) throw new Error("not available")
    return read(file)
  })
  expect(missing.local.mixed.integrity).toBe("blocked")
  expect(missing.sourceReviewRequired).toBe(true)
  expect(missing.local.native).toEqual(local.native)
  const raw = read(path)
  for (const replace of [
    change(path, '"sameCompletedReceipt": true', '"sameCompletedReceipt": false'),
    change(path, '"newVMStarts": 0', '"newVMStarts": 1'),
    change(path, '"unsupported-active-reference-blocker"', '"passed"'),
    change(path, '"accelerator": "hvf"', '"accelerator": "kvm"'),
    change(path, raw, read("docs/evidence/hybrid-compute-488.json")),
  ]) {
    const changed = await evidenceMatrix(report, replace)
    expect(changed.sourceReviewRequired).toBe(true)
    expect(changed.local.mixed).toMatchObject({ integrity: "fail", findings: [] })
    expect(changed.local.native).toEqual(local.native)
    expect(changed.matched.status).toBe("blocked")
  }
})

test("the comparison refuses a weakened acceptance protocol or erased historical failure", async () => {
  const report = inventory()
  const path = report.benchmark.protocol
  for (const token of ["300 uninterrupted idle seconds", "24 attempts", "Unknown category stays null", "executionEligible"]) {
    await expect(evidenceMatrix(report, change(path, token, "omitted"))).rejects.toThrow("Review changed #468")
  }
  const { local } = await evidenceMatrix(report)
  const altered = await evidenceMatrix(report, change(local.native.path, '"outcome": "failed"', '"outcome": "passed"'))
  expect(altered.local.native.integrity).toBe("fail")
  expect(altered.sourceReviewRequired).toBe(true)
  expect(altered.local.mixed).toEqual(local.mixed)
})

test("matrix qualification keeps the blocked report and returns nonzero", () => {
  const run = Bun.spawnSync([process.execPath, "bench/hybrid/workflows/check.ts", "--matrix", "--qualify"])
  expect(run.exitCode).toBe(1)
  expect(JSON.parse(run.stdout.toString()).matched.status).toBe("blocked")
  expect(run.stderr.toString()).toContain("Blocked #468")
})
