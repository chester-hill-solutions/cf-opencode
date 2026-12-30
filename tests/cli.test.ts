import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { client, CliError } from "../tools/cli/client"
import { run } from "../tools/cli/main"
import { workspacePatchHeader } from "../src/workspace-patch"
import { sourceCheckpointSHA256, WORKSPACE_SOURCE_CHECKPOINT } from "../src/workspace-source-checkpoint"

/**
 * R1-4c: the reference client talks only to the public HTTP surface. These
 * tests pin the request shapes and the error mapping without a Worker.
 */

interface Seen {
  method: string
  path: string
  authorization: string | null
  body?: unknown
}

let server: ReturnType<typeof Bun.serve>
let baseUrl = ""
const seen: Seen[] = []
const revision = { base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40) }
const patch = new TextEncoder().encode(workspacePatchHeader("https://github.com/example/recovery", revision))

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const body = request.method === "POST" ? await request.json().catch(() => undefined) : undefined
      seen.push({
        method: request.method,
        path: url.pathname,
        authorization: request.headers.get("authorization"),
        body,
      })
      if (url.pathname.includes("/conflict/")) {
        return Response.json({ error: "idempotency_conflict", turnID: "turn_1" }, { status: 409 })
      }
      if (url.pathname.includes("/limited/")) {
        return Response.json(
          { error: { code: "RATE_LIMITED", message: "Too many requests, please try again later." } },
          { status: 429, headers: { "retry-after": "60" } },
        )
      }
      if (url.pathname.endsWith(`${WORKSPACE_SOURCE_CHECKPOINT}/patch`)) {
        const sha256 = await sourceCheckpointSHA256(patch)
        return new Response(patch, { headers: { "x-aboiteau-source-sha256": sha256 } })
      }
      if (url.pathname.includes("/waiting/turns/")) {
        return Response.json({ turn: { state: "queued", attention: url.pathname.split("/").at(-1) } })
      }
      if (url.pathname.endsWith("/turns/turn_missing")) return Response.json({ error: "unknown_turn" }, { status: 404 })
      return Response.json({ ok: true, path: url.pathname })
    },
  })
  baseUrl = `http://localhost:${server.port}`
})

afterAll(() => server.stop(true))

const api = () => client({ baseUrl, token: "test-token" })

async function issueCli() {
  const directory = await mkdtemp(join(tmpdir(), "aboiteau-cli-gh-"))
  const gh = join(directory, "gh")
  const ghLog = join(directory, "gh.log")
  const tokenState = join(directory, "gh-token-state")
  const promptState = join(directory, "gh-prompt-state")
  const requests: Seen[] = []
  try {
    await writeFile(gh, [
      "#!/bin/sh",
      'printf "%s\\n" "$@" >> "$GH_LOG"',
      'printf "%s" "${ABOITEAU_API_KEY+present}" > "$GH_TOKEN_STATE"',
      'printf "%s" "$GH_PROMPT_DISABLED" > "$GH_PROMPT_STATE"',
      'if [ "$GH_EXIT" = "1" ]; then exit 7; fi',
      'printf "%s" "$GH_JSON"',
    ].join("\n"))
    await chmod(gh, 0o755)
    const loopback = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname
        const body = await request.json().catch(() => undefined)
        requests.push({ method: request.method, path, authorization: request.headers.get("authorization"), body })
        return Response.json({ ok: true, path })
      },
    })
    const submit = async (args: string[], extraEnv: Record<string, string> = {}) => {
      const proc = Bun.spawn([process.execPath, "tools/cli/main.ts", "submit", "--conversation", "issue-conv", ...args], {
        cwd: process.cwd(),
        env: {
          CF_OPENCODE_URL: loopback.url.origin, ABOITEAU_API_KEY: "private-api-token",
          PATH: directory, GH_LOG: ghLog, GH_TOKEN_STATE: tokenState, GH_PROMPT_STATE: promptState, ...extraEnv,
        },
        stdout: "pipe", stderr: "pipe",
      })
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text(),
      ])
      expect(proc.signalCode).toBeFalsy()
      return { exitCode, stdout, stderr }
    }
    const invoke = async (url: string, env: Record<string, string>) => {
      const result = await submit(["--issue", url, "--key", "issue-key", "--model", "provider/model", "--delivery", "steer"], env)
      const args = await readFile(ghLog, "utf8")
      await rm(ghLog)
      expect(await readFile(tokenState, "utf8")).toBe("")
      expect(await readFile(promptState, "utf8")).toBe("1")
      return { ...result, args }
    }
    return {
      requests, submit, invoke, ghLog,
      async [Symbol.asyncDispose]() {
        await loopback.stop(true)
        await rm(directory, { recursive: true, force: true })
      },
    }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

