import type { Entry, Read } from "./discover"

// No Wasm execution: read reviewed source and pin the corresponding decision
// modules. New syntax, removed anchors and changes outside a matched table must
// all require review, including the host bindings that interpret the plan.
const modules = [
  "worker_routes",
  "channel_routes",
  "branch_mcp",
  "onboarding",
  "agent_tool_route",
  "agent_tools", "agent_tools_results", "agent_tools_abi",
  "agent_provider_route",
  "agent_name_route",
  "agent_access",
  "agent_access_grant",
  "agent_internet_route",
  "auth_email",
  "auth_slack",
  "auth_config",
  "auth_session",
  "tenancy_admin",
  "work_run_transfer_route", "work_run_transfer_route_responses",
  "workspace_team_route",
  "workspace_access", "workspace_access_input", "workspace_access_requests", "workspace_access_abi",
  "root_workspace_access", "root_workspace_access_address", "root_workspace_access_projection", "root_workspace_access_abi",
  "workspace_access_ingress",
  "slack_ingress",
  "slack_commands", "slack_commands_plans", "slack_commands_responses", "slack_commands_abi",
  "slack_workspace_commands", "slack_workspace_commands_repository", "slack_workspace_commands_replies", "slack_workspace_commands_abi",
  "slack_adapter", "slack_adapter_text", "slack_adapter_notifications", "slack_adapter_abi",
  "message_pipeline", "message_pipeline_dispatch",
  "automations", "automations_schedule", "automations_delivery", "automations_abi",
  "automation_webhook_route",
  "github_review_automation",
  "github_review_webhook",
  "provider_keys",
  "provider_onboarding",
  "mcp",
  "ticket_intake",
  "harness_feedback_routes",
  "workspace_preflight", "workspace_preflight_report",
  "workspace_checks", "workspace_checks_gates", "workspace_checks_plans", "workspace_checks_abi",
  "workspace_check_collector", "workspace_check_collector_abi",
  "workspace_check_dispatcher", "workspace_check_dispatcher_validation", "workspace_check_dispatcher_claims", "workspace_check_dispatcher_abi",
  "workspace_review", "workspace_review_validation", "workspace_review_plans", "workspace_review_abi",
  "workspace_review_changes",
  "workspace_sync", "workspace_sync_abi",
  "workspace_publish", "workspace_publish_validation", "workspace_publish_plans", "workspace_publish_abi",
  "workspace_source_checkpoint", "workspace_source_checkpoint_abi",
  "native_check_registration",
  "native_check_tools",
  "job_descriptors",
  "workspace_project_setup_routes",
  "workspace_project_setup_ingress",
  "workspace_project_setup_report", "workspace_project_setup_report_outcome", "workspace_project_setup_report_verification",
  "workspace_offline_setup_report",
  "conversation_route",
]
const fileFor = (name: string) => `blood/backend/${name}.blood`
export const decisionFiles = [
  ...modules.map(fileFor),
  ...[
    "api-channel-routes", "api-native-check-tools", "api-worker-routes", "api-message-pipeline",
    "api-agent-name-route", "api-workspace-team-route", "api-provider-keys", "api-branch-mcp",
    "wasm-worker-onboarding", "api-conversation-route", "api-agent-provider-route", "api-auth-email",
    "api-auth-slack", "api-tenancy-admin", "api-automations", "api-github-review-automation",
    "api-work-run-transfer-route", "api-workspace-check-collector", "api-job-descriptors",
  ].map(name => `src/blood/${name}.ts`),
  "src/conversation/native-check-tools.ts", "src/conversation/job-descriptors.ts",
]

function source(load: Read, name: string, entries: Entry[]) {
  const file = fileFor(name)
  const text = load(file)
  function add(id: string, anchor: string) {
    const index = text.indexOf(anchor)
    if (index < 0) throw new Error(`Missing ${id} discriminator in ${file}: ${anchor}`)
    entries.push({ id, file, line: text.slice(0, index).split("\n").length })
  }
  return { text, add }
}

function constant(load: Read, module: string, name: string) {
  const match = load(fileFor(module)).match(new RegExp(`^(?:pub )?const ${name}: str = "([^"]+)"`, "m"))
  if (!match?.[1]) throw new Error("Missing path " + name)
  return match[1]
}

export function bloodPaths(load: Read) {
  return new Map([
    ["webhookPrefix", constant(load, "automation_webhook_route", "AWR_PREFIX")],
    ["WORKSPACE_STATUS_AGENT_PATH", constant(load, "root_workspace_access", "WAR_STATUS_AGENT_PATH")],
  ])
}

type Source = ReturnType<typeof source>
const conversation = "/api/conversations/:key"

