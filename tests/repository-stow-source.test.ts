import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { digest, git, seed } from "../integrations/harness/objective-git"
import { pilot } from "../integrations/harness/objective-spec"
import { verifyStowSource } from "../scripts/repository-runtime/stow-source"
import { describeRepositorySource } from "../src/provider-channel/repository-source-snapshot"
import { parseWorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { captureWorkspaceSource } from "../workspace-source-checkpoint"

async function fixture(scale: number, changeConsumer = false) {
  const scratch = await mkdtemp(join(tmpdir(), "stow-git-test-"))
  const workspace = join(scratch, "source")
  const files = () => Promise.all(["consumer.json", "contract.json"].map(async path => ({
    path, mode: 0o644, data: new Uint8Array(await readFile(join(workspace, path))),
  })))
  try {
    const baseCommit = await seed(workspace)
    const binding = parseWorkspaceRepositoryReceipt({
      schemaVersion: 1, bindingID: crypto.randomUUID(), repository: pilot.repository, status: "bound",
      baseCommit, expectedBaseCommit: pilot.expectedBaseCommit, baseBranch: pilot.baseBranch, workingBranch: "fixture/contract",
    })
    await git(workspace, "checkout", "-b", binding.workingBranch)
    const parent = { revisionID: crypto.randomUUID(), parentRevision: null, files: await files() }
    if (changeConsumer) await writeFile(join(workspace, "consumer.json"), "{}\n")
    await writeFile(join(workspace, "contract.json"), JSON.stringify({ unit: "mill", scale }) + "\n")
    const selected = { revisionID: crypto.randomUUID(), parentRevision: parent.revisionID, files: await files() }
    const patch = await captureWorkspaceSource({ workspace, workspaceRepository: binding })
    const snapshot = await describeRepositorySource({
      binding, bindingSHA256: digest(JSON.stringify(binding)), approvalSHA256: digest("approval"),
      assignment: digest("assignment"), criteria: digest("criteria"), objectiveID: pilot.runID,
      objectiveRevision: 1, turnID: "turn_fixture",
    }, patch, digest(patch))
    return { binding, snapshot, parent, selected }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

for (const scale of [999, 1000]) test(`preserves genuine ${scale}-mills evidence for independent review`, async () => {
  const { binding, snapshot, parent, selected } = await fixture(scale)
  selected.files.reverse()
  await verifyStowSource(binding, snapshot, parent, selected)
})

test("refuses a matching Git capture and Stow tree with an additional consumer edit", async () => {
  const { binding, snapshot, parent, selected } = await fixture(1000, true)
  await expect(verifyStowSource(binding, snapshot, parent, selected)).rejects.toThrow("Repository source changed")
})

test("rejects changed binding, ancestry, base and retained Git facts", async () => {
  const { binding, snapshot, parent, selected } = await fixture(1000)
  const changed = { ...binding, bindingID: crypto.randomUUID() }
  await expect(verifyStowSource(changed, snapshot, parent, selected)).rejects.toThrow()
  await expect(verifyStowSource(binding, snapshot, { ...parent, parentRevision: crypto.randomUUID() }, selected)).rejects.toThrow()
  await expect(verifyStowSource(binding, snapshot, parent, { ...selected, parentRevision: null })).rejects.toThrow()
  const oid = "a".repeat(40)
  const other = { ...binding, baseCommit: oid, expectedBaseCommit: oid }
  const rebound = { ...snapshot, base: oid, bindingSHA256: digest(JSON.stringify(other)) }
  await expect(verifyStowSource(other, rebound, parent, selected)).rejects.toThrow()
  for (const mismatch of [{ base: oid }, { tree: oid }, { commit: oid }, { patch: digest("other") }, { bytes: snapshot.bytes - 1 }]) {
    await expect(verifyStowSource(binding, { ...snapshot, ...mismatch }, parent, selected)).rejects.toThrow()
  }
}, 15000)

test("refuses substituted bytes, modes and incomplete or extra files on either side", async () => {
  const { binding, snapshot, parent, selected } = await fixture(1000)
  for (const revision of [parent, selected]) {
    const [consumer, contract] = revision.files
    if (!consumer || !contract) throw new Error("Missing fixture files")
    for (const files of [
      [consumer, { ...contract, data: new Uint8Array([0xff]) }],
      [{ ...consumer, mode: 0o755 }, contract],
      [consumer, { ...contract, mode: 0o755 }],
      [contract], [consumer, contract, { ...consumer, path: "extra" }], [consumer, contract, contract],
    ]) {
      const input = revision === parent ? { ...parent, files } : parent
      const output = revision === selected ? { ...selected, files } : selected
      await expect(verifyStowSource(binding, snapshot, input, output)).rejects.toThrow()
    }
  }
}, 15000)
