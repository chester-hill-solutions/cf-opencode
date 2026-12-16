import { describe, expect, test } from "bun:test"
import { QUALIFICATION_ARTIFACT } from "../native-storage-qualification/artifact"
import { DEFAULT_PRODUCTION_SURFACE, PreflightError, REQUIRED_MIGRATIONS, preflightErrorCode } from "./preflight"
import { validateStagingDeployConfig } from "./staging-config"
import { renderStagingCloudflareConfig, renderStagingSecretsFile } from "./staging-render"
import {
  STAGING_AUTH_SECRET, STAGING_COMMIT, STAGING_OPERATOR_TOKEN, STAGING_VAULT_KEY,
  stagingConfig, stagingEnv, stagingRepo,
} from "./staging-fakes"

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn()
    throw new Error("expected error")
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError)
    expect(preflightErrorCode(error)).toBe(code)
  }
}

describe("staging deploy config validation", () => {
  test("accepts a run-scoped staging config and produces a secret-free plan", () => {
    const config = stagingConfig()
    const plan = validateStagingDeployConfig(config, stagingRepo())
    expect(plan.runID).toBe("g1q-testrun-abc123")
    expect(plan.candidate.images).toEqual(stagingRepo().candidate.images)
    expect(plan.migrations).toEqual([...REQUIRED_MIGRATIONS])
    expect(plan.secretNames).toEqual(["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET"])
    expect(plan.workerVars.TENANCY_MODE).toBe("strict")
    expect(plan.workerVars.APP_ORIGIN).toBe("https://g1q-testrun-abc123.workers.dev")
    expect(plan.workerVars.PROVIDER_CHANNEL_MODES).toBe("off")
    expect(plan.workerVars.CONTAINER_INSTANCE_PROFILE).toBe("custom-1cpu-2gib")
    expect(plan.workerVars.MCP_ENABLED).toBe("1")
    expect(plan.workerVars.OPENCODE_MODEL).toBe("g1c-fixture/fixture")
    expect(plan.workerVars.G1_SYNTHETIC_PROVIDER).toBe("g1c-v1")
    expect(plan.workerVars.IDLE_CLOSE_SECONDS).toBe("30")
    const serialized = JSON.stringify(plan)
    expect(serialized).not.toContain(STAGING_OPERATOR_TOKEN)
    expect(serialized).not.toContain(STAGING_VAULT_KEY)
    expect(serialized).not.toContain(STAGING_AUTH_SECRET)
    expect(plan.approvals.providerSpendCapUSD).toBe(0)
    const blankVars = validateStagingDeployConfig(stagingConfig({ G1_WORKER_VARS_JSON: "" }), stagingRepo())
    expect(blankVars.workerVars.TENANCY_MODE).toBe("strict")
    const overridden = validateStagingDeployConfig(stagingConfig({
      G1_WORKER_VARS_JSON: JSON.stringify({
        TENANCY_MODE: "strict", APP_ORIGIN: "https://g1q-testrun-abc123.workers.dev",
        EMAIL_FROM: "g1q@staging.invalid", MCP_ENABLED: "0", POLL_SECONDS: "1",
        OPENCODE_MODEL: "g1c-fixture/fixture", G1_SYNTHETIC_PROVIDER: "g1c-v1",
      }),
    }), stagingRepo())
    expect(overridden.workerVars.MCP_ENABLED).toBe("0")
    expect(overridden.workerVars.POLL_SECONDS).toBe("1")
    expect(overridden.workerVars.TENANCY_MODE).toBe("strict")
    const paidOverride = JSON.stringify({
      TENANCY_MODE: "strict", APP_ORIGIN: "https://g1q-testrun-abc123.workers.dev",
      EMAIL_FROM: "g1q@staging.invalid", OPENCODE_MODEL: "opencode/deepseek-v4.1-flash",
    })
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_WORKER_VARS_JSON: paidOverride }), stagingRepo()), "invalid_worker_config")
    const wrongSyntheticMode = JSON.stringify({
      TENANCY_MODE: "strict", APP_ORIGIN: "https://g1q-testrun-abc123.workers.dev",
      EMAIL_FROM: "g1q@staging.invalid", OPENCODE_MODEL: "g1c-fixture/fixture", G1_SYNTHETIC_PROVIDER: "off",
    })
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_WORKER_VARS_JSON: wrongSyntheticMode }), stagingRepo()), "invalid_worker_config")
  })

  test("refuses production account, URL, worker, D1, bucket and container resources", () => {
    const surface = DEFAULT_PRODUCTION_SURFACE
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_ACCOUNT_ID: surface.accountID }), stagingRepo()), "production_account")
    const shared = stagingConfig({
      G1_STAGING_ACCOUNT_ID: surface.accountID, G1_APPROVAL_SHARED_ACCOUNT: "approved",
    })
    expect(() => validateStagingDeployConfig(shared, stagingRepo())).not.toThrow()
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_URL: surface.appOrigin }), stagingRepo()), "production_host")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_URL: "https://g1q-testrun-abc123.workers.dev/?next=https://cf-opencode.chester-hill-solutions.workers.dev" }), stagingRepo()), "production_host")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_WORKER_NAME: surface.workerName }), stagingRepo()), "production_worker")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_CONTAINER_NAME: surface.workerName }), stagingRepo()), "production_worker")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_D1_NAME: surface.d1DatabaseName }), stagingRepo()), "production_resource")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_R2_BUCKET: surface.r2BucketName }), stagingRepo()), "production_resource")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_URL: "http://g1q-testrun-abc123.workers.dev" }), stagingRepo()), "invalid_target")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_URL: "https://g1q-testrun-abc123.workers.dev/path" }), stagingRepo()), "invalid_target")
  })

  test("requires every staging name to be run-scoped and valid", () => {
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_RUN_ID: "g1q-bad" }), stagingRepo()), "run_scoped_name_required")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_WORKER_NAME: "other-worker" }), stagingRepo()), "run_scoped_name_required")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_WORKER_NAME: "g1q-testrun-abc123-Worker" }), stagingRepo()), "run_scoped_name_required")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_CONTAINER_NAME: "container" }), stagingRepo()), "run_scoped_name_required")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_D1_NAME: "database" }), stagingRepo()), "run_scoped_name_required")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_STAGING_R2_BUCKET: "bucket" }), stagingRepo()), "run_scoped_name_required")
  })

  test("requires explicit approvals, bounded budget, strict tenancy and fresh secrets", () => {
    expectCode(() => stagingConfig({ G1_APPROVAL_CONFIRM: "yes" }), "approval_required")
    expectCode(() => stagingConfig({ G1_APPROVAL_BILLING: "no" }), "approval_required")
    expectCode(() => stagingConfig({ G1_APPROVAL_SECURITY: undefined }), "missing_env")
    expectCode(() => stagingConfig({ G1_PROVIDER_SPEND_CAP_USD: "1" }), "invalid_env")
    expectCode(() => stagingConfig({ G1_MAX_CONTAINERS: "0" }), "invalid_env")
    expectCode(() => stagingConfig({ G1_MAX_CONTAINERS: "17" }), "invalid_env")
    expectCode(() => stagingConfig({ G1_MAX_CONTAINER_MINUTES: "10001" }), "invalid_env")
    expectCode(() => stagingConfig({ G1_TENANCY_MODE: "legacy" }), "invalid_env")
    expectCode(() => stagingConfig({ G1_VAULT_MASTER_KEY: undefined }), "missing_env")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_VAULT_MASTER_KEY: "short" }), stagingRepo()), "invalid_worker_config")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_OPERATOR_TOKEN: "short" }), stagingRepo()), "invalid_worker_config")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_BETTER_AUTH_SECRET: "short" }), stagingRepo()), "invalid_worker_config")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_WORKER_SECRET_NAMES: "OPERATOR_TOKEN,BETTER_AUTH_SECRET" }), stagingRepo()), "invalid_worker_config")
    expectCode(() => stagingConfig({ G1_WORKER_SECRET_NAMES: "OPERATOR_TOKEN,VAULT_MASTER_KEY,BETTER_AUTH_SECRET,API_TOKEN" }), "invalid_worker_config")
    const leakedVar = JSON.stringify({ TENANCY_MODE: "strict", APP_ORIGIN: "https://g1q-testrun-abc123.workers.dev", EMAIL_FROM: "g1q@staging.invalid", OPERATOR_TOKEN: "nope" })
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_WORKER_VARS_JSON: leakedVar }), stagingRepo()), "legacy_secret_present")
    const wrongProfile = JSON.stringify({ TENANCY_MODE: "strict", APP_ORIGIN: "https://g1q-testrun-abc123.workers.dev", EMAIL_FROM: "g1q@staging.invalid", CONTAINER_INSTANCE_PROFILE: "standard-1" })
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_WORKER_VARS_JSON: wrongProfile }), stagingRepo()), "invalid_worker_config")
    const missingOrigin = JSON.stringify({ TENANCY_MODE: "strict", EMAIL_FROM: "g1q@staging.invalid" })
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_WORKER_VARS_JSON: missingOrigin }), stagingRepo()), "invalid_worker_config")
  })

  test("refuses missing migrations, missing quota wiring, frozen or unpinned images and commit drift", () => {
    const missingMigration = stagingRepo()
    missingMigration.candidate.migrationsPresent = REQUIRED_MIGRATIONS.filter(name => name !== "0006_quota_integration.sql")
    expectCode(() => validateStagingDeployConfig(stagingConfig(), missingMigration), "missing_migration")
    const missingWiring = stagingRepo()
    missingWiring.candidate.sourceTexts["src/quota-limits-route.ts"] = "export {}"
    expectCode(() => validateStagingDeployConfig(stagingConfig(), missingWiring), "candidate_not_ready")
    const frozen = stagingRepo()
    frozen.candidate.images = { base: QUALIFICATION_ARTIFACT.image, evented: QUALIFICATION_ARTIFACT.image }
    expectCode(() => validateStagingDeployConfig(stagingConfig(), frozen), "frozen_metadata_image")
    const unpinned = stagingRepo()
    unpinned.candidate.images = { base: "registry.example/cf-opencode-conversation-base:latest", evented: "registry.example/cf-opencode-conversation-evented:latest" }
    expectCode(() => validateStagingDeployConfig(stagingConfig(), unpinned), "invalid_image")
    expectCode(() => validateStagingDeployConfig(stagingConfig({ G1_EXPECTED_COMMIT: "b".repeat(40) }), stagingRepo()), "invalid_commit")
    const drift = stagingRepo()
    drift.candidate.commit = "c".repeat(40)
    expectCode(() => validateStagingDeployConfig(stagingConfig(), drift), "invalid_commit")
  })

  test("rendered staging config pins images and secrets bindings without embedding secret values", () => {
    const config = stagingConfig()
    const repo = stagingRepo()
    const configText = renderStagingCloudflareConfig(
      config,
      { id: "staging-d1-uuid", name: config.d1Name },
      repo.candidate.images,
      repo.candidate.config,
    )
    expect(configText).toContain('name: "g1q-testrun-abc123-worker"')
    expect(configText).toContain('name: "g1q-testrun-abc123-container"')
    expect(configText).toContain('accountId: "staging-account-0001"')
    expect(configText).toContain(repo.candidate.images.base)
    expect(configText).toContain(repo.candidate.images.evented)
    expect(configText).toContain('TENANCY_MODE: bindings.text("strict")')
    expect(configText).toContain('CHECKPOINTS: bindings.r2({ name: "g1q-testrun-abc123-r2" })')
    expect(configText).toContain('TENANCY: bindings.d1({ id: "staging-d1-uuid", name: "g1q-testrun-abc123-db" })')
    expect(configText).toContain("OPERATOR_TOKEN: bindings.secret()")
    expect(configText).toContain("VAULT_MASTER_KEY: bindings.secret()")
    expect(configText).toContain("BETTER_AUTH_SECRET: bindings.secret()")
    expect(configText).toContain("scheduled({ schedule: \"*/15 * * * *\" })")
    for (const forbidden of [DEFAULT_PRODUCTION_SURFACE.accountID,
      `"${DEFAULT_PRODUCTION_SURFACE.workerName}"`, DEFAULT_PRODUCTION_SURFACE.d1DatabaseID,
      DEFAULT_PRODUCTION_SURFACE.d1DatabaseName, DEFAULT_PRODUCTION_SURFACE.r2BucketName,
      STAGING_OPERATOR_TOKEN, STAGING_VAULT_KEY, STAGING_AUTH_SECRET]) {
      expect(configText).not.toContain(forbidden)
    }
    const secrets = renderStagingSecretsFile(config)
    expect(JSON.parse(secrets)).toEqual({
      OPERATOR_TOKEN: STAGING_OPERATOR_TOKEN,
      VAULT_MASTER_KEY: STAGING_VAULT_KEY,
      BETTER_AUTH_SECRET: STAGING_AUTH_SECRET,
    })
    expect(stagingConfig({ G1_CANDIDATE_COMMIT: STAGING_COMMIT }).candidateCommit).toBe(STAGING_COMMIT)
    expect(stagingEnv().G1_RUN_ID).toBe("g1q-testrun-abc123")
  })
})
