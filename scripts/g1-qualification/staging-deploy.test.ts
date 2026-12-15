import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import {
  DEFAULT_PRODUCTION_SURFACE, PreflightError, REQUIRED_MIGRATIONS,
} from "./preflight"
import { readStagingTeardownConfig, stagingDeployErrorCode } from "./staging-config"
import { runStagingTeardown } from "./staging-cleanup"
import { verifyStagingHealth, runStagingDeploy, type StagingDeployDeps, type StagingDeployResult } from "./staging-deploy"
import {
  FakeCfRunner, FakeStagingHttp, STAGING_AUTH_SECRET, STAGING_OPERATOR_TOKEN, STAGING_ROOT,
  STAGING_RUN_ID, STAGING_VAULT_KEY, stagingConfig, stagingEnv, stagingRepo,
} from "./staging-fakes"

function depsFor(runner: FakeCfRunner, http = new FakeStagingHttp()): StagingDeployDeps {
  return {
    runner,
    files: runner.files,
    http,
    root: STAGING_ROOT,
    sleep: async () => {},
    healthMaxAttempts: 2,
    healthDelayMs: 0,
  }
}

function deployWith(runner: FakeCfRunner, http = new FakeStagingHttp(), dryRun = false): Promise<StagingDeployResult> {
  return runStagingDeploy(stagingConfig(), stagingRepo(), depsFor(runner, http), { dryRun })
}

function callIndex(runner: FakeCfRunner, prefix: string): number {
  return runner.calls.findIndex(call => call === prefix || call.startsWith(prefix + " "))
}

function deploySnapshot(runner: FakeCfRunner) {
  const snapshot = runner.deploySnapshots[0]
  if (!snapshot) throw new Error("missing deploy snapshot")
  return snapshot
}

function httpCall(http: FakeStagingHttp, index: number) {
  const call = http.calls[index]
  if (!call) throw new Error("missing http call")
  return call
}

