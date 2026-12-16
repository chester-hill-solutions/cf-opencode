import { resolve } from "node:path"
import { runR13 } from "./r1-3"
import { runR13Mutations } from "./r1-3-mutations"
import { runR18 } from "./r1-8"
import { runR18Extended } from "./r1-8-extended"
import { runR19 } from "./r1-9"
import { runR19Extended } from "./r1-9-extended"
import { runR17 } from "./r1-7"
import { runG1C } from "./g1-c"
import type { HttpClient } from "./http"
import { HttpClient as Client } from "./http"
import { readAppliedMigrations, type D1BoundStatementLike, type D1Like, type D1StatementLike } from "./d1"
import { preflightErrorCode, loadRepoCandidate, readRequiredEnvironment, runPreflight, type PreflightSnapshot } from "./preflight"
import { renderReceiptMarkdown, serializeReceipt, type CleanupReceipt, type QualificationReceipt } from "./receipt"
import { applyQuotaPolicies, baseQuotaPolicySeed, resetQuotaSeed, seedCoreFixture, type CoreFixture } from "./seed"
import { CfCliR2Probe } from "./deployed-probes"
import { createDeployedLifecycle } from "./deployed-lifecycle"
import { createDeployedBrowserSession } from "./browser-session"
import type { SuiteContext, SuiteOutput } from "./runner"

export const CONFIGURED_SUITES = {
  "r1-9": { status: "implemented", receiptSuite: "r1-9-core" },
  "r1-9-extended": { status: "implemented", receiptSuite: "r1-9-extended" },
  "r1-8": { status: "implemented", receiptSuite: "r1-8-quota" },
  "r1-8-extended": { status: "implemented", receiptSuite: "r1-8-extended" },
  "r1-3": { status: "implemented", receiptSuite: "r1-3-lifecycle" },
  "r1-3-mutations": { status: "implemented", receiptSuite: "r1-3-lifecycle-mutations" },
  "g1-c": {
    status: "implemented",
    receiptSuite: "g1-c-parity",
    reason: "Offline CLI/neutral/MCP parity against fake backends; Work/browser and Slack phases gated as manual follow-ups.",
  },
  "r1-7": {
    status: "implemented",
    receiptSuite: "r1-7-egress",
    reason: "Reuses scripts/provider-egress-qualification fixture/result/scan rules and allowlist contract; container probes are injectable seams offline.",
  },
  browser: { status: "follow-up", reason: "E20/E26 Playwright Work checks require approved browser fixture (manual phase)." },
  slack: { status: "follow-up", reason: "E27 requires private staging Slack workspace and app credentials (manual phase)." },
} as const

export async function runCoreSuites(ctx: SuiteContext): Promise<SuiteOutput[]> {
  await resetSuiteQuota(ctx)
  const r19 = await runR19(ctx)
  await resetSuiteQuota(ctx)
  const r18 = await runR18(ctx)
  await resetSuiteQuota(ctx)
  const r13 = await runR13(ctx)
  return [r19, r18, r13]
}

async function resetSuiteQuota(ctx: SuiteContext): Promise<void> {
  await resetQuotaSeed(ctx.db)
  await applyQuotaPolicies(ctx.db, baseQuotaPolicySeed(ctx.fixture.tenants, ctx.fixture.agents))
}

export async function runAllSuites(ctx: SuiteContext): Promise<SuiteOutput[]> {
  const filterRaw: string = process.env.G1_SUITE_FILTER ?? ""
  const only: string[] = filterRaw.split(",").map((item: string) => item.trim()).filter((item: string) => item.length > 0)
  const runners: Array<{ label: string; run: () => Promise<SuiteOutput[]> }> = [
    { label: "r1-9", run: () => runR19(ctx).then(output => [output]) },
    { label: "r1-8", run: () => runR18(ctx).then(output => [output]) },
    { label: "r1-3", run: () => runR13(ctx).then(output => [output]) },
    { label: "r1-9-extended", run: () => runR19Extended(ctx).then(output => [output]) },
    { label: "r1-8-extended", run: () => runR18Extended(ctx).then(output => [output]) },
    { label: "r1-3-mutations", run: () => runR13Mutations(ctx).then(output => [output]) },
    { label: "r1-7", run: () => runR17(ctx).then(output => [output]) },
    { label: "g1-c", run: () => runG1C(ctx).then(output => [output]) },
  ]
  const coreLabels = new Set(["r1-9", "r1-8", "r1-3"])
  const outputs: SuiteOutput[] = []
  for (const { label, run } of runners) {
    const selected = only.length === 0 || only.includes(label) || (only.includes("core") && coreLabels.has(label))
    if (!selected) continue
    await resetSuiteQuota(ctx)
    outputs.push(...await run())
  }
  return outputs
}

export function buildReceipt(input: {
  suite: string
  runID: string
  snapshot: PreflightSnapshot
  output: SuiteOutput
  cleanup: CleanupReceipt
  generatedAt?: string
}): QualificationReceipt {
  return {
    schema: "g1-qualification/v1",
    suite: input.suite,
    runID: input.runID,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    candidate: input.snapshot.candidate,
    environment: input.snapshot.environment,
    checks: input.output.checks,
    limitations: input.output.limitations,
    residuals: input.output.residuals,
    cleanup: input.cleanup,
  }
}

/** Offline default receipt cleanup block for suite-only unit construction. */
export const CLEANUP_PENDING: CleanupReceipt = {
  attempted: false,
  confirmed: false,
  workerAbsent: false,
  containerAppsAbsent: false,
  d1Absent: false,
  r2Absent: false,
}

class CfCliD1Statement implements D1StatementLike {
  constructor(private readonly db: CfCliD1, private readonly sql: string) {}

