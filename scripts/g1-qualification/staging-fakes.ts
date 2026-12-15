import {
  CANDIDATE_SOURCES, DEFAULT_PRODUCTION_SURFACE, REQUIRED_MIGRATIONS,
  type ProductionSurface,
} from "./preflight"
import {
  readStagingDeployConfig, type StagingDeployConfig, type StagingRepoState,
} from "./staging-config"
import type { CommandOptions, CommandResult, StagingCommandRunner, StagingFileSystem, StagingHttpClient, StagingHttpResult } from "./staging-runtime"

function r2ItemKey(item: unknown): string | undefined {
  if (typeof item === "string") return item
  if (typeof item !== "object" || item === null) return undefined
  const value = (item as { key?: unknown }).key
  return typeof value === "string" ? value : undefined
}

export const STAGING_ROOT = "/repo"
export const STAGING_COMMIT = "a".repeat(40)
export const STAGING_RUN_ID = "g1q-testrun-abc123"
export const STAGING_OPERATOR_TOKEN = "fresh-staging-operator-token-123456"
export const STAGING_VAULT_KEY = "ab".repeat(32)
export const STAGING_AUTH_SECRET = "fresh-staging-better-auth-secret-0123456789"
export const STAGING_IMAGES = {
  base: `registry.cloudflare.com/staging-account-0001/cf-opencode-conversation-base@sha256:${"1".repeat(64)}`,
  evented: `registry.cloudflare.com/staging-account-0001/cf-opencode-conversation-evented@sha256:${"1".repeat(64)}`,
}

export function stagingEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    G1_RUN_ID: STAGING_RUN_ID,
    G1_STAGING_URL: `https://${STAGING_RUN_ID}.workers.dev`,
    G1_STAGING_WORKER_NAME: `${STAGING_RUN_ID}-worker`,
    G1_STAGING_CONTAINER_NAME: `${STAGING_RUN_ID}-container`,
    G1_STAGING_ACCOUNT_ID: "staging-account-0001",
    G1_STAGING_D1_NAME: `${STAGING_RUN_ID}-db`,
    G1_STAGING_R2_BUCKET: `${STAGING_RUN_ID}-r2`,
    G1_APPROVAL_CONFIRM: "run-disposable-g1-qualification",
    G1_APPROVAL_BILLING: "approved",
    G1_APPROVAL_SECURITY: "approved",
    G1_APPROVAL_REF: "approval-2026-12-15",
    G1_MAX_CONTAINERS: "4",
    G1_MAX_CONTAINER_MINUTES: "30",
    G1_PROVIDER_SPEND_CAP_USD: "0",
    G1_TENANCY_MODE: "strict",
    G1_IMAGE_PROFILE: "custom-1cpu-2gib",
    G1_OPERATOR_TOKEN: STAGING_OPERATOR_TOKEN,
    G1_VAULT_MASTER_KEY: STAGING_VAULT_KEY,
    G1_BETTER_AUTH_SECRET: STAGING_AUTH_SECRET,
    G1_CANDIDATE_COMMIT: STAGING_COMMIT,
    G1_EXPECTED_COMMIT: STAGING_COMMIT,
    ...overrides,
  }
}

export function stagingConfig(overrides: Record<string, string | undefined> = {}): StagingDeployConfig {
  return readStagingDeployConfig(stagingEnv(overrides))
}

export function stagingRepo(production: ProductionSurface = DEFAULT_PRODUCTION_SURFACE): StagingRepoState {
  return {
    production,
    candidate: {
      commit: STAGING_COMMIT,
      images: { ...STAGING_IMAGES },
      migrationsPresent: [...REQUIRED_MIGRATIONS],
      sourceTexts: Object.fromEntries(
        Object.entries(CANDIDATE_SOURCES).map(([file, markers]) => [file, markers.join("\n")]),
      ),
      config: {
        compatibilityDate: "2026-11-05",
        compatibilityFlags: ["nodejs_compat"],
        crons: ["*/15 * * * *"],
        ratelimits: [
          { name: "API_RATE_LIMIT", namespaceID: "1001", limit: 60, period: 60 },
          { name: "AUTH_RATE_LIMIT", namespaceID: "1002", limit: 30, period: 60 },
        ],
      },
    },
  }
}

export class FakeStagingFiles implements StagingFileSystem {
  readonly files = new Map<string, { content: string; mode: number }>()
  readonly links = new Map<string, string>()

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.links.has(path)
  }

  async read(path: string): Promise<string> {
    const file = this.files.get(path)
    if (!file) throw new Error("missing_file")
    return file.content
  }

  async write(path: string, content: string, options: { mode?: number } = {}): Promise<void> {
    this.files.set(path, { content, mode: options.mode ?? 0o600 })
  }

  async link(target: string, path: string): Promise<void> {
    this.links.set(path, target)
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path)
    this.links.delete(path)
  }

  async removeDir(path: string): Promise<void> {
    for (const key of [...this.files.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.files.delete(key)
    }
    for (const key of [...this.links.keys()]) {
      if (key === path || key.startsWith(`${path}/`)) this.links.delete(key)
    }
  }
}