async function expectRejectCode(work: Promise<unknown>, code: string): Promise<void> {
  let caught: unknown
  try {
    await work
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(Error)
  expect(stagingDeployErrorCode(caught)).toBe(code)
}

describe("staging deploy dry-run and ordering", () => {
  test("dry-run validates config but executes no commands, writes no files and makes no HTTP calls", async () => {
    const runner = new FakeCfRunner()
    const http = new FakeStagingHttp()
    const result = await deployWith(runner, http, true)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.dryRun).toBe(true)
    expect(result.plan.runID).toBe(STAGING_RUN_ID)
    expect(runner.calls).toEqual([])
    expect(runner.files.files.size).toBe(0)
    expect(http.calls).toEqual([])
    const teardownRunner = new FakeCfRunner()
    const teardown = await runStagingTeardown({
      config: readStagingTeardownConfig(stagingEnv()),
      production: DEFAULT_PRODUCTION_SURFACE,
      runner: teardownRunner,
      files: teardownRunner.files,
      root: STAGING_ROOT,
      dryRun: true,
    })
    expect(teardown).toMatchObject({ ok: true, dryRun: true })
    expect(teardownRunner.calls).toEqual([])
  })

  test("creates bucket/DB, migrates through 0006, seeds config/secrets, deploys, and verifies health/migrations in order", async () => {
    const runner = new FakeCfRunner()
    const http = new FakeStagingHttp()
    const result = await deployWith(runner, http)
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const config = stagingConfig()
    const createBucketAt = callIndex(runner, "r2 buckets create --name")
    const listBucketAt = callIndex(runner, "r2 objects list --bucket-name")
    const createD1At = callIndex(runner, "d1 create --name")
    const migrateAt = callIndex(runner, "d1 migrations apply")
    const deployAt = callIndex(runner, "deploy --secrets-file")
    expect(createBucketAt).toBeGreaterThanOrEqual(0)
    expect(createBucketAt).toBeLessThan(listBucketAt)
    expect(listBucketAt).toBeLessThan(createD1At)
    expect(createD1At).toBeLessThan(migrateAt)
    expect(migrateAt).toBeLessThan(deployAt)
    expect(runner.calls.some(call => call.includes(" delete "))).toBe(false)
    expect(runner.calls.filter(call => call.includes("d1_migrations")).length).toBeGreaterThanOrEqual(2)
    expect(runner.calls.some(call => call.includes("PRAGMA foreign_key_check"))).toBe(true)
    expect(runner.calls.some(call => call.includes("--tag g1q-testrun-abc123"))).toBe(true)
    expect(runner.deploySnapshots).toHaveLength(1)
    const deployed = deploySnapshot(runner)
    expect(deployed.config).toContain(config.workerName)
    expect(deployed.config).toContain(config.containerName)
    expect(deployed.config).toContain(stagingRepo().candidate.images.base)
    expect(deployed.config).toContain(stagingRepo().candidate.images.evented)
    expect(deployed.config).toContain('TENANCY_MODE: bindings.text("strict")')
    expect(deployed.config).not.toContain(STAGING_OPERATOR_TOKEN)
    expect(JSON.parse(deployed.secrets)).toEqual({
      OPERATOR_TOKEN: STAGING_OPERATOR_TOKEN,
      VAULT_MASTER_KEY: STAGING_VAULT_KEY,
      BETTER_AUTH_SECRET: STAGING_AUTH_SECRET,
    })
    expect(deployed.secretMode).toBe(0o600)
    expect(runner.files.files.size).toBe(0)
    expect(runner.files.files.has(resolve(STAGING_ROOT, "cloudflare.config.ts"))).toBe(false)
    expect(runner.workers.has(config.workerName)).toBe(true)
    expect(runner.d1.get(config.d1Name)).toBe("staging-d1-id-1")
    expect(runner.r2.get(config.r2Bucket)).toEqual([])
    expect(runner.containers.get(config.containerName)?.length).toBe(1)
    expect(result.d1).toEqual({ id: "staging-d1-id-1", name: config.d1Name })
    expect(result.appliedMigrations).toEqual([...REQUIRED_MIGRATIONS])
    expect(http.calls.map(call => call.url)).toEqual([
      `${config.url}/health`, `${config.url}/api/health`,
    ])
    expect(httpCall(http, 1).headers.authorization).toBe(`Bearer ${STAGING_OPERATOR_TOKEN}`)
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain(STAGING_OPERATOR_TOKEN)
    expect(serialized).not.toContain(STAGING_VAULT_KEY)
    expect(serialized).not.toContain(STAGING_AUTH_SECRET)
  })

  test("refuses stale disposable resources and production targets before any mutation", async () => {
    const staleRunner = new FakeCfRunner()
    staleRunner.workers.add(stagingConfig().workerName)
    await expectRejectCode(deployWith(staleRunner), "stale_resource")
    expect(staleRunner.calls).toEqual([`workers list`])
    expect(staleRunner.d1.size).toBe(0)
    expect(staleRunner.r2.size).toBe(0)
    const prodRunner = new FakeCfRunner()
    const prodConfig = { ...stagingConfig(), url: DEFAULT_PRODUCTION_SURFACE.appOrigin }
    await expect(runStagingDeploy(prodConfig, stagingRepo(), depsFor(prodRunner))).rejects.toBeInstanceOf(PreflightError)
    expect(prodRunner.calls).toEqual([])
    const prodTeardownRunner = new FakeCfRunner()
    const prodTeardown = readStagingTeardownConfig(stagingEnv({
      G1_STAGING_WORKER_NAME: DEFAULT_PRODUCTION_SURFACE.workerName,
    }))
    await expect(runStagingTeardown({
      config: prodTeardown, production: DEFAULT_PRODUCTION_SURFACE,
      runner: prodTeardownRunner, files: prodTeardownRunner.files, root: STAGING_ROOT,
    })).rejects.toBeInstanceOf(PreflightError)
    expect(prodTeardownRunner.calls).toEqual([])
    const prodD1Runner = new FakeCfRunner()
    const prodD1Teardown = readStagingTeardownConfig(stagingEnv({
      G1_STAGING_D1_ID: DEFAULT_PRODUCTION_SURFACE.d1DatabaseID,
    }))
    await expect(runStagingTeardown({
      config: prodD1Teardown, production: DEFAULT_PRODUCTION_SURFACE,
      runner: prodD1Runner, files: prodD1Runner.files, root: STAGING_ROOT,
    })).rejects.toBeInstanceOf(PreflightError)
    expect(prodD1Runner.calls).toEqual([])
  })
})