function workerEntries(load: Read, { text, add }: Source) {
  for (const match of text.matchAll(/\["(\/api\/[^"]+)", "(collector|tickets|github|callback)"\]/g)) {
    add((match[1]?.endsWith("/") ? "prefix:" : "entry:") + match[1], match[0])
  }
  add("entry:" + constant(load, "workspace_preflight", "WPF_FEEDBACK_REPORT_PATH"), '[WPF_FEEDBACK_REPORT_PATH, "feedback"]')
  add("entry:" + constant(load, "harness_feedback_routes", "FEEDBACK_WEBHOOK_PATH"), '[FEEDBACK_WEBHOOK_PATH, "feedback"]')
  add("prefix:" + constant(load, "root_workspace_access", "WAR_CONNECT_PATH") + "/", '["${WAR_CONNECT_PATH}/", "connect"]')
  for (const [module, key] of [
    ["automations", "AM_MANUAL_RUN_PATH"], ["workspace_review", "WR_RESTORE_PATH"],
    ["workspace_project_setup_report", "WORKSPACE_PROJECT_SETUP_INTENT_PATH"], ["workspace_review", "WR_GITHUB_CI_PATH"],
  ] as const) add("admission:" + constant(load, module, key).slice(1), "value == " + key)
  const admissions = table(text, '"manualAdmission" =>', '"operatorPath" =>')
  for (const match of admissions.matchAll(/value == "\/([^"]+)"/g)) add("admission:" + match[1], match[0])
  add("POST:" + conversation + constant(load, "root_workspace_access", "WAR_MIGRATE_PATH"), "if value == WAR_MIGRATE_PATH")
  add("POST:" + conversation + constant(load, "native_check_registration", "NCR_REVOKE_PATH"), "value != NCR_REVOKE_PATH")
}

function table(text: string, start: string, end: string) {
  const from = text.indexOf(start)
  const to = text.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error("Unmapped Blood table " + start)
  return text.slice(from + start.length, to)
}

function resourceMethod(key: string, method: string | undefined) {
  if (method) return method
  if (key === "onboarding") return "forward"
  throw new Error("Unmapped method for " + key)
}

function globalRoutes({ text, add }: Source) {
  const resources = table(text, '"apiResource" => match value {', '"settingsTarget" =>')
  for (const row of resources.split(/\n(?= {12}["_])/)) {
    const [keys, value] = row.split(" => ")
    if (!keys || !value) continue
    const method = value.replaceAll('\\"', '"').match(/"method":"([A-Z]+)"/)?.[1]
    for (const [, key] of keys.matchAll(/"(\w+)"/g)) {
      if (!key || key === "settings") continue
      add(`${resourceMethod(key, method)}:/api/${key}${key === "alerts" ? "/check" : ""}`, row)
    }
  }
  settingsAndAlerts({ text, add })
}

function settingsAndAlerts({ text, add }: Source) {
  const settings = table(text, '"settingsTarget" => match value {', '"conversationKey" =>')
  for (const row of settings.split("\n")) {
    for (const [, method] of row.matchAll(/"([A-Z]+)"(?= (?:\||=>))/g)) add(method + ":/api/settings", row)
  }
  const segment = text.match(/"alerts" => if value == "([^"]+)"/)?.[1]
  if (!segment) throw new Error("Dynamic alerts route")
  for (const match of text.matchAll(/"alert(?:Read|Clear)" => if value == "([A-Z]+)"/g)) add(`${match[1]}:/api/${segment}`, match[0])
}

function conversationRoutes({ text, add }: Source) {
  const reads = table(text, '"readRoute" => {', '"writeRoute" =>')
  for (const match of reads.matchAll(/value == "(\/[^"]*)"/g)) add("GET:" + conversation + (match[1] === "/" ? "" : match[1]), match[0])
  const writes = table(text, '"writeRoute" => match value {', '"workspaceProxy" =>')
  for (const match of writes.matchAll(/"(\/[^"]+)" =>/g)) add("POST:" + conversation + match[1], match[0])
  const ops = table(text, "let action = match path {", "_ =>")
  for (const match of ops.matchAll(/"(\/[^"]+)" =>/g)) {
    for (const method of ["GET", "POST"]) add(method + ":" + conversation + match[1], match[0])
  }
  for (const method of ["GET", "PUT"]) add(method + ":" + conversation + "/workspace/repository", 'path == "/workspace/repository"')
  add("GET:" + conversation + "/workspace/preflight", 'path == "/workspace/preflight"')
  workspaceProxies({ text, add })
}

function workspaceProxies({ text, add }: Source) {
  const proxy = table(text, "let allow = match value {", "_ =>")
  for (const row of proxy.matchAll(/([^\n]+) => "([A-Z, ]+)"/g)) {
    for (const [, path] of row[1]?.matchAll(/"(\/[^"]+)"/g) ?? []) {
      for (const method of row[2]?.split(", ") ?? []) add(method + ":" + conversation + path, row[0])
    }
  }
}

