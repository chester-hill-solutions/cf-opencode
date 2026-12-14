import { createPublicKey, verify } from "node:crypto"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { branchTargets } from "../src/branch-grant"
import { orders, pilot } from "../integrations/harness/objective-spec"
import { checkout, digest, git, seed } from "../integrations/harness/objective-git"
import { capture, freezeChecker, independentChecker, inspectPatch } from "../scripts/repository-runtime/check"

async function fixture(run: (scratch: string, root: string, branch: string) => Promise<void>, scale = 1000) {
  const scratch = await mkdtemp(join(tmpdir(), "broker-check-"))
  try {
    const target = (await branchTargets({ ...pilot, slots: ["contract"] })).branches[0]
    if (!target) throw new Error("Missing branch")
    const branch = target.selection.workingBranch
    const root = join(scratch, "checkout")
    const source = join(scratch, "source")
    await seed(source)
    await checkout(root, source, branch)
    await writeFile(join(root, "contract.json"), JSON.stringify({ unit: "mill", scale }) + "\n")
    await run(scratch, root, branch)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

for (const scale of [999, 1000]) test("independently checks the exported patch for scale " + scale, () =>
  fixture(async (scratch, root, branch) => {
    const criteria = digest(JSON.stringify(["objective-criteria-v1", orders.contract.acceptanceCriteria]))
    const plan = { ...pilot, branch, criteria, goal: digest(orders.contract.goal), assignment: digest("task") }
    const reviewer = await independentChecker()
    const { checker, publicKey } = reviewer.pin
    const before = await capture(root, branch)
    const result = await reviewer.inspect(scratch, plan, before, true)
    const { tree, workspace, patch } = result
    const { signature } = result.check
    expect(tree).toMatch(/^[0-9a-f]{40}$/)
    const x = Buffer.from(publicKey, "hex").toString("base64url")
    const key = createPublicKey({ format: "jwk", key: { kty: "OKP", crv: "Ed25519", x } })
    for (const pass of [false, true]) {
      const message = ["repository-check-v1", plan.assignment, criteria, checker, tree, workspace, patch, pass, true]
      expect(verify(null, Buffer.from(JSON.stringify(message)), key, Buffer.from(signature, "hex"))).toBe(pass === (scale === 1000))
    }
    expect(result.check).toEqual({ assignment: plan.assignment, criteria, checker, workspace: before.workspace,
      patch: result.patch, tree, signature, completed: true, pass: scale === 1000 })
    expect(result.workspace).toBe(before.workspace)
    expect(result.checker).toBe(checker)
    expect(await git(root, "rev-parse", "HEAD")).toBe(pilot.expectedBaseCommit)
  }, scale))

for (const flag of ["--assume-unchanged", "--skip-worktree", "ignored"]) test("rejects a second edit hidden by " + flag, () =>
  fixture(async (_scratch, root, branch) => {
    if (flag === "ignored") {
      await mkdir(join(root, ".git/info"), { recursive: true })
      await writeFile(join(root, ".git/info/exclude"), "ignored.json\n")
      await writeFile(join(root, "ignored.json"), "unreviewed")
    } else {
      await git(root, "update-index", flag, "consumer.json")
      await writeFile(join(root, "consumer.json"), "unreviewed")
    }
    expect(await git(root, "status", "--porcelain", "--untracked-files=all")).toBe("M contract.json")
    expect(await git(root, "diff", "--numstat")).toBe("1\t1\tcontract.json")
    await expect(capture(root, branch)).rejects.toThrow()
  }))

test("declines a fresh assignment outside the independent check's coverage", () =>
  fixture(async (scratch, root, branch) => {
    const criteria = digest(JSON.stringify(["objective-criteria-v1", "One dollar equals 2000 mills."]))
    const plan = { ...pilot, branch, criteria, goal: digest(orders.contract.goal), assignment: digest("new task") }
    const before = await capture(root, branch)
    const checker = await freezeChecker()
    await expect(inspectPatch(scratch, plan, before, checker)).rejects.toThrow("Unsupported criteria")
    const changed = { ...plan, goal: digest("Replace the consumer") }
    await expect(inspectPatch(scratch, changed, before, checker)).rejects.toThrow("Unsupported goal")
  }))

test("observes workspace drift between capture and independent review", () =>
  fixture(async (scratch, root, branch) => {
    const criteria = digest(JSON.stringify(["objective-criteria-v1", orders.contract.acceptanceCriteria]))
    const plan = { ...pilot, branch, criteria, goal: digest(orders.contract.goal), assignment: digest("task") }
    const before = await capture(root, branch)
    await writeFile(join(root, "contract.json"), '{"unit":"mill","scale":999}\n')
    const proof = await inspectPatch(scratch, plan, before, await freezeChecker())
    expect(proof.check.pass).toBe(true)
    expect(proof.workspace).not.toBe(proof.check.workspace)
  }))