describe("staging deploy failure paths and cleanup", () => {
  test("missing applied migration after apply aborts before deploy and cleans up", async () => {
    const runner = new FakeCfRunner({ migrationRows: REQUIRED_MIGRATIONS.slice(0, 5) })
    const result = await deployWith(runner)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errorCode).toBe("missing_migration")
    expect(result.cleanup.confirmed).toBe(true)
    expect(runner.calls.some(call => call.startsWith("deploy "))).toBe(false)
    expect(runner.workers.size).toBe(0)
    expect(runner.d1.size).toBe(0)
    expect(runner.r2.size).toBe(0)
    expect(runner.files.files.size).toBe(0)
  })

  test("deploy failure always removes local secrets/config and tears down created resources", async () => {
    const runner = new FakeCfRunner({ failOn: ["deploy"] })
    const result = await deployWith(runner)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errorCode).toBe("deploy_failed")
    expect(result.cleanup).toMatchObject({ attempted: true, confirmed: true, workerAbsent: true, d1Absent: true, r2Absent: true })
    expect(runner.files.files.size).toBe(0)
    const deployAt = callIndex(runner, "deploy")
    const deleteWorkerAt = callIndex(runner, "workers delete")
    const deleteD1At = callIndex(runner, "d1 delete")
    const deleteR2At = callIndex(runner, "r2 buckets delete")
    expect(deployAt).toBeGreaterThanOrEqual(0)
    expect(callIndex(runner, "r2 buckets create")).toBeLessThan(callIndex(runner, "d1 create"))
    expect(callIndex(runner, "d1 migrations apply")).toBeLessThan(deployAt)
    expect(deleteWorkerAt).toBeGreaterThan(deployAt)
    expect(deleteD1At).toBeGreaterThan(deleteWorkerAt)
    expect(deleteR2At).toBeGreaterThan(deleteD1At)
    expect(runner.workers.size).toBe(0)
    expect(runner.d1.size).toBe(0)
    expect(runner.r2.size).toBe(0)
  })

  test("health failure after deploy quarantines through cleanup and does not retry auth failure", async () => {
    const runner = new FakeCfRunner()
    const http = new FakeStagingHttp()
    http.handler = url => url.endsWith("/api/health") ? { status: 401, body: "{}" } : undefined
    const result = await deployWith(runner, http)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errorCode).toBe("health_failed")
    expect(result.cleanup.confirmed).toBe(true)
    expect(runner.workers.size).toBe(0)
    expect([...runner.containers.values()].every(ids => ids.length === 0)).toBe(true)
    expect(runner.d1.size).toBe(0)
    expect(runner.r2.size).toBe(0)
    expect(http.calls.filter(call => call.url.endsWith("/api/health")).length).toBe(1)
  })

  test("non-empty R2 bucket is refused without deletion and cleanup reports unconfirmed", async () => {
    const runner = new FakeCfRunner({ createdR2Objects: ["foreign-object"] })
    const result = await deployWith(runner)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errorCode).toBe("r2_not_empty")
    expect(result.cleanup).toMatchObject({ attempted: true, confirmed: false, r2Absent: false })
    expect(callIndex(runner, "r2 buckets delete")).toBe(-1)
    expect(runner.r2.has(stagingConfig().r2Bucket)).toBe(true)
    expect(callIndex(runner, "d1 create")).toBe(-1)
    expect(callIndex(runner, "deploy")).toBe(-1)
  })

  test("pre-existing generated cloudflare config is never overwritten and cleanup preserves it", async () => {
    const runner = new FakeCfRunner()
    const configPath = resolve(STAGING_ROOT, "cloudflare.config.ts")
    await runner.files.write(configPath, "// existing user config\n")
    const result = await deployWith(runner)
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errorCode).toBe("generated_config_exists")
    expect(result.cleanup.confirmed).toBe(true)
    expect(runner.files.files.get(configPath)?.content).toBe("// existing user config\n")
    expect(runner.workers.size).toBe(0)
    expect(runner.d1.size).toBe(0)
    expect(runner.r2.size).toBe(0)
  })

  test("health retries only edge 404 error code 1042 and then succeeds", async () => {
    const http = new FakeStagingHttp()
    let apiCalls = 0
    http.handler = url => {
      if (!url.endsWith("/api/health")) return undefined
      apiCalls += 1
      return apiCalls === 1 ? { status: 404, body: "error code: 1042" } : undefined
    }
    const runner = new FakeCfRunner()
    await verifyStagingHealth(depsFor(runner, http), "https://g1q-testrun-abc123.workers.dev", STAGING_OPERATOR_TOKEN)
    expect(apiCalls).toBe(2)
    expect(http.calls.length).toBe(4)
  })
})

