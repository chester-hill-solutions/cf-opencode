import { join } from "node:path"
import { z } from "zod"
import { branchScope } from "../../src/branch-grant"
import { workTurnURL } from "../../src/work-turn-link"
import { prepareObjective } from "../../src/objective-plan"
import { objective, origin, pilot, slots } from "./objective-spec"

const id = z.string().regex(/^turn_[a-f0-9-]{36}$/)
const receipt = z.strictObject({
  slot: z.enum(slots), state: z.literal("queued"), turnID: id, workURL: z.string(), workingBranch: z.string(),
})
const sha = z.string().regex(/^[0-9a-f]{64}$/)
export const handoff = z.strictObject({
  planSHA256: sha, turns: z.tuple([id, id]),
  message: z.strictObject({
    turnID: id, digest: sha, deliveries: z.literal(1), incorporation: z.literal("unknown"), modelConsumption: z.literal("unknown"),
  }),
})
const witness = z.strictObject({
  coordination: handoff,
  runID: z.literal(pilot.runID), tenantID: z.literal(pilot.tenantID), agentID: z.literal(pilot.agentID),
  repository: z.literal(pilot.repository), baseBranch: z.literal(pilot.baseBranch), expectedBaseCommit: z.literal(pilot.expectedBaseCommit),
  providerCalls: z.literal(0),
  receipts: z.tuple([receipt, receipt]),
  recovered: z.strictObject({
    slot: z.literal("contract"), turnID: id, originalAdmissionCount: z.literal(1), oldGrantRejected: z.literal(true),
  }),
})
export type Witness = z.infer<typeof witness>

// Only offline review metadata. These hashes never authorize a worker.
export const offlineManifest = slots.map(slot => ({
  ...pilot, slots: [slot], expiresAt: "2000-01-01T00:00:00.000Z", tokenSHA256: "0".repeat(64),
}))

async function verifyCoordination(evidence: Witness) {
  const [first, second] = evidence.receipts
  const { planSHA256, turns, message } = evidence.coordination
  if (planSHA256 !== (await prepareObjective(objective)).fingerprint || turns[0] !== first.turnID ||
    turns[1] !== second.turnID || message.turnID !== second.turnID) throw new Error("Objective receipt mismatch.")
}

export async function verifiedWitness(value: unknown): Promise<Witness> {
  const parsed = witness.safeParse(value)
  if (!parsed.success) throw new Error("Missing or invalid local admission evidence.")
  const evidence = parsed.data
  const [first, second] = evidence.receipts
  await verifyCoordination(evidence)
  if (first.turnID === second.turnID || first.turnID !== evidence.recovered.turnID) throw new Error("Turn identity mismatch.")
  for (const [index, grant] of offlineManifest.entries()) {
    const row = evidence.receipts[index]
    const target = (await branchScope(grant)).branches[0]
    if (!row || !target || row.slot !== target.slot || row.workingBranch !== target.selection.workingBranch ||
      row.workURL !== workTurnURL(new URL(origin), target.key, row.turnID)) throw new Error("Branch receipt does not belong to this assignment.")
  }
  return evidence
}

export async function runLocalWorker(scratch: string) {
  const root = join(import.meta.dir, "../..")
  const output = join(scratch, "receipts.json")
  const executable = Bun.which("node")
  if (!executable) throw new Error("Node.js is required for the local Workers harness.")
  const child = Bun.spawn([
    executable, "node_modules/vitest/vitest.mjs", "run", "test/objective-pilot.test.ts", "--reporter=json", "--outputFile=" + output,
  ], {
    cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore",
    env: { PATH: process.env.PATH, HOME: scratch, CI: "1", WRANGLER_SEND_METRICS: "false", CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false" },
    signal: AbortSignal.timeout(180_000),
  })
  if (await child.exited !== 0) throw new Error("Local Worker checks failed. Run vitest run test/objective-pilot.test.ts for diagnostics.")
  return readEvidence(output)
}

async function readEvidence(output: string) {
  const report = await Bun.file(output).json()
  const suite = report.testResults[0]
  const test = suite?.assertionResults[0]
  if (report.success !== true || report.numPassedTests !== 1 || suite?.status !== "passed" || test?.status !== "passed") {
    throw new Error("No passing Worker witness.")
  }
  return verifiedWitness(test.meta.pilotEvidence)
}
