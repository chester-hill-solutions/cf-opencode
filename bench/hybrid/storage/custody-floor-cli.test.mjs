import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { CUSTODY_FORMATS, CUSTODY_SYNTHETIC_LABEL, custodyDigest } from "./custody-floor.mjs"
import {
  FIXTURE_IDS, FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS, buildFixtureCut, buildTwoCutFixture,
} from "./custody-floor-fixture.mjs"

const CLI = new URL("./custody-floor-cli.mjs", import.meta.url).pathname
let cuts
const roots = []

async function newRoot(prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

async function writeFixture(dir, fixture) {
  await mkdir(dir, { recursive: true })
  const records = {
    envelope: fixture.envelope, floor: fixture.floor, freeze: fixture.freezeReceipt,
    mapping: fixture.mapping, lineage: fixture.keyLineage, authorization: fixture.authorization,
  }
  for (const [name, value] of Object.entries(records)) {
    await writeFile(join(dir, `${name}.json`), JSON.stringify(value))
  }
}

function cliArgs(archiveDir, options) {
  const {
    headDir, keyFile, trustOnFirstUse = false,
    tenant = FIXTURE_IDS.tenantID, workspace = FIXTURE_IDS.workspaceID,
    scope = FIXTURE_IDS.ledgerScope, namespace = FIXTURE_IDS.archiveNamespace,
  } = options
  const args = [
    CLI, "verify",
    "--envelope", join(archiveDir, "envelope.json"),
    "--floor", join(archiveDir, "floor.json"),
    "--freeze", join(archiveDir, "freeze.json"),
    "--mapping", join(archiveDir, "mapping.json"),
    "--lineage", join(archiveDir, "lineage.json"),
    "--authorization", join(archiveDir, "authorization.json"),
    "--trust-anchors", join(options.verifierDir, "trust-anchors.json"),
    "--key-file", keyFile,
    "--tenant", tenant,
    "--workspace", workspace,
    "--ledger-scope", scope,
    "--namespace", namespace,
    "--head-dir", headDir,
    "--now", String(FIXTURE_TIMES.now),
  ]
  if (trustOnFirstUse) args.push("--trust-on-first-use")
  if (options.expectedHeadSequence !== undefined) {
    args.push("--expected-head-sequence", String(options.expectedHeadSequence))
  }
  if (options.expectedHeadDigest !== undefined) {
    args.push("--expected-head-digest", options.expectedHeadDigest)
  }
  return args
}

function runCli(args, cwd) {
  const started = Date.now()
  const result = spawnSync(process.execPath, args, { encoding: "utf8", env: {}, cwd, timeout: 15_000 })
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    elapsedMs: Date.now() - started,
  }
}

function parseReport(run) {
  expect(run.stderr).toBe("")
  const report = JSON.parse(run.stdout)
  expect(report.synthetic).toBe(true)
  expect(report.label).toBe(CUSTODY_SYNTHETIC_LABEL)
  return report
}

function runCliAsync(args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd, env: {} })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stdout.on("data", chunk => { stdout += chunk })
    child.stderr.setEncoding("utf8")
    child.stderr.on("data", chunk => { stderr += chunk })
    child.on("error", reject)
    child.on("close", status => resolve({ status, stdout, stderr }))
  })
}

beforeAll(async () => { cuts = await buildTwoCutFixture() })
afterAll(async () => { await Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true }))) })