describe("guarded staging teardown via existing cleanup", () => {
  function seededRunner(): FakeCfRunner {
    const runner = new FakeCfRunner()
    const config = stagingConfig()
    runner.workers.add(config.workerName)
    runner.d1.set(config.d1Name, "d1-id-9")
    runner.r2.set(config.r2Bucket, [])
    runner.containers.set(config.containerName, ["app-1", "app-2"])
    return runner
  }

  async function teardown(runner: FakeCfRunner) {
    return runStagingTeardown({
      config: readStagingTeardownConfig(stagingEnv({ G1_STAGING_D1_ID: "d1-id-9" })),
      production: DEFAULT_PRODUCTION_SURFACE,
      runner,
      files: runner.files,
      root: STAGING_ROOT,
    })
  }

  test("deletes exact staging resources, verifies absence and removes generated local artifacts", async () => {
    const runner = seededRunner()
    const config = stagingConfig()
    await runner.files.write(resolve(STAGING_ROOT, "cloudflare.config.ts"), "// Generated by scripts/g1-qualification/staging-deploy.ts for disposable staging only.\n")
    await runner.files.write(resolve(STAGING_ROOT, `.wrangler/g1-staging/${STAGING_RUN_ID}/secrets.json`), "{}")
    const result = await teardown(runner)
    expect(result.ok).toBe(true)
    expect(result.cleanup).toMatchObject({
      attempted: true, confirmed: true, workerAbsent: true, containerAppsAbsent: true,
      d1Absent: true, r2Absent: true,
    })
    expect(runner.workers.size).toBe(0)
    expect(runner.d1.size).toBe(0)
    expect(runner.r2.size).toBe(0)
    expect(runner.containers.get(config.containerName)).toEqual([])
    expect(runner.files.files.size).toBe(0)
    expect(callIndex(runner, "workers delete")).toBeLessThan(callIndex(runner, "containers applications delete"))
    expect(callIndex(runner, "containers applications delete")).toBeLessThan(callIndex(runner, "d1 delete"))
    expect(callIndex(runner, "d1 delete")).toBeLessThan(callIndex(runner, "r2 buckets delete"))
  })

  test("refuses to delete a non-empty R2 bucket and leaves resources quarantined", async () => {
    const runner = seededRunner()
    runner.r2.set(stagingConfig().r2Bucket, ["leftover-object"])
    const result = await teardown(runner)
    expect(result.ok).toBe(false)
    expect(result.cleanup).toMatchObject({ attempted: true, confirmed: false, r2Absent: false })
    expect(callIndex(runner, "r2 buckets delete")).toBe(-1)
    expect(runner.r2.has(stagingConfig().r2Bucket)).toBe(true)
    expect(runner.workers.size).toBe(0)
    expect(runner.d1.size).toBe(0)
  })

  test("reports unconfirmed when absence verification errors or a delete fails", async () => {
    const listFail = seededRunner()
    listFail.failOn = ["workers list"]
    const listResult = await teardown(listFail)
    expect(listResult.ok).toBe(false)
    expect(listResult.cleanup).toMatchObject({ confirmed: false, workerAbsent: false })
    const deleteFail = seededRunner()
    deleteFail.failOn = ["d1 delete"]
    const deleteResult = await teardown(deleteFail)
    expect(deleteResult.ok).toBe(false)
    expect(deleteResult.cleanup).toMatchObject({ confirmed: false, d1Absent: false, workerAbsent: true, r2Absent: true })
    expect(deleteFail.d1.has(stagingConfig().d1Name)).toBe(true)
  })

  test("teardown dry-run never issues delete commands", async () => {
    const runner = seededRunner()
    const result = await runStagingTeardown({
      config: readStagingTeardownConfig(stagingEnv({ G1_STAGING_D1_ID: "d1-id-9" })),
      production: DEFAULT_PRODUCTION_SURFACE,
      runner,
      files: runner.files,
      root: STAGING_ROOT,
      dryRun: true,
    })
    expect(result).toMatchObject({ ok: true, dryRun: true })
    expect(runner.calls).toEqual([])
    expect(runner.workers.size).toBe(1)
    expect(runner.d1.size).toBe(1)
    expect(runner.r2.size).toBe(1)
  })
})
