import { realpath } from "node:fs/promises"
import { patchGit, verifyWorkspacePatchTree } from "../workspace-patch"
import { parseWorkspacePatch, WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES } from "../src/workspace-patch"

const decoder = new TextDecoder()

async function assertCleanBase(root: string, base: string) {
  const head = decoder.decode(await patchGit(root, ["rev-parse", "--verify", "HEAD"])).trim()
  if (head !== base) throw new Error(`Checkout HEAD is ${head}. The patch requires base ${base}.`)
  const { byteLength } = await patchGit(root, ["status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none"], { limit: 1024 * 1024 })
  if (byteLength) throw new Error("The checkout has local changes. Use a clean checkout before applying the patch.")
}

async function apply(file: string, checkout: string) {
  const input = Bun.file(file)
  if (input.size > WORKSPACE_PATCH_MAX_BYTES + WORKSPACE_PATCH_HEADER_MAX_BYTES) throw new Error("The patch exceeds the size limit.")
  const { revision, diff } = parseWorkspacePatch(new Uint8Array(await input.arrayBuffer()))
  const directory = await realpath(checkout)
  const root = decoder.decode(await patchGit(directory, ["rev-parse", "--show-toplevel"])).replace(/\n$/, "")
  await assertCleanBase(root, revision.base)
  await verifyWorkspacePatchTree(root, revision, diff)
  if (diff.byteLength) {
    await assertCleanBase(root, revision.base)
    await patchGit(root, ["apply", "--index", "--check", "--whitespace=nowarn", "-"], { input: diff })
    await patchGit(root, ["apply", "--index", "--whitespace=nowarn", "-"], { input: diff })
  }
  const result = decoder.decode(await patchGit(root, ["write-tree"])).trim()
  if (result !== revision.tree) throw new Error("The staged tree differs from the review. Inspect git status before committing.")
  console.log(`Verified staged tree ${result}`)
}

if (import.meta.main) {
  try {
    const [file, checkout = process.cwd(), ...rest] = process.argv.slice(2)
    if (!file || rest.length) throw new Error("Usage: bun scripts/workspace-patch.ts <patch-file> [checkout]")
    await apply(file, checkout)
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Could not apply the workspace patch.")
    process.exitCode = 1
  }
}
