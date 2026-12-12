import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { compose } from "../integrations/harness/objective-composition"
import { seed } from "../integrations/harness/objective-git"
import { freezeChecker } from "../integrations/harness/objective-oracle"
import type { PilotReceipt } from "../integrations/harness/objective-pilot-types"
import { goal, pilot, objective } from "../integrations/harness/objective-spec"
import { runLocalWorker } from "../integrations/harness/objective-witness"
import { renderObjectiveReview } from "./objective-review"

/** A self-contained local exercise. No user-supplied URL, grant, source repository or test command. */
export async function runObjectivePilot(signal?: AbortSignal): Promise<PilotReceipt> {
  signal?.throwIfAborted()
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-objective-"))
  try {
    const source = join(scratch, "source")
    const checkerSHA256 = await freezeChecker()
    if (checkerSHA256 !== objective.checkerSHA256) throw new Error("Independent checker no longer matches the approved plan.")
    const baseCommit = await seed(source)
    if (baseCommit !== pilot.expectedBaseCommit) throw new Error("The starting revision differs from the frozen fixture.")
    signal?.throwIfAborted()
    const witness = await runLocalWorker(scratch)
    signal?.throwIfAborted()
    const result = await compose({ scratch, source, checkerSHA256, witness })
    signal?.throwIfAborted()
    return {
      kind: "local-objective-pilot", runID: pilot.runID, repository: pilot.repository, baseCommit, goal,
      ...result, recovered: witness.recovered, coordination: witness.coordination,
      usage: { providerCalls: witness.providerCalls, paidUSD: 0, spendCeilingUSD: 0 },
      publication: "simulated-only",
      limitations: [
        "Both queued turns were cancelled before execution. Local Git fixtures produced the changes.",
        "One message reached a cold recipient once. Incorporation and model consumption remain unknown.",
        "The local Worker verified admission and recovery. No hosted image was checked.",
        "Work links refer to the isolated test deployment. The temporary repositories and Worker state are discarded.",
        "No publication or remote-head check occurred. Approval, hosted recovery and external use remain unproven.",
      ],
    }
  } finally { await rm(scratch, { recursive: true, force: true }) }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2)
    if (args.length > 1 || (args.length === 1 && args[0] !== "--html")) throw new Error("Usage: bun --no-env-file scripts/objective-pilot.ts [--html]")
    const receipt = await runObjectivePilot()
    process.stdout.write((args[0] === "--html" ? renderObjectiveReview(receipt) : JSON.stringify(receipt, null, 2)) + "\n")
  } catch (error) {
    process.stderr.write("Pilot stopped without approval. " + (error instanceof Error ? error.message : "Check the local fixture.") + "\n")
    process.exitCode = 1
  }
}