  bind(...values: unknown[]): D1BoundStatementLike {
    return {
      first: async <T>() => {
        const rows = await this.db.query(this.sql, values)
        return (rows[0] as T | undefined) ?? null
      },
      all: async <T>() => ({ results: await this.db.query(this.sql, values) as T[] }),
      run: async () => {
        await this.db.query(this.sql, values)
        return { meta: { changes: 1 } }
      },
    }
  }
}

/** cf d1 query takes a JSON request body so bound params keep their positions and JSON types. */
export function d1QueryArgs(databaseID: string, sql: string, params: readonly unknown[]): string[] {
  const body = JSON.stringify(params.length > 0 ? { sql, params } : { sql })
  return ["d1", "query", databaseID, "--body", body]
}

/** Narrow deployed D1 adapter through the supported cf CLI; tests inject their own D1 fake. */
export class CfCliD1 implements D1Like {
  constructor(readonly databaseID: string) {}

  prepare(sql: string): D1StatementLike {
    return new CfCliD1Statement(this, sql)
  }

  async query(sql: string, params: readonly unknown[]): Promise<unknown[]> {
    const child = Bun.spawn(["cf", ...d1QueryArgs(this.databaseID, sql, params)], { stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    if (code !== 0) throw new Error(stderr.trim().slice(0, 120) || "cf_d1_query_failed")
    const parsed = JSON.parse(stdout) as unknown
    return extractD1Rows(parsed)
  }
}

function extractD1Rows(value: unknown): unknown[] {
  if (Array.isArray(value)) {
    if (value.every(item => typeof item === "object" && item !== null && "success" in item)) {
      return value.flatMap(item => extractD1Rows((item as { results?: unknown }).results))
    }
    return value
  }
  if (typeof value === "object" && value !== null) {
    const record = value as { results?: unknown; result?: unknown }
    if (Array.isArray(record.results)) return record.results
    if (record.result !== undefined) return extractD1Rows(record.result)
  }
  return []
}

async function main(): Promise<void> {
  const root = resolve(import.meta.dir, "../..")
  const repo = await loadRepoCandidate(root)
  const env = readRequiredEnvironment(process.env)
  const db = new CfCliD1(env.target.d1DatabaseID)
  const appliedMigrations = await readAppliedMigrations(db)
  const secretNames = (process.env.G1_WORKER_SECRET_NAMES ?? "OPERATOR_TOKEN,VAULT_MASTER_KEY,BETTER_AUTH_SECRET")
    .split(",").map((value: string) => value.trim()).filter(Boolean)
  const workerVars = process.env.G1_WORKER_VARS_JSON
    ? JSON.parse(process.env.G1_WORKER_VARS_JSON) as Record<string, string>
    : { TENANCY_MODE: env.tenancyMode, APP_ORIGIN: new URL(env.target.url).origin, EMAIL_FROM: "g1q@staging.invalid" }
  const snapshot = runPreflight({
    target: env.target,
    approvals: env.approvals,
    tenancyMode: env.tenancyMode,
    imageProfile: env.imageProfile,
    candidate: {
      commit: repo.commit,
      expectedCommit: env.candidateCommit,
      images: repo.images,
      profile: env.imageProfile,
      migrationsPresent: repo.migrations,
      sourceTexts: repo.sourceTexts,
    },
    appliedMigrations,
    workerConfig: { vars: workerVars, secretNames, stagingOrigin: new URL(env.target.url).origin },
    guard: {
      production: repo.production,
      sharedAccountApproved: process.env.G1_APPROVAL_SHARED_ACCOUNT === "approved",
    },
  })
  const client: HttpClient = new Client({ baseUrl: env.target.url, defaultTimeoutMs: 60_000 })
  const fixture: CoreFixture = await seedCoreFixture({
    client, operatorToken: env.operatorToken, db, runID: env.target.runID,
  })
  const r2Bucket = process.env.G1_STAGING_R2_BUCKET?.trim()
  const ctx: SuiteContext = {
    client, operatorToken: env.operatorToken, fixture, db, runID: env.target.runID,
    candidate: snapshot.candidate,
    ...(r2Bucket ? { r2: new CfCliR2Probe(r2Bucket) } : {}),
    browserSession: createDeployedBrowserSession({ baseUrl: env.target.url, db }),
    lifecycle: createDeployedLifecycle({
      client, operatorToken: env.operatorToken, fixture, ...(r2Bucket ? { r2Bucket } : {}),
    }),
  }
  const outputs = await runAllSuites(ctx)
  const dir = process.env.G1_RECEIPT_DIR || resolve(root, ".wrangler/g1-receipts")
  const scan = { secrets: [env.operatorToken, ...fixture.secretScan.secrets], markers: fixture.secretScan.markers }
  for (const output of outputs) {
    const receipt = buildReceipt({
      suite: output.suite, runID: env.target.runID, snapshot, output, cleanup: CLEANUP_PENDING,
    })
    const json = serializeReceipt(receipt, scan)
    await Bun.write(resolve(dir, `g1-${output.suite}-deployed.json`), json)
    await Bun.write(resolve(dir, `g1-${output.suite}-deployed.md`), renderReceiptMarkdown(receipt, scan))
  }
  const failedChecks = outputs.flatMap(output =>
    output.checks.filter(check => !check.pass).map(check => `${output.suite}:${check.checkID}`))
  console.log(JSON.stringify({
    ok: failedChecks.length === 0, runID: env.target.runID,
    suites: outputs.map(o => o.suite), failedChecks, receiptDir: dir,
  }))
  if (failedChecks.length > 0) process.exitCode = 1
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: { code: preflightErrorCode(error) } }))
    process.exitCode = 1
  }
}
