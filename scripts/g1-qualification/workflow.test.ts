import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const workflow = readFileSync(
  resolve(import.meta.dir, "../../.github/workflows/g1-deployed-qualification.yml"), "utf8",
)

describe("G1 deployed qualification workflow", () => {
  test("is manual workflow_dispatch with a required confirm input gate", () => {
    expect(workflow).toContain("workflow_dispatch:")
    expect(workflow).toContain("confirm:")
    expect(workflow).toContain("required: true")
    expect(workflow).toContain("run-disposable-g1-qualification")
    expect(workflow).toContain("if: inputs.confirm == 'run-disposable-g1-qualification'")
    expect(workflow).not.toContain("push:")
    expect(workflow).not.toContain("pull_request:")
  })

  test("uses a protected environment and preflight production guard before suites", () => {
    expect(workflow).toContain("environment: g1-staging-qualification")
    const preflightAt = workflow.indexOf("Preflight production guard and offline core tests")
    const runAt = workflow.indexOf("Run deployed G1 qualification suites")
    expect(preflightAt).toBeGreaterThan(-1)
    expect(runAt).toBeGreaterThan(preflightAt)
    const preflight = workflow.slice(preflightAt, runAt)
    expect(preflight).toContain("bun scripts/g1-qualification/preflight.ts")
    expect(preflight).toContain("bun test scripts/g1-qualification/*.test.ts")
    expect(workflow).not.toContain("cf deploy")
    expect(workflow).not.toContain("wrangler deploy")
  })

  test("always cleans up exact staging resources after the suites", () => {
    const runAt = workflow.indexOf("Run deployed G1 qualification suites")
    const uploadAt = workflow.indexOf("Upload allowlisted redacted receipts")
    const cleanupAt = workflow.indexOf("Cleanup disposable staging resources")
    expect(uploadAt).toBeGreaterThan(runAt)
    expect(cleanupAt).toBeGreaterThan(uploadAt)
    const cleanup = workflow.slice(cleanupAt)
    expect(cleanup).toContain("if: ${{ always() }}")
    expect(cleanup).toContain("bun scripts/g1-qualification/preflight.ts --repo-only")
    expect(cleanup).toContain("bun scripts/g1-qualification/preflight.ts >/dev/null")
    expect(cleanup).toContain('cf workers delete "$G1_STAGING_WORKER_NAME" --force || true')
    expect(cleanup).toContain('cf containers applications list --name "$CONTAINER_NAME"')
    expect(cleanup).toContain('cf containers applications delete "$APP_ID" --force || true')
    expect(cleanup).toContain('cf d1 delete "$G1_STAGING_D1_ID" --force || true')
    expect(cleanup).toContain('cf r2 buckets delete "$G1_STAGING_R2_BUCKET" --force || true')
    expect(cleanup).toContain("cleanup unconfirmed")
    expect(workflow).not.toContain("continue-on-error: true")
  })
})
