import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"
import { QUALIFICATION_ARTIFACT } from "../native-storage-qualification/artifact"
import {
  DEFAULT_PRODUCTION_SURFACE, PreflightError, REQUIRED_MIGRATIONS, assertAppliedMigrations,
  assertCandidateReadiness, assertStagingGuard, assertStagingWorkerConfig, loadRepoCandidate,
  preflightErrorCode, readRequiredEnvironment, runPreflight, type StagingTarget,
} from "./preflight"

const root = resolve(import.meta.dir, "../..")

function stagingTarget(overrides: Partial<StagingTarget> = {}): StagingTarget {
  return {
    url: "https://g1q-testrun-abc123.workers.dev",
    workerName: "g1q-testrun-abc123-worker",
    accountID: "staging-account-0001",
    d1DatabaseID: "staging-d1-0001",
    d1DatabaseName: "g1q-testrun-abc123-db",
    r2BucketName: "g1q-testrun-abc123-r2",
    runID: "g1q-testrun-abc123",
    durableObjectIDs: [],
    ...overrides,
  }
}

function expectCode(fn: () => void, code: string): void {
  try {
    fn()
    throw new Error("expected PreflightError")
  } catch (error) {
    expect(error).toBeInstanceOf(PreflightError)
    expect(preflightErrorCode(error)).toBe(code)
  }
}

describe("preflight staging guard", () => {
  test("accepts a run-scoped staging target", () => {
    expect(() => assertStagingGuard(stagingTarget())).not.toThrow()
  })

  test("refuses production URL, worker, account, D1, R2 and DO ids", () => {
    expectCode(() => assertStagingGuard(stagingTarget({
      url: "https://cf-opencode.chester-hill-solutions.workers.dev",
    })), "production_host")
    expectCode(() => assertStagingGuard(stagingTarget({
      workerName: DEFAULT_PRODUCTION_SURFACE.workerName,
    })), "production_worker")
    expectCode(() => assertStagingGuard(stagingTarget({
      accountID: DEFAULT_PRODUCTION_SURFACE.accountID,
    })), "production_account")
    expectCode(() => assertStagingGuard(stagingTarget({
      d1DatabaseID: DEFAULT_PRODUCTION_SURFACE.d1DatabaseID,
    })), "production_resource")
    expectCode(() => assertStagingGuard(stagingTarget({
      d1DatabaseName: DEFAULT_PRODUCTION_SURFACE.d1DatabaseName,
    })), "production_resource")
    expectCode(() => assertStagingGuard(stagingTarget({
      r2BucketName: DEFAULT_PRODUCTION_SURFACE.r2BucketName,
    })), "production_resource")
    expectCode(() => assertStagingGuard(stagingTarget({
      durableObjectIDs: [DEFAULT_PRODUCTION_SURFACE.d1DatabaseID],
    })), "production_resource")
    expectCode(() => assertStagingGuard(stagingTarget({
      durableObjectIDs: [DEFAULT_PRODUCTION_SURFACE.accountID],
    })), "production_resource")
  })

  test("requires shared-account approval and run-scoped names", () => {
    const shared = stagingTarget({
      accountID: DEFAULT_PRODUCTION_SURFACE.accountID,
      workerName: "g1q-testrun-abc123-worker",
    })
    expectCode(() => assertStagingGuard(shared), "production_account")
    expect(() => assertStagingGuard(shared, { sharedAccountApproved: true })).not.toThrow()
    expectCode(() => assertStagingGuard(stagingTarget({ workerName: "random-worker" })), "run_scoped_name_required")
    expectCode(() => assertStagingGuard(stagingTarget({ d1DatabaseName: "other-db" })), "run_scoped_name_required")
    expectCode(() => assertStagingGuard(stagingTarget({ r2BucketName: "other-r2" })), "run_scoped_name_required")
    expectCode(() => assertStagingGuard(stagingTarget({ url: "http://g1q-testrun-abc123.workers.dev" })), "invalid_target")
  })
})

