import { afterEach, expect, test } from "bun:test"
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspect, type Transport } from "../integrations/harness/connect"

const origin = "https://harness.invalid"
const runID = "4e5411d8-29d3-41fd-82a0-be016df6f3d3"
const token = "only-a-fixture-no-real-credentials-" + crypto.randomUUID()
const expectedBaseCommit = "a".repeat(40)
const hash = "f".repeat(64)
const tools = ["branch_status", "cancel_branch", "list_branches", "read_branch", "start_branch"]
  .map(name => ({ name, annotations: { readOnlyHint: ["branch_status", "list_branches"].includes(name) } }))
const branch = (slot: string) => ({ slot, expectedBaseCommit, workingBranch: "aboiteau/" + hash + "/" + slot })
const grant = {
  runID, repository: "https://github.com/example/fixture", baseBranch: "main", expectedBaseCommit,
  expiresAt: new Date(Date.now() + 3600000).toISOString(), branches: [branch("tests"), branch("docs")],
}

function fixture(options: { scope?: object; status?: object; tools?: unknown; sse?: boolean } = {}) {
  const seen: string[] = []
  const request: Transport = async (url, init) => {
    expect(url).toBe(origin + "/mcp/branches")
    expect(init.redirect).toBe("manual")
    expect(new Headers(init.headers).get("Authorization")).toBe("Bearer " + token)
    const { method, id, params } = JSON.parse(String(init.body))
    seen.push(params.name ?? method)
    const status = { ...branch(params.arguments?.slot), status: "unused", baseCommit: null, ...options.status }
    const structuredContent = params.name === "list_branches" ? { ...grant, ...options.scope } : status
    const result = method === "tools/list" ? { tools: options.tools ?? tools } : { structuredContent }
    const raw = JSON.stringify({ jsonrpc: "2.0", id, result })
    return options.sse ? new Response("event: message\r\ndata: " + raw + "\r\n\r\n", { headers: { "content-type": "text/event-stream" } })
      : new Response(raw, { headers: { "content-type": "application/json; charset=utf-8" } })
  }
  return { request, seen }
}

test("doctor and reconnect use read-only MCP and tolerate rotation with reordered slots", async () => {
  const check = fixture()
  const report = await inspect(origin + "/", token, undefined, check.request)
  expect(check.seen).toEqual(["tools/list", "list_branches", "branch_status", "branch_status"])
  const next = fixture({ sse: true, scope: { branches: [...grant.branches].reverse(), expiresAt: "2099-01-01T00:00:00Z" } })
  const resumed = await inspect(origin, token, report.scope, next.request)
  expect(resumed.scope).toBe(report.scope)
  expect(resumed.branches.map(row => row.slot)).toEqual(["docs", "tests"])
  expect(next.seen).toEqual(check.seen)
})

test("a rotated grant cannot silently change the run, scope or pinned commit", async () => {
  const original = await inspect(origin, token, undefined, fixture().request)
  const wrongHost = fixture()
  await expect(inspect("https://other.invalid", token, original.scope, wrongHost.request)).rejects.toThrow("Origin changed")
  expect(wrongHost.seen).toHaveLength(0)
  const other = "b".repeat(40)
  for (const scope of [{ runID: crypto.randomUUID() }, { repository: "https://github.com/example/other" },
    { branches: [branch("tests")] }, { baseBranch: "develop" },
    { expectedBaseCommit: other, branches: grant.branches.map(item => ({ ...item, expectedBaseCommit: other })) }]) {
    const changed = fixture({ scope })
    await expect(inspect(origin, token, original.scope, changed.request)).rejects.toThrow("Scope changed")
    expect(changed.seen).toEqual(["tools/list", "list_branches"])
  }
})

test("rejects broad connectors, malformed grants, mismatched receipts and foreign Work links", async () => {
  const claimed = { status: "claimed", turn: { id: "turn", state: "running", progress: "running", attention: null } }
  for (const setup of [
    { tools: [...tools, { name: "submit" }] }, { tools: tools.map(({ name }) => ({ name })) },
    { scope: { branches: [branch("tests"), branch("tests")] } }, { scope: { expiresAt: "2000-01-01T00:00:00Z" } },
    { status: { status: "unused", turn: { id: "unexpected" } } }, { status: { status: "unused", baseCommit: expectedBaseCommit } },
    { status: { baseCommit: "b".repeat(40) } }, { status: { slot: "docs-other" } },
    { status: { ...claimed, workURL: "https://other.invalid/workspace/?turn=turn" } },
  ]) {
    await expect(inspect(origin, token, undefined, fixture(setup).request)).rejects.toThrow()
  }
})