export interface FakeRunnerOptions {
  migrationRows?: string[]
  failOn?: string[]
  files?: FakeStagingFiles
  createdR2Objects?: unknown[]
}

interface DeployFiles {
  config: string
  secrets: string
  secretMode: number
  cwd?: string
  packageJson?: string
}

export class FakeCfRunner implements StagingCommandRunner {
  readonly calls: string[] = []
  readonly workers = new Set<string>()
  readonly d1 = new Map<string, string>()
  readonly r2 = new Map<string, unknown[]>()
  readonly containers = new Map<string, string[]>()
  readonly files: FakeStagingFiles
  readonly deploySnapshots: Array<DeployFiles> = []
  failOn: string[]
  private counter = 0
  private migrationRows: string[] | undefined
  private createdR2Objects: unknown[]

  constructor(options: FakeRunnerOptions = {}) {
    this.files = options.files ?? new FakeStagingFiles()
    this.failOn = options.failOn ?? []
    this.migrationRows = options.migrationRows
    this.createdR2Objects = options.createdR2Objects ?? []
  }

  private shouldFail(args: string[]): boolean {
    const joined = args.join(" ")
    return this.failOn.some(prefix => joined === prefix || joined.startsWith(`${prefix} `))
  }

  private ok(stdout = ""): CommandResult {
    return { code: 0, stdout, stderr: "" }
  }

  private listWorkersOrD1(args: string[]): CommandResult | undefined {
    if (args[0] === "workers" && args[1] === "list") {
      return this.ok(JSON.stringify({ result: [...this.workers].map(name => ({ id: name, name })) }))
    }
    if (args[0] === "d1" && args[1] === "list") {
      return this.ok(JSON.stringify({ result: [...this.d1].map(([name, uuid]) => ({ uuid, name })) }))
    }
    return undefined
  }

  private listStorageOrContainers(args: string[]): CommandResult | undefined {
    if (args[0] === "r2" && args[1] === "buckets" && args[2] === "list") {
      return this.ok(JSON.stringify({ result: [...this.r2.keys()].map(name => ({ name })) }))
    }
    if (args[0] === "containers" && args[1] === "applications" && args[2] === "list") {
      const name = args[args.indexOf("--name") + 1] ?? ""
      const ids = this.containers.get(name) ?? []
      return this.ok(JSON.stringify({ result: ids.map(id => ({ id, name })) }))
    }
    return undefined
  }

  private handleList(args: string[]): CommandResult | undefined {
    return this.listWorkersOrD1(args) ?? this.listStorageOrContainers(args)
  }

  private createR2(args: string[]): CommandResult {
    const name = args[args.indexOf("--name") + 1] ?? ""
    this.r2.set(name, [...this.createdR2Objects])
    return this.ok()
  }

  private createD1(args: string[]): CommandResult {
    const name = args[args.indexOf("--name") + 1] ?? ""
    this.counter += 1
    const id = `staging-d1-id-${this.counter}`
    this.d1.set(name, id)
    return this.ok(JSON.stringify({ result: { uuid: id, name } }))
  }

  private handleCreate(args: string[]): CommandResult | undefined {
    if (args[0] === "r2" && args[1] === "buckets" && args[2] === "create") return this.createR2(args)
    if (args[0] === "d1" && args[1] === "create") return this.createD1(args)
    return undefined
  }

  private captureDeploy(args: string[], cwd: string): DeployFiles | undefined {
    const config = this.files.files.get(`${cwd}/cloudflare.config.ts`)
    const relative = args[args.indexOf("--secrets-file") + 1] ?? ""
    const secrets = this.files.files.get(`${cwd}/${relative}`)
    if (!config || !secrets) return undefined
    const packageJson = this.files.files.get(`${cwd}/package.json`)?.content
    const snapshot = {
      config: config.content, secrets: secrets.content, secretMode: secrets.mode,
      cwd, ...(packageJson === undefined ? {} : { packageJson }),
    }
    this.deploySnapshots.push(snapshot)
    return snapshot
  }

