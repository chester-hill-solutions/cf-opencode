import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { reviewBranches } from "./review"
import { exportChange, change, checkout, git, observeContract } from "./objective-git"
import { verifyCandidate } from "./objective-oracle"
import { pilot, slots } from "./objective-spec"
import { offlineManifest, type Witness } from "./objective-witness"

interface Exercise {
  scratch: string
  source: string
  checkerSHA256: string
  witness: Witness
}

async function prepare({ scratch, source, witness }: Exercise) {
  const contract = join(scratch, "contract")
  const consumer = join(scratch, "consumer")
  const manifest = join(scratch, "manifest.json")
  await writeFile(manifest, JSON.stringify(offlineManifest), { flag: "wx", mode: 0o600 })
  await checkout(contract, source, witness.receipts[0].workingBranch)
  await checkout(consumer, source, witness.receipts[1].workingBranch)
  const priorInput = await observeContract(consumer)
  await change(contract, "contract", "initial")
  await change(consumer, "consumer", "initial")
  const currentInput = await observeContract(contract)
  if (priorInput === currentInput) throw new Error("Fixture failed to change the contract.")
  return { contract, consumer, priorInput, currentInput, manifest }
}

type Files = Awaited<ReturnType<typeof prepare>>
type Patch = Awaited<ReturnType<typeof exportChange>>

async function combine(plan: Exercise, files: Files, patches: Patch[]) {
  const review = await reviewBranches(files.manifest, plan.source, patches.map(patch => patch.slot + "=" + patch.file))
  try {
    const workers = plan.witness.receipts.map((row, index) => {
      const reviewed = review.reviews[index]
      const patch = patches[index]
      if (!reviewed || !patch || reviewed.slot !== row.slot || reviewed.slot !== patch.slot ||
        reviewed.tree !== patch.tree || reviewed.commit !== patch.commit) throw new Error("Changed worker evidence.")
      if (reviewed.paths.length !== 1 || reviewed.paths[0] !== row.slot + ".json") throw new Error("Unexpected changed paths.")
      return { ...row, paths: reviewed.paths, tree: patch.tree, commit: patch.commit, observedContractSHA256: files.currentInput }
    })
    if (review.runID !== pilot.runID || review.base !== pilot.expectedBaseCommit) throw new Error("Review used a different plan.")
    await git(review.root, "commit", "-m", "Check the combined fixture")
    const commit = await git(review.root, "rev-parse", "HEAD")
    const candidate = { commit, tree: review.tree, checkerSHA256: plan.checkerSHA256, contractInput: files.currentInput }
    const stale = await verifyCandidate(review.root, { ...candidate, consumerInput: files.priorInput })
    const refresh = async () => {
      const consumerInput = await observeContract(review.root)
      const integration = await verifyCandidate(review.root, { ...candidate, consumerInput })
      return { workers, integration }
    }
    return { stale, refreshed: await refresh() }
  } finally {
    await rm(review.root, { recursive: true, force: true })
  }
}

export async function compose(plan: Exercise) {
  const files = await prepare(plan)
  const provider = await exportChange(files.contract, "contract", plan.scratch)
  const consumer = () => exportChange(files.consumer, "consumer", plan.scratch)
  const initial = await combine(plan, files, [provider, await consumer()])
  if (initial.stale.accepted || initial.refreshed.integration.accepted) throw new Error("Stale consumer passed the independent check.")
  // One bounded local rewrite. No worker order, inference or retry of a failed external operation.
  await change(files.consumer, "consumer", "repair")
  const repaired = await combine(plan, files, [provider, await consumer()])
  const { integration, workers } = repaired.refreshed
  if (repaired.stale.accepted || !integration.accepted || repaired.stale.tree !== integration.tree ||
    repaired.stale.commit !== integration.commit) throw new Error("The repaired tree lacks current evidence.")
  for (const [index, slot] of slots.entries()) {
    if (await git(files[slot], "rev-parse", "HEAD") !== workers[index]?.commit) throw new Error("Worker moved before review completed.")
  }
  return { workers, integration, history: [initial.stale, initial.refreshed.integration, repaired.stale] }
}
