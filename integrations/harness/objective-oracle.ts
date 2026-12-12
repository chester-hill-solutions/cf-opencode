import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { patchGit } from "../../workspace-patch"
import { digest, git } from "./objective-git"
import type { PilotCheck } from "./objective-pilot-types"
import { pilot } from "./objective-spec"

// Frozen expected bytes and examples live outside the three workspaces. Never run a candidate's code.
const expected = {
  "consumer.json": '{"prefix":"USD ","divisor":1000,"places":3}\n',
  "contract.json": '{"unit":"mill","scale":1000}\n',
}
const examples = [[1250, "USD 1.250"], [-1, "USD -0.001"], [0, "USD 0.000"]] as const

function gitObject(type: string, bytes: Buffer) {
  return createHash("sha1").update(type + " " + bytes.length + "\0").update(bytes).digest()
}

/** Rebuild every object ID from the frozen acceptance data, independent of patches and Git's index. */
function expectedTree() {
  const entries = Object.entries(expected).flatMap(([name, body]) => [
    Buffer.from("100644 " + name + "\0"), gitObject("blob", Buffer.from(body)),
  ])
  return gitObject("tree", Buffer.concat(entries)).toString("hex")
}

export async function freezeChecker() {
  return digest(await readFile(import.meta.path))
}

export type Candidate = {
  commit: string; tree: string; checkerSHA256: string; contractInput: string; consumerInput: string
}

async function verifyRevision(root: string, candidate: Candidate) {
  const parents = await git(root, "rev-list", "--parents", "-1", "HEAD")
  if (parents !== candidate.commit + " " + pilot.expectedBaseCommit) throw new Error("Integration head or base changed.")
  if (await git(root, "rev-parse", "HEAD^{tree}") !== candidate.tree) throw new Error("Integration tree changed.")
  if (await git(root, "status", "--porcelain", "--untracked-files=all", "--ignored")) throw new Error("Dirty integration workspace.")
  if (candidate.checkerSHA256 !== await freezeChecker()) throw new Error("Checker changed since the plan was frozen.")
}

function checkAmounts(bytes: Uint8Array) {
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  if (typeof data.prefix !== "string" || !Number.isSafeInteger(data.divisor) || !Number.isInteger(data.places)) return false
  return examples.every(([mills, required]) => data.prefix + (mills / data.divisor).toFixed(data.places) === required)
}

export async function verifyCandidate(root: string, candidate: Candidate): Promise<PilotCheck> {
  await verifyRevision(root, candidate)
  const { commit, tree, checkerSHA256, consumerInput, contractInput } = candidate
  const contractSHA256 = digest(await patchGit(root, ["cat-file", "blob", commit + ":contract.json"]))
  const consumer = await patchGit(root, ["cat-file", "blob", commit + ":consumer.json"])
  const findings: string[] = []
  if (contractInput !== contractSHA256) findings.push("Contract evidence does not match the integrated bytes.")
  if (consumerInput !== contractSHA256) findings.push("Consumer used an older contract. Recheck it against mills.")
  if (contractSHA256 !== digest(expected["contract.json"])) findings.push("The contract does not define one dollar as 1000 mills.")
  if (!checkAmounts(consumer)) findings.push("Consumer formats cents instead of mills. Expected 1250 mills to display as USD 1.250.")
  if (tree !== expectedTree()) findings.push("The full Git tree differs from the frozen acceptance fixture.")
  await verifyRevision(root, candidate)
  return { commit, tree, checkerSHA256, contractSHA256, consumerInputSHA256: consumerInput, accepted: findings.length === 0, findings }
}
