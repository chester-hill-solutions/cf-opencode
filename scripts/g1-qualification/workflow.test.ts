import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const workflow = readFileSync(
  resolve(import.meta.dir, "../../.github/workflows/g1-deployed-qualification.yml"), "utf8",
)

function stepIndex(name: string): number {
  return workflow.indexOf(`      - name: ${name}`)
}

describe("G1 deployed qualification workflow", () => {
  test("is manual workflow_dispatch with a required confirm input gate", () => {
    expect(workflow).toContain("workflow_dispatch:")
    expect(workflow).toContain("confirm:")
    expect(workflow).toContain("required: true")
    expect(workflow).toContain("run-disposable-g1-qualification")
    expect(workflow).toContain("if: inputs.confirm == 'run-disposable-g1-qualification'")
    expect(workflow).toContain("teardown_only:")
    expect(workflow).not.toContain("push:")
    expect(workflow).not.toContain("pull_request:")
  })

  test("uses a protected staging environment and staging-only credentials", () => {
    expect(workflow).toContain("environment: g1-staging-qualification")
    expect(workflow).toContain("CLOUDFLARE_API_TOKEN: ${{ secrets.G1_STAGING_API_TOKEN }}")
    expect(workflow).toContain("CLOUDFLARE_ACCOUNT_ID: ${{ vars.G1_STAGING_ACCOUNT_ID }}")
    for (const forbidden of [
      "secrets.CLOUDFLARE_API_TOKEN", "vars.CLOUDFLARE_ACCOUNT_ID",
      "vars.G1_STAGING_D1_ID", "ad5ec479b9a421faa2ed06c3d1c2b23a",
      "7023d3e6-4a0d-4329-9bf9-c406f8d84fd2", "cf-opencode-checkpoints",
    ]) {
      expect(workflow).not.toContain(forbidden)
    }
    expect(workflow).toContain("G1_OPERATOR_TOKEN: ${{ secrets.G1_OPERATOR_TOKEN }}")
    expect(workflow).toContain("G1_VAULT_MASTER_KEY: ${{ secrets.G1_VAULT_MASTER_KEY }}")
    expect(workflow).toContain("G1_BETTER_AUTH_SECRET: ${{ secrets.G1_BETTER_AUTH_SECRET }}")
    expect(workflow).toContain("G1_PROVIDER_SPEND_CAP_USD: \"0\"")
    expect(workflow).toContain("G1_TENANCY_MODE: strict")
  })

  test("runs repo preflight, dry-run, provisioning/deploy, deployed preflight and suites in order", () => {
    const preflightAt = stepIndex("Preflight production guard and offline core tests")
    const deployAt = stepIndex("Provision and deploy disposable staging")
    const verifyAt = stepIndex("Verify deployed staging preflight")
    const runAt = stepIndex("Run deployed G1 qualification suites")
    expect(preflightAt).toBeGreaterThan(-1)
    expect(deployAt).toBeGreaterThan(preflightAt)
    expect(verifyAt).toBeGreaterThan(deployAt)
    expect(runAt).toBeGreaterThan(verifyAt)
    const preflight = workflow.slice(preflightAt, deployAt)
    expect(preflight).toContain("bun scripts/g1-qualification/preflight.ts --repo-only")
    expect(preflight).toContain("bun test scripts/g1-qualification/*.test.ts")
    expect(preflight).toContain("bun scripts/g1-qualification/staging-deploy.ts --dry-run")
    const deploy = workflow.slice(deployAt, verifyAt)
    expect(deploy).toContain("bun scripts/g1-qualification/staging-deploy.ts --deploy")
    const verify = workflow.slice(verifyAt, runAt)
    expect(verify).toContain("bun scripts/g1-qualification/preflight.ts")
    expect(workflow.slice(runAt)).toContain("bun scripts/g1-qualification/run.ts")
    expect(workflow).not.toContain("cf deploy")
    expect(workflow).not.toContain("wrangler deploy")
    expect(workflow).not.toContain("npm install")
    expect(workflow).not.toContain("npx ")
  })

  test("always tears down staging resources before uploading finalized receipts", () => {
    const runAt = stepIndex("Run deployed G1 qualification suites")
    const cleanupAt = stepIndex("Cleanup disposable staging resources")
    const uploadAt = stepIndex("Upload allowlisted redacted receipts")
    expect(cleanupAt).toBeGreaterThan(runAt)
    expect(uploadAt).toBeGreaterThan(cleanupAt)
    const cleanup = workflow.slice(cleanupAt, uploadAt)
    expect(cleanup).toContain("if: ${{ always() }}")
    expect(cleanup).toContain("bun scripts/g1-qualification/preflight.ts --repo-only")
    expect(cleanup).toContain("bun scripts/g1-qualification/staging-deploy.ts --teardown")
    expect(cleanup).toContain("bun scripts/g1-qualification/finalize-receipts.ts")
    expect(cleanup).toContain('rm -rf ".wrangler/g1-staging/$G1_RUN_ID"')
    const upload = workflow.slice(uploadAt)
    expect(upload).toContain("if: ${{ always() }}")
    expect(upload).toContain("g1-*.json")
    expect(workflow).not.toContain("continue-on-error: true")
  })
})