test("only checks trusted HTTPS origins, never follows a redirect or includes its body in errors", async () => {
  const calls: string[] = []
  const hook: Transport = async (url, init) => {
    calls.push(url)
    expect(init.redirect).toBe("manual")
    return new Response(token, { status: 307, headers: { location: "https://another.invalid" } })
  }
  for (const destination of ["http://example.invalid", origin + "/mcp", origin + "#x", origin + "?query", "https://user@host.invalid"]) {
    await expect(inspect(destination, token, undefined, hook)).rejects.toThrow("HTTPS origin")
  }
  expect(calls).toHaveLength(0)
  await expect(inspect(origin, token, undefined, hook)).rejects.toThrow("Redirects are not followed")
  expect(calls).toEqual([origin + "/mcp/branches"])
})

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function sandbox() {
  const cwd = mkdtempSync(join(tmpdir(), "branch session-"))
  roots.push(cwd)
  copyFileSync(join(import.meta.dir, "../integrations/harness/connect.ts"), join(cwd, "connect.ts"))
  const config = join(cwd, "config.toml")
  writeFileSync(config, "existing=true\n")
  // Replace fetch before loading the standalone CLI. PATH has only the synthetic client.
  const preloader = `
    const scope = ${JSON.stringify(grant)};
    globalThis.fetch = async (url, init) => {
      if (url !== "${origin}/mcp/branches" || init.redirect !== "manual") throw new Error("Unexpected network");
      const {id, params, method} = JSON.parse(init.body);
      const mode = process.env.FIXTURE;
      if (mode === "error") throw new Error(process.env.ABOITEAU_BRANCH_TOKEN);
      if (mode === "echo") scope.baseBranch = process.env.ABOITEAU_BRANCH_TOKEN;
      if (mode === "denied") return new Response(process.env.ABOITEAU_BRANCH_TOKEN, { status: 401 });
      const slot = scope.branches.find(item => item.slot === params.arguments?.slot);
      const receipt = { ...slot, status: mode === "missing" ? "unavailable" : "unused", baseCommit: null };
      const structuredContent = params.name === "list_branches" ? scope : receipt;
      const result = method === "tools/list" ? { tools: ${JSON.stringify(tools)} } : { structuredContent };
      return Response.json({ jsonrpc: "2.0", id, result });
    };
  `
  writeFileSync(join(cwd, "fixture.mjs"), preloader)
  const client = `#!/bin/sh
[ -n "$ABOITEAU_BRANCH_TOKEN" ] && [ -z "$OPERATOR_TOKEN" ] && [ -z "$ABOITEAU_API_KEY" ] && [ -z "$API_TOKEN" ] && [ -z "$MCP_TOKEN" ] || exit 8
printf '%s\\n' "$@" > client.args
exit 0
`
  for (const name of ["codex", "claude"]) writeFileSync(join(cwd, name), client, { mode: 0o700 })
  return { cwd, config, run(args: string[], mode = "ok", grantToken = token) {
    const node = Bun.which("node")
    if (!node) throw new Error("Node.js is required")
    const env = { PATH: cwd, HOME: cwd, CODEX_HOME: cwd, CLAUDE_CONFIG_DIR: cwd, FIXTURE: mode,
      ABOITEAU_BRANCH_TOKEN: grantToken, OPERATOR_TOKEN: "operator", ABOITEAU_API_KEY: "tenant", API_TOKEN: "operator", MCP_TOKEN: "operator" }
    const result = Bun.spawnSync([node, "--import", "./fixture.mjs", "connect.ts", ...args], { env, cwd })
    const output = result.stdout.toString()
    const error = result.stderr.toString()
    expect((output + error).includes(token)).toBe(false)
    return { code: result.exitCode, output, error }
  } }
}

test("standalone launcher overlays one client session without writing a profile or exposing credentials", () => {
  const { cwd, config, run } = sandbox()
  const initial = readdirSync(cwd)
  const doctor = run(["doctor", origin])
  expect(doctor.code).toBe(0)
  const report = JSON.parse(doctor.output)
  expect(run(["reconnect", origin, report.scope]).output).toBe(doctor.output)
  expect(readdirSync(cwd)).toEqual(initial)
  for (const client of ["codex", "claude"]) {
    expect(run([client, origin, report.scope]).code).toBe(0)
    const args = readFileSync(join(cwd, "client.args"), "utf8")
    expect(args.includes(token)).toBe(false)
    expect(args).toContain("ABOITEAU_BRANCH_TOKEN")
    expect(args).toContain(origin + "/mcp/branches")
    const name = "aboiteau-" + report.scope.slice(-12)
    if (client === "claude") {
      const values = args.trim().split("\n")
      expect(values).toEqual(["--mcp-config", expect.any(String), "--strict-mcp-config"])
      expect(JSON.parse(values[1] ?? "")).toEqual({ mcpServers: { [name]: {
        type: "http", url: origin + "/mcp/branches", headers: { Authorization: "Bearer ${ABOITEAU_BRANCH_TOKEN}" },
      } } })
    } else {
      expect(args.trim().split("\n")).toEqual(["--no-daemon", "-c", 'mcp_servers.' + name + '.url="' + origin + '/mcp/branches"',
        "-c", 'mcp_servers.' + name + '.bearer_token_env_var="ABOITEAU_BRANCH_TOKEN"'])
    }
    expect(readFileSync(config, "utf8")).toBe("existing=true\n")
    expect(readdirSync(cwd).sort()).toEqual([...initial, "client.args"].sort())
  }
})

test("failed checks, lost receipts and unconfirmed launches leave the client untouched", () => {
  const { cwd, run } = sandbox()
  const files = readdirSync(cwd)
  const scope = JSON.parse(run(["doctor", origin]).output).scope
  for (const mode of ["denied", "missing", "error", "echo"]) expect(run(["codex", origin, scope], mode).code).toBe(1)
  expect(run(["codex", origin, scope], "ok", "").code).toBe(1)
  expect(run(["doctor", origin], "echo").code).toBe(1)
  expect(run(["reconnect", origin]).code).toBe(1)
  expect(run(["codex", origin]).code).toBe(1)
  expect(readdirSync(cwd)).toEqual(files)
})
