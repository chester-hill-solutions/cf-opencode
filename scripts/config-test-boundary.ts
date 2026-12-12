export const LIFECYCLE_TEST_ENTRY = "./test/fixtures/worker.ts"

type Binding = { name: string; class_name: string; [key: string]: unknown }
type Export = { type: string; storage?: string; [key: string]: unknown }
interface RuntimeConfig {
  main?: string
  durable_objects?: { bindings?: Binding[]; [key: string]: unknown }
  d1_databases?: { binding: string; database_id?: string }[]
  send_email?: { name: string }[]
  exports?: Record<string, Export>
  [key: string]: unknown
}

/** Compare the name-to-class mapping, not just the two sets of names. */
export function runtimeBindingProblems(prod: RuntimeConfig, test: RuntimeConfig): string[] {
  const problems: string[] = []
  const bindings = (config: RuntimeConfig) => ({
    durable_objects: (config.durable_objects?.bindings ?? []).map(b => `${b.name}=${b.class_name}`).sort(),
    d1_databases: (config.d1_databases ?? []).map(b => b.binding).sort(),
    send_email: (config.send_email ?? []).map(b => b.name).sort(),
  })
  const actual = bindings(prod)
  const fixture = bindings(test)
  for (const kind of ["durable_objects", "d1_databases", "send_email"] as const) {
    if (JSON.stringify(actual[kind]) !== JSON.stringify(fixture[kind])) {
      problems.push(`${kind} bindings differ (prod ${actual[kind].join(", ")}, test ${fixture[kind].join(", ")})`)
    }
  }
  const tenancy = prod.d1_databases?.find(db => db.binding === "TENANCY")
  if (!tenancy?.database_id) problems.push("production requires a TENANCY database id")
  else if (test.d1_databases?.some(db => db.database_id === tenancy.database_id)) {
    problems.push("tests must not target the production TENANCY database")
  }
  if (!actual.send_email.includes("EMAIL")) problems.push("production requires the EMAIL binding for verification")
  return problems
}

const WRAPPER_LINES = [
  'export { default } from "../../src/index"',
  'export { Conversation } from "../../src/conversation"',
  'export { Settings } from "../../src/settings-do"',
  'export { BrokerEgress } from "../../src/provider-channel/broker-egress"',
  'export { ProviderEgress } from "../../src/provider-egress-entrypoint"',
  'export { WorkspaceEgress } from "../../src/workspace-egress-entrypoint"',
  'export { LifecycleProbe } from "./lifecycle-host"',
]

/** Permit only the test-only bridge; all runtime config comparisons still run. */
export function normalizeLifecycleTestBoundary(
  production: RuntimeConfig,
  test: RuntimeConfig,
  wrapperSource = "",
): { config: RuntimeConfig; problems: string[] } {
  const problems: string[] = []
  const isProbe = (binding: Binding) => binding.name === "LIFECYCLE_PROBE" || binding.class_name === "LifecycleProbe"
  if (production.durable_objects?.bindings?.some(isProbe) || production.exports?.LifecycleProbe) {
    problems.push("LifecycleProbe must never be exported or bound in production")
  }
  if (test.main !== LIFECYCLE_TEST_ENTRY) return { config: test, problems }

  const lines = wrapperSource.split("\n").map((line) => line.trim()).filter(Boolean)
  if (production.main !== "src/index.ts" || JSON.stringify(lines) !== JSON.stringify(WRAPPER_LINES)) {
    problems.push("test entry must only re-export the production Worker and the allowlisted LifecycleProbe")
  }
  const probes = test.durable_objects?.bindings?.filter(isProbe) ?? []
  const probe = probes[0]
  if (probes.length !== 1 || probe?.name !== "LIFECYCLE_PROBE" || probe.class_name !== "LifecycleProbe" ||
    Object.keys(probe).sort().join(",") !== "class_name,name") {
    problems.push("test LifecycleProbe binding must be exactly the local LIFECYCLE_PROBE class binding")
  }
  const exported = test.exports?.LifecycleProbe
  if (!exported || exported.type !== "durable-object" || exported.storage !== "sqlite" ||
    Object.keys(exported).sort().join(",") !== "storage,type") {
    problems.push("test LifecycleProbe export must be exactly a SQLite Durable Object")
  }
  const { LifecycleProbe: _probe, ...runtimeExports } = test.exports ?? {}
  return {
    config: {
      ...test,
      main: production.main,
      durable_objects: {
        ...test.durable_objects,
        bindings: test.durable_objects?.bindings?.filter((binding) => !isProbe(binding)),
      },
      exports: runtimeExports,
    },
    problems,
  }
}