describe("preflight candidate and env checks", () => {
  test("accepts the current repo candidate and rejects missing migrations, frozen image, drift and missing wiring", async () => {
    const repo = await loadRepoCandidate(root)
    expect(() => assertCandidateReadiness({
      commit: repo.commit, expectedCommit: repo.commit, images: repo.images,
      migrationsPresent: repo.migrations, sourceTexts: repo.sourceTexts,
    })).not.toThrow()
    expect(() => assertCandidateReadiness({
      commit: repo.commit, expectedCommit: repo.commit, images: repo.images,
      migrationsPresent: repo.migrations.filter(name => name !== "0006_quota_integration.sql"),
      sourceTexts: repo.sourceTexts,
    })).toThrow()
    expectCode(() => assertCandidateReadiness({
      commit: repo.commit, expectedCommit: repo.commit, images: repo.images,
      migrationsPresent: repo.migrations.filter(name => name !== "0006_quota_integration.sql"),
      sourceTexts: repo.sourceTexts,
    }), "missing_migration")
    expectCode(() => assertCandidateReadiness({
      commit: repo.commit, expectedCommit: repo.commit, images: repo.images,
      migrationsPresent: repo.migrations,
      sourceTexts: { ...repo.sourceTexts, "src/quota-limits-route.ts": "export {}" },
    }), "candidate_not_ready")
    expectCode(() => assertCandidateReadiness({
      commit: repo.commit, expectedCommit: "0".repeat(40), images: repo.images,
      migrationsPresent: repo.migrations, sourceTexts: repo.sourceTexts,
    }), "invalid_commit")
    expectCode(() => assertCandidateReadiness({
      commit: repo.commit, expectedCommit: repo.commit,
      images: { base: QUALIFICATION_ARTIFACT.image, evented: QUALIFICATION_ARTIFACT.image },
      migrationsPresent: repo.migrations, sourceTexts: repo.sourceTexts,
    }), "frozen_metadata_image")
    expect(() => assertAppliedMigrations([...REQUIRED_MIGRATIONS])).not.toThrow()
    expectCode(() => assertAppliedMigrations(REQUIRED_MIGRATIONS.slice(0, 5)), "missing_migration")
  })

  test("requires approval flags, bounded caps, strict tenancy and fresh staging secrets", () => {
    const stagingUrl = "https://g1q-testrun-abc123.workers.dev"
    const operatorToken = "fresh-staging-operator-token-123456"
    const base: Record<string, string> = {
      G1_RUN_ID: "g1q-testrun-abc123",
      G1_STAGING_URL: stagingUrl,
      G1_STAGING_WORKER_NAME: "g1q-testrun-abc123-worker",
      G1_STAGING_ACCOUNT_ID: "staging-account-0001",
      G1_STAGING_D1_ID: "staging-d1-0001",
      G1_STAGING_D1_NAME: "g1q-testrun-abc123-db",
      G1_STAGING_R2_BUCKET: "g1q-testrun-abc123-r2",
      G1_APPROVAL_CONFIRM: "run-disposable-g1-qualification",
      G1_APPROVAL_BILLING: "approved",
      G1_APPROVAL_SECURITY: "approved",
      G1_APPROVAL_REF: "approval-2026-12-15",
      G1_MAX_CONTAINERS: "4",
      G1_MAX_CONTAINER_MINUTES: "30",
      G1_PROVIDER_SPEND_CAP_USD: "0",
      G1_TENANCY_MODE: "strict",
      G1_IMAGE_PROFILE: "custom-1cpu-2gib",
      G1_OPERATOR_TOKEN: operatorToken,
      G1_CANDIDATE_COMMIT: "a".repeat(40),
      G1_EXPECTED_COMMIT: "a".repeat(40),
    }
    const parsed = readRequiredEnvironment(base)
    expect(parsed.target.runID).toBe("g1q-testrun-abc123")
    expect(parsed.approvals.maxContainers).toBe(4)
    expectCode(() => readRequiredEnvironment({ ...base, G1_APPROVAL_CONFIRM: "yes" }), "approval_required")
    expectCode(() => readRequiredEnvironment({ ...base, G1_APPROVAL_SECURITY: "no" }), "approval_required")
    expectCode(() => readRequiredEnvironment({ ...base, G1_APPROVAL_BILLING: undefined }), "missing_env")
    expectCode(() => readRequiredEnvironment({ ...base, G1_TENANCY_MODE: "legacy" }), "invalid_env")
    expectCode(() => readRequiredEnvironment({ ...base, G1_MAX_CONTAINERS: "99" }), "invalid_env")
    expectCode(() => readRequiredEnvironment({ ...base, G1_OPERATOR_TOKEN: "short" }), "invalid_env")

    const worker = {
      vars: {
        TENANCY_MODE: "strict",
        APP_ORIGIN: stagingUrl,
        EMAIL_FROM: "no-reply@staging.invalid",
      },
      secretNames: ["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET"],
      stagingOrigin: stagingUrl,
    }
    expect(() => assertStagingWorkerConfig(worker)).not.toThrow()
    expectCode(() => assertStagingWorkerConfig({ ...worker, vars: { ...worker.vars, TENANCY_MODE: "off" } }), "invalid_worker_config")
    expectCode(() => assertStagingWorkerConfig({ ...worker, vars: { ...worker.vars, APP_ORIGIN: "https://prod.invalid" } }), "invalid_worker_config")
    expectCode(() => assertStagingWorkerConfig({
      ...worker, secretNames: ["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET", "API_TOKEN"],
    }), "legacy_secret_present")
    expectCode(() => assertStagingWorkerConfig({
      ...worker, secretValues: { VAULT_MASTER_KEY: "short", BETTER_AUTH_SECRET: "b".repeat(32), OPERATOR_TOKEN: operatorToken },
    }), "invalid_worker_config")
  })

  test("composes preflight and returns only allowlisted metadata", async () => {
    const repo = await loadRepoCandidate(root)
    const snapshot = runPreflight({
      target: stagingTarget(),
      approvals: {
        confirm: "run-disposable-g1-qualification", billing: "approved", security: "approved",
        approvalRef: "approval-2026-12-15", maxContainers: 4, maxContainerMinutes: 30, providerSpendCapUSD: 0,
      },
      tenancyMode: "strict",
      imageProfile: "custom-1cpu-2gib",
      candidate: {
        commit: repo.commit, expectedCommit: repo.commit, images: repo.images,
        profile: "custom-1cpu-2gib", migrationsPresent: repo.migrations, sourceTexts: repo.sourceTexts,
      },
      appliedMigrations: [...REQUIRED_MIGRATIONS],
      workerConfig: {
        vars: { TENANCY_MODE: "strict", APP_ORIGIN: "https://g1q-testrun-abc123.workers.dev", EMAIL_FROM: "no-reply@staging.invalid" },
        secretNames: ["OPERATOR_TOKEN", "VAULT_MASTER_KEY", "BETTER_AUTH_SECRET"],
        stagingOrigin: "https://g1q-testrun-abc123.workers.dev",
      },
      guard: { production: repo.production },
      workerVersion: "version-1",
    })
    expect(snapshot.candidate.commit).toBe(repo.commit)
    expect(snapshot.environment.migrations).toEqual([...REQUIRED_MIGRATIONS])
    expect(JSON.stringify(snapshot)).not.toContain("secret")
  })
})
