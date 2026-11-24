import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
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
      if (url.pathname.endsWith(`${WORKSPACE_SOURCE_CHECKPOINT}/patch`)) {
        const sha256 = await sourceCheckpointSHA256(patch)
        return new Response(patch, { headers: { "x-aboiteau-source-sha256": sha256 } })
      }
      if (url.pathname.includes("/waiting/turns/")) {
        return Response.json({ turn: { state: "queued", attention: url.pathname.split("/").at(-1) } })
      }
      return Response.json({ ok: true, path: url.pathname })
    },
  })
  baseUrl = `http://localhost:${server.port}`
})

afterAll(() => server.stop(true))

const api = () => client({ baseUrl, token: "test-token" })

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

  test("run requires credentials and a conversation", async () => {
    await expect(run(["status"], { env: {} })).rejects.toThrow("CF_OPENCODE_URL and API_TOKEN")
    await expect(run(["status"], { env: { url: baseUrl, token: "t" } })).rejects.toThrow("--conversation")
  })

  test("run dispatches submit through the client", async () => {
    const payload = await run(["submit", "--conversation", "c", "--text", "work"], {
      env: { url: baseUrl, token: "t" },
    })
    expect(payload).toMatchObject({ ok: true, path: "/api/conversations/c/messages" })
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
      await expect(run([...argv, "--text", "other"], options)).rejects.toThrow("exactly one of --text or --file")
      await expect(run(["submit", "--conversation", "repo:work"], options)).rejects.toThrow("exactly one of --text or --file")
      await expect(run(argv.slice(0, -1), options)).rejects.toThrow("--model is required")
    } finally {
      await rm(directory, { recursive: true, force: true })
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