function forwarding({ text, add }: Source) {
  const plan = JSON.parse(table(text, '"forwarding" => r#"', '"#')) as {
    intake: { name: string }; workspace: string; operations: Record<string, unknown>
    deletion: { method: string }; permission: { method: string; name: string }
  }
  for (const op of Object.keys(plan.operations)) add(`forward:${conversation}/${plan.workspace}/${op}`, `"${op}":{"query"`)
  add(`forward:${conversation}/${plan.intake.name}`, `"intake":{"name"`)
  add(`${plan.permission.method}:${conversation}/${plan.permission.name}/:id`, '"permission":{"method"')
  add(`${plan.deletion.method}:${conversation}`, '"deletion":{"method"')
  const interactions = JSON.parse(table(text, '"interactions":', "\n            }")) as {
    method: string; kind: string; length: number; action?: string
  }[]
  for (const rule of interactions) {
    const tail = rule.length === 1 ? "" : "/:id" + (rule.action ? "/" + rule.action : "")
    add(`${rule.method}:${conversation}/${rule.kind}${tail}`, `"method":"${rule.method}","kind":"${rule.kind}"`)
  }
  for (const tail of ["", "/:id", "/:id/reply"]) {
    add("GET:" + conversation + "/turns" + tail, "https://conversation/turns" + tail.replace(":id", "$id"))
  }
}

function onboarding({ text, add }: Source) {
  const sections = JSON.parse(table(text, '"sections":', ",\n")) as Record<string, number>
  const methods = JSON.parse(table(text, '"methods":', ",\n")) as Record<number, string>
  const suffixes = JSON.parse(table(text, '"suffixes":', ",\n")) as Record<number, string>
  for (const [name, step] of Object.entries(sections)) {
    const base = "/api/onboarding/" + name
    if (step === 10) add("prefix:" + base + "/", `"${name}":10`)
    else if (step === 30) {
      for (const [index, suffix] of Object.entries(suffixes)) add(methods[Number(index) + 1] + ":" + base + "/" + suffix, `"${index}":"${suffix}"`)
    } else add(methods[step] + ":" + base, `"${name}":${step}`)
  }
}

function provider(load: Read, { text, add }: Source) {
  const host = load("src/provider-channel/routes.ts")
  const adapter = load("src/blood/api-channel-routes.ts")
  if (!host.includes("policy.modelRoute(path, grant)") || !host.includes('if (route === "models") return models(grant, url.pathname)') ||
      !adapter.includes('path === defaults.modelsPath + "/" + grant.alias') || !text.includes('text.starts_with("GET /v1/models")')) {
    throw new Error("Unmapped provider model alias")
  }
  for (const match of text.matchAll(/"([A-Z]+) (\/v1\/[^"]+)"/g)) add(match[1] + ":" + match[2], match[0])
  add("GET:/v1/models/:alias", '"modelsPath":"/v1/models"')
  retained(host, adapter, { text, add })
}

function retained(host: string, adapter: string, { text, add }: Source) {
  if (!host.includes("return await retained(request, env, grant, url.pathname)") ||
      !adapter.includes("request.method !== defaults.methods[action]") ||
      !text.includes('let prefix = "/v1/responses/resp_"') || !text.includes('text.ends_with("/cancel")') ||
      !text.includes('"methods":{"get":"GET","cancel":"POST"}')) throw new Error("Unmapped provider response route")
  add("GET:/v1/responses/:id", 'let prefix = "/v1/responses/resp_"')
  add("POST:/v1/responses/:id/cancel", 'text.ends_with("/cancel")')
}

export function bloodEntries(load: Read) {
  const entries: Entry[] = []
  const scan = (name: string) => source(load, name, entries)
  const worker = scan("worker_routes")
  workerEntries(load, worker)
  globalRoutes(worker)
  conversationRoutes(worker)
  forwarding(worker)
  onboarding(scan("onboarding"))
  provider(load, scan("channel_routes"))
  const names = scan("agent_name_route")
  for (const match of names.text.matchAll(/bytes_equal_text\(operation, "([A-Z]+) ([^"]+)"\)/g)) names.add(match[1] + ":" + match[2], match[0])
  const team = scan("workspace_team_route")
  for (const match of team.text.matchAll(/"([A-Z]+) ([^"]+)" =>/g)) team.add(match[1] + ":/api/workspace/" + match[2], match[0])
  const pipeline = scan("message_pipeline")
  const modes = table(pipeline.text, "priv fn mp_delivery_ok(", " { return false }")
  for (const match of modes.matchAll(/mode != "([^"]+)"/g)) pipeline.add("delivery:http:" + match[1], match[0])
  const native = scan("native_check_tools")
  for (const match of native.text.matchAll(/let (\w+)_name: str = if writer \{ "([^"]+)" \} else \{ "([^"]+)" \}/g)) {
    for (const name of [match[2], match[3]]) native.add("tool:" + name, match[0])
  }
  const jobs = scan("job_descriptors")
  for (const match of jobs.text.matchAll(/if kind == "([^"]+)" \{ return \.Some\("([^"]+)"\) \}/g)) jobs.add("job:" + match[1] + "/" + match[2], match[0])
  return entries
}
