import { expect, test } from "bun:test"
import { DEFAULT_WORKSPACE_CHECK_ARGV } from "../src/workspace-check"
import { parseBrowserWorkspaceCheckRequest } from "../src/workspace-check-request"

const valid = {
  idempotencyKey: crypto.randomUUID(),
  bindingID: "123e4567-e89b-42d3-a456-426614174000",
  commit: "a".repeat(40), tree: "b".repeat(40),
  argv: [...DEFAULT_WORKSPACE_CHECK_ARGV],
}

test("browser check requests accept only exact revision fields and bounded argv", () => {
  expect(parseBrowserWorkspaceCheckRequest(valid)).toEqual(valid)
  expect(parseBrowserWorkspaceCheckRequest({ ...valid, commit: "c".repeat(64), tree: "d".repeat(64) })).toMatchObject({ commit: "c".repeat(64), tree: "d".repeat(64) })
  expect(parseBrowserWorkspaceCheckRequest({ ...valid, argv: ["/bin/sh", "-c", "exit 0"] }).argv).toEqual(["/bin/sh", "-c", "exit 0"])
  const mutations = [
    { ...valid, imageID: `sha256:${"1".repeat(64)}` }, { ...valid, timeoutMs: 1000 },
    { ...valid, target: "bound_base" }, { ...valid, expectedBindingID: valid.bindingID },
    { ...valid, requestID: crypto.randomUUID() }, { ...valid, extra: true },
    { ...valid, idempotencyKey: "not-a-uuid" }, { ...valid, bindingID: "not-a-binding" },
    { ...valid, commit: "main" }, { ...valid, tree: "b".repeat(64) },
    { ...valid, argv: [] }, { ...valid, argv: ["--eval", "x"] }, { ...valid, argv: ["bun", "SECRET\n"] },
  ]
  for (const input of mutations) expect(() => parseBrowserWorkspaceCheckRequest(input)).toThrow("invalid or unsupported")
  for (const input of [null, [], {}, { ...valid, idempotencyKey: undefined }]) {
    expect(() => parseBrowserWorkspaceCheckRequest(input)).toThrow("invalid or unsupported")
  }
})
