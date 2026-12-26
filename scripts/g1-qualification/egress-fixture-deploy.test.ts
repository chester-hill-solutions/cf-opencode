import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { readStagingDeployConfig } from "./staging-config"
import {
  FIXTURE_ARTIFACT_DIR, planFixture, renderFixtureCloudflareConfig, renderFixtureSecrets,
  runFixtureDeploy, runFixtureTeardown,
} from "./egress-fixture-deploy"
import { FakeCfRunner, FakeStagingFiles, STAGING_IMAGES, STAGING_RUN_ID, stagingEnv } from "./staging-fakes"

const root = resolve(import.meta.dir, "../..")

function fixturePlan(overrides: Partial<Parameters<typeof planFixture>[0]> = {}) {
  return planFixture({
    root, runID: "g1q-r17test-abc123", accountID: "staging-account-0001",
    stagingURL: "https://g1q-r17test-worker.workers.dev", images: STAGING_IMAGES,
    profile: "custom-1cpu-2gib", commit: "a".repeat(40), sharedAccountApproved: false,
    ...overrides,
  })
}

describe("R1-7 disposable staging fixture deploy", () => {
  test("plans run-scoped fixture names, refuses production resources and insecure URLs", () => {
    const plan = fixturePlan()
    expect(plan.workerName).toBe("g1q-r17test-abc123-egress")
    expect(plan.containerName).toBe("g1q-r17test-abc123-egress-c")
    expect(plan.fixtureURL).toBe("https://g1q-r17test-abc123-egress.workers.dev")
    expect(() => fixturePlan({ accountID: "ad5ec479b9a421faa2ed06c3d1c2b23a" })).toThrow("production_account")
    expect(fixturePlan({ accountID: "ad5ec479b9a421faa2ed06c3d1c2b23a", sharedAccountApproved: true }).workerName)
      .toBe("g1q-r17test-abc123-egress")
    expect(() => fixturePlan({ runID: "bad" })).toThrow("run_scoped_name_required")
    expect(() => fixturePlan({ stagingURL: "https://example.com/worker" })).toThrow("fixture_url_unavailable")
    expect(() => fixturePlan({ profile: "standard-1" })).toThrow("invalid_env")
  })

  test("renders candidate images, source hashes and secret bindings without embedding secrets", () => {
    const plan = fixturePlan()
    const config = renderFixtureCloudflareConfig(plan, { control: "1".repeat(64), provider: "2".repeat(64) })
    expect(config).toContain(plan.baseImage)
    expect(config).toContain(plan.eventedImage)
    expect(config).toContain("EXPECTED_CONTROL_SERVER_SHA256")
    expect(config).toContain("OPERATOR_TOKEN: bindings.secret()")
    expect(config).toContain("QualificationGitEgress: exports.worker()")
    expect(config).toContain("EgressFixtureDo: exports.durableObject")
    const secrets = renderFixtureSecrets({
      operatorToken: "fixture-operator-token-1234567890",
      providerSecret: "R1_7A_UPSTREAM_" + "a".repeat(40),
      gitSecret: "R1_7G_UPSTREAM_" + "b".repeat(40),
    })
    expect(JSON.parse(secrets).OPERATOR_TOKEN).toBe("fixture-operator-token-1234567890")
    expect(() => renderFixtureSecrets({ operatorToken: "short", providerSecret: "bad", gitSecret: "bad" }))
      .toThrow("fixture_secret_invalid")
  })

  test("dry-run returns staging vars and writes no files or cf calls", async () => {
    const runner = new FakeCfRunner()
    const files = new FakeStagingFiles()
    const result = await runFixtureDeploy({
      root, plan: fixturePlan(), operatorToken: "fixture-operator-token-1234567890",
      providerSecret: "R1_7A_UPSTREAM_" + "a".repeat(40), gitSecret: "R1_7G_UPSTREAM_" + "b".repeat(40),
      sharedAccountApproved: false, runner, files, dryRun: true,
    })
    expect(result.ok).toBe(true)
    expect(result.dryRun).toBe(true)
    expect(result.stagingVars?.WORKSPACE_PINNED_STARTS).toBe("true")
    expect(runner.calls).toEqual([])
    expect(files.files.size).toBe(0)
  })

  test("deploy writes 0600 secrets, deploys, removes local artifacts, and teardown verifies absence", async () => {
    const files = new FakeStagingFiles()
    const runner = new FakeCfRunner({ files })
    const plan = fixturePlan()
    const result = await runFixtureDeploy({
      root, plan, operatorToken: "fixture-operator-token-1234567890",
      providerSecret: "R1_7A_UPSTREAM_" + "a".repeat(40), gitSecret: "R1_7G_UPSTREAM_" + "b".repeat(40),
      sharedAccountApproved: false, runner, files,
    })
    expect(result.ok).toBe(true)
    expect(runner.deploySnapshots).toHaveLength(1)
    expect(runner.deploySnapshots[0]?.secrets && JSON.parse(runner.deploySnapshots[0].secrets).PROVIDER_PROXY_API_KEY).toContain("R1_7A_UPSTREAM_")
    expect(await files.exists(resolve(root, FIXTURE_ARTIFACT_DIR, plan.runID))).toBe(false)
    expect(runner.workers.has(plan.workerName)).toBe(true)
    const teardown = await runFixtureTeardown({ root, plan, runner, files })
    expect(teardown).toEqual({ ok: true, workerAbsent: true, containerAppsAbsent: true })
    expect(runner.workers.has(plan.workerName)).toBe(false)
    expect(runner.containers.get(plan.containerName) ?? []).toEqual([])
  })

  test("staging config auto-merges R1-7 vars only for R1-7 runs and workflow deploys/tears down fixture", () => {
    const all = readStagingDeployConfig(stagingEnv({ G1_SUITE_FILTER: "" }))
    expect(all.workerVars.WORKSPACE_PINNED_STARTS).toBe("true")
    expect(all.workerVars.GITHUB_REVIEW_WEBHOOK_KEY).toBeString()
    expect(all.workerVars.BRANCH_MCP_GRANTS).toBeString()
    const r17 = readStagingDeployConfig(stagingEnv({ G1_SUITE_FILTER: "core,r1-7" }))
    expect(r17.workerVars.WORKSPACE_PINNED_STARTS).toBe("true")
    const core = readStagingDeployConfig(stagingEnv({ G1_SUITE_FILTER: "core" }))
    expect(core.workerVars.WORKSPACE_PINNED_STARTS).toBeUndefined()
    expect(core.workerVars.BRANCH_MCP_GRANTS).toBeUndefined()

    const workflow = readFileSync(resolve(root, ".github/workflows/g1-deployed-qualification.yml"), "utf8")
    expect(workflow).toContain("Deploy disposable R1-7 egress fixture")
    expect(workflow).toContain("bun scripts/g1-qualification/egress-fixture-deploy.ts --deploy")
    expect(workflow).toContain("G1_EGRESS_FIXTURE_URL=")
    expect(workflow).toContain("Cleanup disposable R1-7 egress fixture")
    expect(workflow).toContain("bun scripts/g1-qualification/egress-fixture-deploy.ts --teardown")
    const deployAt = workflow.indexOf("Deploy disposable R1-7 egress fixture")
    const runAt = workflow.indexOf("Run deployed G1 qualification suites")
    const cleanupAt = workflow.indexOf("Cleanup disposable R1-7 egress fixture")
    expect(deployAt).toBeGreaterThan(-1)
    expect(runAt).toBeGreaterThan(deployAt)
    expect(cleanupAt).toBeGreaterThan(runAt)
    const cleanupBlock = workflow.slice(cleanupAt)
    expect(cleanupBlock).toContain("if: $" + "{{ always() }}")
  })

  test("teardown refuses production names and unapproved shared production account", async () => {
    const runner = new FakeCfRunner()
    const files = new FakeStagingFiles()
    const plan = fixturePlan()
    await expect(runFixtureTeardown({
      root, plan: { ...plan, workerName: "cf-opencode" }, runner, files,
    })).rejects.toThrow("production_worker")
    await expect(runFixtureTeardown({
      root, plan: { ...plan, accountID: "ad5ec479b9a421faa2ed06c3d1c2b23a" }, runner, files,
    })).rejects.toThrow("production_account")
    expect(STAGING_RUN_ID).toBeTruthy()
  })
})