test("two isolated local roots and processes rehearse the synthetic refusal matrix offline", async () => {
  const archiveRoot = await newRoot("custody-archive-root-")
  const verifierRoot = await newRoot("custody-verifier-root-")
  const keyRoot = await newRoot("custody-key-root-")
  expect(new Set([archiveRoot, verifierRoot, keyRoot]).size).toBe(3)
  const cutA = join(archiveRoot, "cut-a")
  const cutB = join(archiveRoot, "cut-b")
  const tampered = join(archiveRoot, "tampered")
  await writeFixture(cutA, cuts.a)
  await writeFixture(cutB, cuts.b)
  await writeFixture(tampered, cuts.b)
  const tamperedEnvelope = JSON.parse(await readFile(join(tampered, "envelope.json"), "utf8"))
  tamperedEnvelope.ciphertext = tamperedEnvelope.ciphertext.slice(0, -4) + "AAAA"
  await writeFile(join(tampered, "envelope.json"), JSON.stringify(tamperedEnvelope))
  await writeFile(join(verifierRoot, "trust-anchors.json"), JSON.stringify(FIXTURE_TRUST_ANCHORS))
  const keyFile = join(keyRoot, "key.json")
  await writeFile(keyFile, JSON.stringify({ keyID: FIXTURE_IDS.keyID, key: cuts.a.rawArchiveKeyBase64 }))
  const wrongKeyFile = join(keyRoot, "wrong-key.json")
  await writeFile(wrongKeyFile, JSON.stringify({
    keyID: FIXTURE_IDS.keyID, key: Buffer.alloc(32, 0x5b).toString("base64"),
  }))
  const headDir = join(verifierRoot, "head")
  await mkdir(headDir, { mode: 0o700 })
  const headFile = join(headDir, "floor-head.json")
  const keyMaterial = cuts.a.rawArchiveKeyBase64
  const baseOptions = { headDir, keyFile, verifierDir: verifierRoot }

  const firstUseFailure = runCli(cliArgs(cutA, baseOptions), verifierRoot)
  expect(firstUseFailure.status).toBe(1)
  expect(parseReport(firstUseFailure).status).toBe("refused")
  expect(parseReport(firstUseFailure).reason).toMatch(/trust-on-first-use/)
  await expect(stat(headFile)).rejects.toThrow()

  const acceptA = runCli(cliArgs(cutA, { ...baseOptions, trustOnFirstUse: true }), verifierRoot)
  expect(acceptA.status).toBe(0)
  expect(acceptA.elapsedMs).toBeLessThan(5000)
  expect(parseReport(acceptA)).toMatchObject({ status: "verified", floorSequence: 1 })
  expect(JSON.parse(await readFile(headFile, "utf8")).entries.map(entry => entry.sequence)).toEqual([1])

  const acceptB = runCli(cliArgs(cutB, baseOptions), verifierRoot)
  expect(acceptB.status).toBe(0)
  expect(acceptB.elapsedMs).toBeLessThan(5000)
  expect(parseReport(acceptB)).toMatchObject({ status: "verified", floorSequence: 2 })
  expect(JSON.parse(await readFile(headFile, "utf8")).entries.map(entry => entry.sequence)).toEqual([1, 2])
  const headAfterB = await readFile(headFile, "utf8")
  const entryB = JSON.parse(headAfterB).entries[1]
  const pinB = { expectedHeadSequence: entryB.sequence, expectedHeadDigest: custodyDigest(entryB) }
  const wrongPin = runCli(cliArgs(cutB, { ...baseOptions, expectedHeadSequence: 2, expectedHeadDigest: "0".repeat(64) }), verifierRoot)
  expect(wrongPin.status).toBe(1)
  expect(parseReport(wrongPin).reason).toMatch(/does not match the external pin/)
  expect(await readFile(headFile, "utf8")).toBe(headAfterB)
  const correctPin = runCli(cliArgs(cutB, { ...baseOptions, ...pinB }), verifierRoot)
  expect(correctPin.status).toBe(0)
  expect(parseReport(correctPin)).toMatchObject({ status: "verified", floorSequence: 2 })
  expect(await readFile(headFile, "utf8")).toBe(headAfterB)

  const replayA = runCli(cliArgs(cutA, { ...baseOptions, workspace: FIXTURE_IDS.workspaceID }), verifierRoot)
  expect(replayA.status).toBe(1)
  expect(parseReport(replayA).reason).toMatch(/stale floor replay or joint rollback/)
  expect(await readFile(headFile, "utf8")).toBe(headAfterB)

  const wrongTenant = runCli(cliArgs(cutB, {
    ...baseOptions, tenant: "12121212-1212-4212-8212-121212121212",
  }), verifierRoot)
  expect(wrongTenant.status).toBe(1)
  expect(parseReport(wrongTenant).reason).toMatch(/tenant, workspace or ledger scope differs/)
  expect(await readFile(headFile, "utf8")).toBe(headAfterB)

  const wrongKey = runCli(cliArgs(cutB, { ...baseOptions, keyFile: wrongKeyFile }), verifierRoot)
  expect(wrongKey.status).toBe(1)
  expect(parseReport(wrongKey).reason).toMatch(/archive key or ciphertext failed authentication/)
  expect(await readFile(headFile, "utf8")).toBe(headAfterB)

  const tamperedRun = runCli(cliArgs(tampered, baseOptions), verifierRoot)
  expect(tamperedRun.status).toBe(1)
  expect(parseReport(tamperedRun).reason).toMatch(/archive digest differs from manifest|archive length differs/)
  expect(await readFile(headFile, "utf8")).toBe(headAfterB)

  const outputs = [firstUseFailure, acceptA, acceptB, wrongPin, correctPin, replayA, wrongTenant, wrongKey, tamperedRun]
  for (const run of outputs) {
    expect(run.stdout).not.toContain(keyMaterial)
    expect(run.stderr).not.toContain(keyMaterial)
    expect(run.stdout).not.toMatch(/cloudflare|wrangler/i)
  }
  expect((await readFile(headFile, "utf8"))).not.toContain(keyMaterial)
})

