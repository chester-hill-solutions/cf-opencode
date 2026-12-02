import { expect, test } from "bun:test"
import { managedWorkspaceRoute } from "../scripts/managed-workspace-routes"
import { forwardPrivateWorkspaceRequest } from "../src/workspace-peer"
import { MAX_WORKSPACE_REQUEST_BYTES } from "../src/workspace-file-limits"

const peer = "private-fixture-peer"
const origin = "http://127.0.0.1:4003"
const edit = { expected: crypto.randomUUID(), candidate: crypto.randomUUID(), edits: [{ path: "README.md", data: "updated" }] }
const request = (path: string, body: unknown, headers?: Record<string, string>) =>
  new Request("https://workspace" + path, { method: "POST", body: JSON.stringify(body), headers })

test("the private peer forwards only allowed workspace calls to its configured loopback listener", async () => {
  const sent: Request[] = []
  const send = async (input: Request) => { sent.push(input); return new Response() }
  const forward = (path: string, upstream = origin) => forwardPrivateWorkspaceRequest(request(path, {}), upstream, peer, send)
  expect((await forward("/workspace/repository/import")).status).toBe(401)
  expect((await forward("/workspace-head?workspace=other")).status).toBe(404)
  expect((await forward("/workspace-reserve-native-writer")).status).toBe(404)
  for (const target of ["https://example.invalid", "http://127.0.0.1:99888", "http://127.0.0.1:4003/other"]) {
    expect((await forward("/workspace-head", target)).status).toBe(503)
  }
  const tooBig = request("/workspace-edit", "a".repeat(MAX_WORKSPACE_REQUEST_BYTES))
  expect((await forwardPrivateWorkspaceRequest(tooBig, origin, peer, send)).status).toBe(413)
  expect(sent).toHaveLength(0)
  const read = request("/workspace-file", { revisionID: edit.expected, path: "README.md" }, { cookie: "private", authorization: "caller" })
  expect((await forwardPrivateWorkspaceRequest(read, origin, peer, send)).status).toBe(200)
  const [forwarded] = sent
  if (!forwarded) throw new Error("Expected a forwarded workspace request")
  expect(forwarded.url).toBe(origin + "/workspace-file")
  expect(forwarded.redirect).toBe("manual")
  expect(forwarded.headers.get("authorization")).toBe("Bearer " + peer)
  expect(forwarded.headers.has("cookie")).toBe(false)
})

test("malformed, oversized and protected file edits are refused before any Stow access", async () => {
  let opened = 0
  const storage = () => { opened++; throw new Error("unexpected access") }
  const handle = (input: Request) => managedWorkspaceRoute(input, "/workspace-edit", peer, storage)
  expect((await handle(request("/workspace-edit", edit))).status).toBe(401)
  for (const edits of [
    [{ path: ".git/config", data: "protected" }], [{ path: "file", data: "\ud800" }],
    [{ path: "file", data: "é".repeat(8192) }], [{ path: "a", data: "" }, { path: "A", data: "" }],
  ]) {
    const response = await forwardPrivateWorkspaceRequest(request("/workspace-edit", { ...edit, edits }), origin, peer, handle)
    expect(response.status).toBe(400)
  }
  expect(opened).toBe(0)
  const response = await forwardPrivateWorkspaceRequest(request("/workspace-edit", edit), origin, peer, handle)
  expect(response.status).toBe(503)
  expect(opened).toBe(1)
})
