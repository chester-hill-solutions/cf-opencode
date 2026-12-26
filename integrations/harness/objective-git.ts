import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { patchGit } from "../../workspace-patch"
import { workspacePatchHeader } from "../../src/workspace-patch"
import { pilot, type Slot } from "./objective-spec"

const encoder = new TextEncoder()
const identity = {
  GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "author@objective.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "author@objective.invalid", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
}

export function digest(bytes: string | Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex")
}

export async function git(root: string, ...args: string[]) {
  return new TextDecoder().decode(await patchGit(root, args, { env: identity })).trim()
}

async function init(root: string) {
  await mkdir(root)
  await git(root, "init", "--object-format=sha1", "--template=", "--initial-branch=main")
}

async function write(root: string, key: Slot, value: object) {
  const file = key + ".json"
  await writeFile(join(root, file), JSON.stringify(value) + "\n", { mode: 0o600 })
  await git(root, "add", file)
}

export async function seed(root: string) {
  await init(root)
  await git(root, "remote", "add", "origin", pilot.repository)
  await write(root, "contract", { unit: "cent", scale: 100 })
  await write(root, "consumer", { prefix: "$", divisor: 100, places: 2 })
  await git(root, "commit", "-m", "Lock the input fixture")
  return git(root, "rev-parse", "HEAD")
}

/** Isolated repositories. Fetch committed bytes over the file protocol only, without copying remotes. */
export async function checkout(root: string, source: string, branch: string) {
  await init(root)
  await git(root, "remote", "add", "origin", pilot.repository)
  await patchGit(root, ["fetch", "--no-tags", "--no-recurse-submodules", "--", source, pilot.expectedBaseCommit],
    { env: { GIT_ALLOW_PROTOCOL: "file" } })
  await git(root, "checkout", "-b", branch, pilot.expectedBaseCommit)
  if (await git(root, "rev-parse", "HEAD") !== pilot.expectedBaseCommit) throw new Error("Worker missed the frozen base.")
}

export async function observeContract(root: string) {
  return digest(await readFile(join(root, "contract.json")))
}

export async function change(root: string, slot: Slot, attempt: "initial" | "repair") {
  if (slot === "contract") await write(root, slot, { unit: "mill", scale: 1000 })
  else {
    const scale = attempt === "initial" ? 100 : 1000
    await write(root, slot, { prefix: "USD ", divisor: scale, places: Math.log10(scale) })
  }
  await git(root, "commit", "-m", slot + " " + attempt)
}

export async function exportChange(root: string, slot: Slot, output: string) {
  const base = pilot.expectedBaseCommit
  const commit = await git(root, "rev-parse", "HEAD")
  const tree = await git(root, "rev-parse", "HEAD^{tree}")
  const diff = await patchGit(root, ["diff", "--full-index", "--binary", "--no-ext-diff", "--no-textconv", base, commit, "--"])
  const file = join(output, slot + "-" + commit + ".patch")
  const header = workspacePatchHeader(pilot.repository, { base, commit, tree })
  await writeFile(file, Buffer.concat([encoder.encode(header), diff]), { flag: "wx", mode: 0o600 })
  return { slot, file, commit, tree }
}