test("concurrent verifier processes serialize competing floor appends without lost updates", async () => {
  const archiveRoot = await newRoot("custody-concurrent-archive-")
  const verifierRoot = await newRoot("custody-concurrent-verifier-")
  const keyRoot = await newRoot("custody-concurrent-key-")
  const cutA = join(archiveRoot, "cut-a")
  const cutB = join(archiveRoot, "cut-b")
  const cutAlt = join(archiveRoot, "cut-alt")
  const alternate = await buildFixtureCut({
    variant: "B", sequence: 2, generation: 2, previousFloorDigest: cuts.a.floorDigest,
    revisionID: "e1e1e1e1-1111-4111-8111-111111111111", workspaceData: "cut alternate\n",
  })
  await writeFixture(cutA, cuts.a)
  await writeFixture(cutB, cuts.b)
  await writeFixture(cutAlt, alternate)
  await writeFile(join(verifierRoot, "trust-anchors.json"), JSON.stringify(FIXTURE_TRUST_ANCHORS))
  const keyFile = join(keyRoot, "key.json")
  await writeFile(keyFile, JSON.stringify({ keyID: FIXTURE_IDS.keyID, key: cuts.a.rawArchiveKeyBase64 }))
  const headDir = join(verifierRoot, "head")
  await mkdir(headDir, { mode: 0o700 })
  const headFile = join(headDir, "floor-head.json")
  const baseOptions = { headDir, keyFile, verifierDir: verifierRoot }

  const acceptA = runCli(cliArgs(cutA, { ...baseOptions, trustOnFirstUse: true }), verifierRoot)
  expect(acceptA.status).toBe(0)
  const [first, second] = await Promise.all([
    runCliAsync(cliArgs(cutB, baseOptions), verifierRoot),
    runCliAsync(cliArgs(cutAlt, baseOptions), verifierRoot),
  ])
  const statuses = [first.status, second.status].sort((left, right) => left - right)
  expect(statuses).toEqual([0, 1])
  const winner = first.status === 0 ? first : second
  const loser = first.status === 0 ? second : first
  expect(parseReport(winner)).toMatchObject({ status: "verified", floorSequence: 2 })
  expect(parseReport(loser).status).toBe("refused")
  const head = JSON.parse(await readFile(headFile, "utf8"))
  expect(head.entries.map(entry => entry.sequence)).toEqual([1, 2])
  expect([cuts.b.floorDigest, alternate.floorDigest]).toContain(head.entries[1].floorDigest)
  expect(await readdir(headDir)).toEqual(["floor-head.json"])
})

test("concurrent stale-lock recovery lets one next floor succeed and refuses the loser cleanly", async () => {
  const archiveRoot = await newRoot("custody-stale-archive-")
  const verifierRoot = await newRoot("custody-stale-verifier-")
  const keyRoot = await newRoot("custody-stale-key-")
  const cutA = join(archiveRoot, "cut-a")
  const cutB = join(archiveRoot, "cut-b")
  const cutAlt = join(archiveRoot, "cut-alt")
  const alternate = await buildFixtureCut({
    variant: "B", sequence: 2, generation: 2, previousFloorDigest: cuts.a.floorDigest,
    revisionID: "e2e2e2e2-2222-4222-8222-222222222222", workspaceData: "cut alternate stale recovery\n",
  })
  await writeFixture(cutA, cuts.a)
  await writeFixture(cutB, cuts.b)
  await writeFixture(cutAlt, alternate)
  await writeFile(join(verifierRoot, "trust-anchors.json"), JSON.stringify(FIXTURE_TRUST_ANCHORS))
  const keyFile = join(keyRoot, "key.json")
  await writeFile(keyFile, JSON.stringify({ keyID: FIXTURE_IDS.keyID, key: cuts.a.rawArchiveKeyBase64 }))
  const headDir = join(verifierRoot, "head")
  await mkdir(headDir, { mode: 0o700 })
  const headFile = join(headDir, "floor-head.json")
  const baseOptions = { headDir, keyFile, verifierDir: verifierRoot }

  const acceptA = runCli(cliArgs(cutA, { ...baseOptions, trustOnFirstUse: true }), verifierRoot)
  expect(acceptA.status).toBe(0)
  const staleLockPath = join(headDir, "floor-head.lock")
  await writeFile(staleLockPath, JSON.stringify({
    format: CUSTODY_FORMATS.headLock, version: 1, pid: 2147483647,
    token: "stale-recovery-token", acquiredAt: FIXTURE_TIMES.now,
  }), { mode: 0o600 })

  const [first, second] = await Promise.all([
    runCliAsync(cliArgs(cutB, baseOptions), verifierRoot),
    runCliAsync(cliArgs(cutAlt, baseOptions), verifierRoot),
  ])
  const statuses = [first.status, second.status].sort((left, right) => left - right)
  expect(statuses).toEqual([0, 1])
  const winner = first.status === 0 ? first : second
  const loser = first.status === 0 ? second : first
  const winnerFixture = first.status === 0 ? cuts.b : alternate
  const loserCut = first.status === 0 ? cutAlt : cutB
  expect(parseReport(winner)).toMatchObject({ status: "verified", floorSequence: 2 })
  expect(parseReport(loser).status).toBe("refused")
  const head = JSON.parse(await readFile(headFile, "utf8"))
  expect(head.entries.map(entry => entry.sequence)).toEqual([1, 2])
  expect(head.entries[1].floorDigest).toBe(winnerFixture.floorDigest)
  expect(await readdir(headDir)).toEqual(["floor-head.json"])

  const headAfterWinner = await readFile(headFile, "utf8")
  const retry = runCli(cliArgs(loserCut, baseOptions), verifierRoot)
  expect(retry.status).toBe(1)
  expect(parseReport(retry).reason).toMatch(/stale floor replay|joint rollback|previous|not monotonic/)
  expect(await readFile(headFile, "utf8")).toBe(headAfterWinner)
})
