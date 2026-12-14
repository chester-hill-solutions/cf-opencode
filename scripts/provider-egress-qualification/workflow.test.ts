import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const workflow = readFileSync(new URL("../../.github/workflows/r1-7a-native-outbound-proof.yml", import.meta.url), "utf8")

describe("native outbound proof workflow", () => {
  test("waits for the workers.dev route to serve the worker before prepare", () => {
    const waitAt = workflow.indexOf("Wait for disposable worker route")
    const prepareAt = workflow.indexOf("Run prepare, verify and cleanup")
    expect(waitAt).toBeGreaterThan(-1)
    expect(prepareAt).toBeGreaterThan(waitAt)
    expect(workflow).toContain("error code: 1042")
    expect(workflow).toContain('"error":"unauthorized"')
  })

  test("posts empty bodies to the qualification handler", () => {
    expect(workflow).not.toContain("-d '{}'")
    expect(workflow).not.toContain('content-type: application/json')
    expect(workflow.match(/--data ''/g)?.length).toBe(2)
  })

  test("force-deletes the disposable worker during cleanup", () => {
    expect(workflow).toContain('cf workers delete "${{ steps.deploy.outputs.name }}" --force || true')
  })
})