  private registerDeployTargets(config: string): void {
    const worker = /worker: \{\n\s{4}name: "([^"]+)"/.exec(config)?.[1]
    const container = /const container = defineContainer\(\{\n\s{2}name: "([^"]+)"/.exec(config)?.[1]
    if (worker) this.workers.add(worker)
    if (!container) return
    this.counter += 1
    this.containers.set(container, [...(this.containers.get(container) ?? []), `app-${this.counter}`])
  }

  private handleDeploy(args: string[], cwd: string): CommandResult {
    const captured = this.captureDeploy(args, cwd)
    if (captured) this.registerDeployTargets(captured.config)
    return this.ok("deployed")
  }

  private handleD1(args: string[]): CommandResult | undefined {
    if (args[1] === "migrations" && args[2] === "apply") return this.ok()
    if (args[1] !== "query") return undefined
    const sql = args[args.indexOf("--sql") + 1] ?? ""
    if (sql.includes("d1_migrations")) {
      const rows = (this.migrationRows ?? [...REQUIRED_MIGRATIONS]).map(name => ({ name }))
      return this.ok(JSON.stringify({ result: [{ success: true, results: rows }] }))
    }
    return this.ok(JSON.stringify({ result: [{ success: true, results: [] }] }))
  }

  private deleteWorker(args: string[]): CommandResult {
    this.workers.delete(args[2] ?? "")
    return this.ok()
  }

  private deleteContainer(args: string[]): CommandResult {
    const id = args[3] ?? ""
    for (const [name, ids] of this.containers) this.containers.set(name, ids.filter(item => item !== id))
    return this.ok()
  }

  private deleteD1(args: string[]): CommandResult {
    const id = args[2] ?? ""
    for (const [name, uuid] of this.d1) if (uuid === id) this.d1.delete(name)
    return this.ok()
  }

  private deleteR2(args: string[]): CommandResult {
    this.r2.delete(args[3] ?? "")
    return this.ok()
  }

  private deleteR2Object(args: string[]): CommandResult {
    const key = args[3] ?? ""
    const bucket = args[args.indexOf("--bucket-name") + 1] ?? ""
    const objects = this.r2.get(bucket)
    if (objects) this.r2.set(bucket, objects.filter(item => item !== key && r2ItemKey(item) !== key))
    return this.ok()
  }

  private deleteWorkerOrContainer(args: string[]): CommandResult | undefined {
    if (args[0] === "workers" && args[1] === "delete") return this.deleteWorker(args)
    if (args[0] === "containers" && args[1] === "applications" && args[2] === "delete") return this.deleteContainer(args)
    return undefined
  }

  private deleteD1OrR2(args: string[]): CommandResult | undefined {
    if (args[0] === "d1" && args[1] === "delete") return this.deleteD1(args)
    if (args[0] === "r2" && args[1] === "buckets" && args[2] === "delete") return this.deleteR2(args)
    return undefined
  }

  private handleDelete(args: string[]): CommandResult | undefined {
    return this.deleteWorkerOrContainer(args) ?? this.deleteD1OrR2(args)
  }

  private listR2Objects(args: string[]): CommandResult {
    const objects = this.r2.get(args[args.indexOf("--bucket-name") + 1] ?? "") ?? []
    return this.ok(JSON.stringify({ result: objects.map(key => ({ key })) }))
  }

  private r2ObjectRoute(args: string[]): CommandResult | undefined {
    if (args[0] !== "r2" || args[1] !== "objects") return undefined
    if (args[2] === "list") return this.listR2Objects(args)
    if (args[2] === "delete") return this.deleteR2Object(args)
    return undefined
  }

  private route(args: string[], options: CommandOptions = {}): CommandResult | undefined {
    const listed = this.handleList(args) ?? this.r2ObjectRoute(args)
    if (listed) return listed
    if (args[0] === "deploy") return this.handleDeploy(args, options.cwd ?? STAGING_ROOT)
    return this.handleCreate(args) ?? this.handleD1(args) ?? this.handleDelete(args)
  }

  async run(command: string, args: string[], options: CommandOptions = {}): Promise<CommandResult> {
    if (command !== "cf") return { code: 127, stdout: "", stderr: "unexpected_command" }
    this.calls.push(args.join(" "))
    if (this.shouldFail(args)) return { code: 1, stdout: "", stderr: "synthetic failure" }
    return this.route(args, options) ?? { code: 1, stdout: "", stderr: "unhandled_fake_command" }
  }
}

export class FakeStagingHttp implements StagingHttpClient {
  readonly calls: Array<{ url: string; headers: Record<string, string> }> = []
  handler: ((url: string, headers: Record<string, string>) => StagingHttpResult | undefined) | undefined

  async get(url: string, headers: Record<string, string> = {}): Promise<StagingHttpResult> {
    this.calls.push({ url, headers })
    const custom = this.handler?.(url, headers)
    if (custom) return custom
    if (url.endsWith("/api/health")) {
      return headers.authorization === `Bearer ${STAGING_OPERATOR_TOKEN}`
        ? { status: 200, body: JSON.stringify({ ok: true }) }
        : { status: 401, body: JSON.stringify({ ok: false }) }
    }
    if (url.endsWith("/health")) return { status: 200, body: "ok" }
    return { status: 404, body: "not found" }
  }
}