describe("reference client", () => {
  test("submits to the messages route with the bearer token", async () => {
    await api().submit("conv:1", { text: "work", idempotencyKey: "k1" })
    expect(seen.at(-1)).toEqual({
      method: "POST",
      path: "/api/conversations/conv%3A1/messages",
      authorization: "Bearer test-token",
      body: { text: "work", idempotencyKey: "k1" },
    })
  })

  test("uses the turn and question routes", async () => {
    await api().status("c", "turn_1")
    await api().reply("c", "turn_1")
    await api().cancel("c", "turn_1")
    await api().questions("c")
    await api().answer("c", "q1", { decision: "once" })
    expect(seen.slice(-5).map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      "GET /api/conversations/c/turns/turn_1",
      "GET /api/conversations/c/turns/turn_1/reply",
      "POST /api/conversations/c/turns/turn_1/cancel",
      "GET /api/conversations/c/questions",
      "POST /api/conversations/c/questions/q1",
    ])
  })

  test("maps contract errors to a status and code", async () => {
    const failed = await api().submit("conflict", { text: "x" }).catch((error: unknown) => error) as CliError
    expect(failed).toBeInstanceOf(CliError)
    expect(failed.status).toBe(409)
    expect(failed.code).toBe("idempotency_conflict")
  })

  test("surfaces nested contract error codes and Retry-After", async () => {
    const failed = await api().submit("limited", { text: "x" }).catch((error: unknown) => error) as CliError
    expect(failed).toBeInstanceOf(CliError)
    expect(failed.status).toBe(429)
    expect(failed.code).toBe("RATE_LIMITED")
    expect(failed.retryAfter).toBe("60")
  })

  test("run requires credentials and a conversation", async () => {
    await expect(run(["status"], { env: {} })).rejects.toThrow("CF_OPENCODE_URL and ABOITEAU_API_KEY")
    await expect(run(["status"], { env: { url: baseUrl, token: "t" } })).rejects.toThrow("--conversation")
  })

  test("links to a verified exact turn without carrying credentials", async () => {
    const options = { env: { url: baseUrl, token: "test-secret" } }
    expect(await run(["link", "--conversation", "tenant:work.1", "--turn", "turn_1"], options)).toEqual({
      conversation: "tenant:work.1", turnID: "turn_1",
      url: `${baseUrl}/workspace/?conversation=tenant%3Awork.1&turn=turn_1`,
    })
    expect(seen.at(-1)).toMatchObject({
      method: "GET", path: "/api/conversations/tenant%3Awork.1/turns/turn_1", authorization: "Bearer test-secret",
    })
    await expect(run(["link", "--conversation", "work", "--turn", "turn_missing"], options)).rejects.toThrow("unknown_turn")
    const count = seen.length
    await expect(run(["link", "--conversation", "..", "--turn", "turn_1"], options)).rejects.toThrow("valid conversation")
    expect(seen).toHaveLength(count)
  })

  test("run dispatches submit through the client", async () => {
    const payload = await run(["submit", "--conversation", "c", "--text", "work"], {
      env: { url: baseUrl, token: "t" },
    })
    expect(payload).toMatchObject({ ok: true, path: "/api/conversations/c/messages" })
    expect(seen.at(-1)?.body).toEqual({ text: "work" })
  })

  test("submit rejects a missing or empty --key value before sending work", async () => {
    const options = { env: { url: baseUrl, token: "t" } }
    const args = ["submit", "--conversation", "c", "--text", "work", "--key"]
    const count = seen.length
    for (const rest of [[], [""], ["--delivery", "interrupt"]]) {
      await expect(run([...args, ...rest], options)).rejects.toThrow("--key is required")
    }
    const submit = ["submit", "--conversation", "c"]
    await expect(run([...submit, "--file", "missing-fixture.md", "--key", ""], options)).rejects.toThrow("--key is required")
    await expect(run([...submit, "--issue", "invalid-issue", "--key"], options)).rejects.toThrow("--key is required")
    expect(seen).toHaveLength(count)
    const key = "Case:preserved_9-2"
    await run([...args, key], options)
    expect(seen.at(-1)?.body).toEqual({ text: "work", idempotencyKey: key })
  })

  test("submit rejects --key= syntax and repeated keys before resolving any source", async () => {
    const options = { env: { url: baseUrl, token: "t" } }
    const args = ["submit", "--conversation", "c"]
    const count = seen.length
    for (const source of [["--text", "work"], ["--file", "missing-fixture.md"], ["--issue", "invalid-issue"]]) {
      for (const flags of [["--key="], ["--key=abc"], ["--key", "A", "--key=B"]]) {
        await expect(run([...args, ...source, ...flags], options)).rejects.toThrow("Use --key <value> with a space")
      }
      for (const flags of [["A", "--key", "B"], ["A", "--key", "A"], ["", "--key", "B"], ["--key", "B"], ["A", "--key"]]) {
        await expect(run([...args, ...source, "--key", ...flags], options)).rejects.toThrow("Use --key <value> only once")
      }
    }
    expect(seen).toHaveLength(count)
  })

  test("submits selected work order details through the existing CLI request", async () => {
    const options = { env: { url: baseUrl, token: "t" } }
    const args = ["submit", "--conversation", "c", "--text", "review the change", "--key", "work-order",
      "--context", " selected ticket ", "--constraints", "only the fixture", "--acceptance-criteria", "check passes"]
    await run(args, options)
    expect(seen.at(-1)?.body).toEqual({
      text: "review the change", idempotencyKey: "work-order",
      workOrder: { context: "selected ticket", constraints: "only the fixture", acceptanceCriteria: "check passes" },
    })
    const count = seen.length
    await expect(run([...args, "--delivery", "steer"], options)).rejects.toThrow("invalid_work_order")
    expect(seen).toHaveLength(count)
  })

  test("submits a Markdown file verbatim with the explicit model and idempotency key", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aboiteau-work-order-"))
    try {
      const text = "# Work order\n\n- Match the reviewed tree.\n"
      const file = join(directory, "work order.md")
      await writeFile(file, text)
      const argv = ["submit", "--conversation", "repo:work", "--file", file, "--key", "work-1", "--model", "provider/explicit"]
      const options = { env: { url: baseUrl, token: "t" } }
      await run(argv, options)
      expect(seen.at(-1)).toMatchObject({ path: "/api/conversations/repo%3Awork/messages", body: { text, idempotencyKey: "work-1", model: "provider/explicit" } })
      await expect(run([...argv, "--text", "other"], options)).rejects.toThrow("exactly one of --text, --file, or --issue")
      await expect(run(["submit", "--conversation", "repo:work"], options)).rejects.toThrow("exactly one of --text, --file, or --issue")
      await expect(run(argv.slice(0, -1), options)).rejects.toThrow("--model is required")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("issue submissions resolve through gh and preserve the CLI request contract", async () => {
    await using cli = await issueCli()
    const submit = async (url: string, requested: string, issue: { title: string; body: string | null; url: string }, text: string) => {
      const before = cli.requests.length
      const result = await cli.invoke(url, { GH_JSON: JSON.stringify(issue) })
      expect(result.exitCode).toBe(0)
      expect(result.args).toBe(`issue\nview\n${requested}\n--json\ntitle,body,url\n`)
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, path: "/api/conversations/issue-conv/messages" })
      expect(cli.requests.slice(before)).toEqual([{
        method: "POST", path: "/api/conversations/issue-conv/messages", authorization: "Bearer private-api-token",
        body: { text, idempotencyKey: "issue-key", model: "provider/model", delivery: "steer" },
      }])
    }
    await submit(
      "https://github.com/Owner/Repo/issues/42/?tab=comments#issuecomment-8",
      "https://github.com/Owner/Repo/issues/42",
      { title: "Resolved title", body: "Resolved body", url: "https://github.com/Canonical/Repo/issues/42" },
      "# Resolved title\n\nSource: https://github.com/Canonical/Repo/issues/42\n\nResolved body",
    )
    const url = "https://github.com/acme/repo/issues/1"
    for (const body of ["", null]) {
      await submit(url, url, { title: "No description", body, url }, "# No description\n\nSource: https://github.com/acme/repo/issues/1")
    }
  })

  test("issue submissions reject invalid arguments before invoking gh or sending work", async () => {
    await using cli = await issueCli()
    for (const args of [
      ["--issue"],
      ["--issue", "https://github.com/acme/repo/issues/1", "--text", "mixed"],
      ["--issue", "https://github.com/acme/repo/issues/1", "--file", "some.md"],
      ["--issue", "https://github.com/acme/repo/issues/1", "--text", "mixed", "--file", "some.md"],
      ["--issue", "https://example.com/acme/repo/issues/1"],
      ["--issue", "http://github.com/acme/repo/issues/1"],
      ["--issue", "https://github.com/acme/repo%2Fmore/issues/1"],
      ["--issue", "https://github.com/acme/repo/pull/1"],
    ]) {
      const result = await cli.submit(args)
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain("--issue")
      expect(cli.requests).toHaveLength(0)
    }
    expect(await Bun.file(cli.ghLog).exists()).toBe(false)
  })

  test("issue submissions send no work when gh fails or returns invalid data", async () => {
    await using cli = await issueCli()
    const failingGhFixtures: Record<string, string>[] = [
      { GH_EXIT: "1" },
      { GH_JSON: "not-json" },
      { GH_JSON: "null" },
      { GH_JSON: JSON.stringify({ title: "", body: "x", url: "https://github.com/a/b/issues/1" }) },
      { GH_JSON: JSON.stringify({ title: "title", body: "x", url: "https://github.com/a/b/issues/2" }) },
    ]
    for (const env of failingGhFixtures) {
      const failure = await cli.invoke("https://github.com/acme/repo/issues/1", env)
      expect(failure.args).toBe("issue\nview\nhttps://github.com/acme/repo/issues/1\n--json\ntitle,body,url\n")
      expect(failure.exitCode).toBe(1)
      expect(cli.requests).toHaveLength(0)
    }
  })

  test("recover-source verifies the selected digest and writes a new file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "aboiteau-recover-cli-"))
    try {
      const output = join(directory, "source.patch")
      const sha256 = await sourceCheckpointSHA256(patch)
      const argv = ["recover-source", "--conversation", "c", "--output", output, "--sha256", sha256]
      const options = { env: { url: baseUrl, token: "t" } }
      await expect(run([...argv.slice(0, -1), "0".repeat(64)], options)).rejects.toThrow("digest mismatch")
      expect(await run(argv, options)).toMatchObject({ ...revision, sha256, output })
      expect(await readFile(output)).toEqual(Buffer.from(patch))
      await expect(run(argv, options)).rejects.toThrow("EEXIST")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("wait returns immediately for permission and settlement blockers", async () => {
    for (const attention of ["approval", "settlement"]) {
      const response = await run(["wait", "--conversation", "waiting", "--turn", attention, "--timeout", "1"], {
        env: { url: baseUrl, token: "t" },
      })
      expect(response).toMatchObject({ turn: { attention }, timedOut: false })
    }
  })
})
