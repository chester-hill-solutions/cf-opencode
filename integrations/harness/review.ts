import { mkdtemp, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { branchGrant, branchScope, sameRun, type BranchScope } from "../../src/branch-grant"
import { parseWorkspacePatch, WORKSPACE_PATCH_HEADER_MAX_BYTES, WORKSPACE_PATCH_MAX_BYTES } from "../../src/workspace-patch"
import { isHiddenPathCharacter } from "../../src/workspace-review-changes"
import { patchGit } from "../../workspace-patch"

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })
type Patch = ReturnType<typeof parseWorkspacePatch> & { slot: string }

async function readScope(file: string) {
  const grants = branchGrant.array().min(1).max(8).parse(await Bun.file(file).json())
  const first = grants[0]
  if (!first) throw new Error("Missing run manifest.")
  const slots = grants.flatMap(grant => grant.slots)
  if (!grants.every(grant => sameRun(first, grant))) throw new Error("Provide the original single-run manifest.")
  return branchScope(branchGrant.parse({ ...first, slots }))
}

async function loadPatch(scope: BranchScope, arg: string): Promise<Patch> {
  const separator = arg.indexOf("=")
  const slot = arg.slice(0, separator)
  if (separator < 1 || !scope.branches.some(branch => branch.slot === slot)) throw new Error("Expected a granted slot=path.patch.")
  const file = Bun.file(arg.slice(separator + 1))
  if (file.size > WORKSPACE_PATCH_HEADER_MAX_BYTES + WORKSPACE_PATCH_MAX_BYTES) throw new Error("Patch exceeds the size limit.")
  const patch = parseWorkspacePatch(new Uint8Array(await file.arrayBuffer()), scope.repository)
  if (patch.revision.base !== scope.expectedBaseCommit) throw new Error(`Wrong base commit for ${slot}.`)
  return { slot, ...patch }
}

async function prepare(root: string, source: string, base: string) {
  const format = base.length === 64 ? "sha256" : "sha1"
  await patchGit(root, ["init", "--template=", "--initial-branch=review", `--object-format=${format}`])
  // Fetch only local committed objects. No checkout, remote configuration or credentials are copied.
  await patchGit(root, ["fetch", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", source, base],
    { env: { GIT_ALLOW_PROTOCOL: "file" } })
  await patchGit(root, ["update-ref", "refs/heads/review", base])
  await patchGit(root, ["read-tree", base])
}

async function apply(root: string, patch: Patch, env: Record<string, string> = {}) {
  if (patch.diff.byteLength) await patchGit(root, ["apply", "--cached", "--whitespace=nowarn", "-"], { input: patch.diff, env })
  return decoder.decode(await patchGit(root, ["write-tree"], { env })).trim()
}

async function inspect(root: string, patch: Patch) {
  const env = { GIT_INDEX_FILE: join(root, ".git", `review-${patch.slot}.index`) }
  await patchGit(root, ["read-tree", patch.revision.base], { env })
  const tree = await apply(root, patch, env)
  if (tree !== patch.revision.tree) throw new Error(`Patch for ${patch.slot} does not reproduce its declared Git tree.`)
  const changes = await treeChanges(root, patch.revision.base, tree)
  return { slot: patch.slot, ...patch.revision, changes }
}

/** Compare actual object IDs and modes, including deletes. Never trust a list from the caller. */
async function treeChanges(root: string, base: string, tree: string) {
  const raw = await patchGit(root, ["diff", "--raw", "--no-abbrev", "--no-renames", "--no-ext-diff", "--no-textconv",
    "-z", base, tree, "--"], { limit: 1024 * 1024 })
  const parts = decoder.decode(raw).split("\0")
  const changes = new Map<string, string>()
  for (let i = 0; i < parts.length - 1; i += 2) {
    const entry = parts[i], path = parts[i + 1]
    if (!entry || !path || [...path].some(isHiddenPathCharacter)) throw new Error("A changed path cannot be displayed safely.")
    changes.set(path, entry)
  }
  return changes
}

function requireDisjoint(reviews: Awaited<ReturnType<typeof inspect>>[]) {
  const owners = new Map<string, string>()
  for (const { slot, changes } of reviews) {
    for (const path of changes.keys()) {
      const key = path.normalize("NFC").toLowerCase()
      const owner = owners.get(key)
      if (owner) throw new Error(`Overlapping changes from ${owner} and ${slot} at ${JSON.stringify(path)}. Resolve before combining.`)
      owners.set(key, slot)
    }
  }
}

export async function reviewBranches(manifest: string, checkout: string, files: string[]) {
  if (!files.length || files.length > 8) throw new Error("Supply one to eight slot=path.patch arguments.")
  const scope = await readScope(manifest)
  const source = await realpath(checkout)
  const patches = await Promise.all(files.map(file => loadPatch(scope, file)))
  if (new Set(patches.map(patch => patch.slot)).size !== patches.length) throw new Error("Supply at most one patch per slot.")
  const root = await mkdtemp(join(tmpdir(), "aboiteau-review-"))
  try {
    await prepare(root, source, scope.expectedBaseCommit)
    const reviews = []
    for (const patch of patches) reviews.push(await inspect(root, patch))
    requireDisjoint(reviews)
    let tree = ""
    for (const patch of patches) tree = await apply(root, patch)
    const actual = await treeChanges(root, scope.expectedBaseCommit, tree)
    const expected = new Map(reviews.flatMap(review => [...review.changes]))
    if (actual.size !== expected.size || [...expected].some(([path, entry]) => actual.get(path) !== entry)) {
      throw new Error("Combined tree differs from the verified branch changes.")
    }
    await patchGit(root, ["checkout-index", "--all"])
    await patchGit(root, ["diff", "--quiet", "--no-ext-diff", "--no-textconv", "--"])
    return { root, runID: scope.runID, repository: scope.repository, base: scope.expectedBaseCommit, tree,
      reviews: reviews.map(({ changes, ...review }) => ({ ...review, paths: [...changes.keys()] })) }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

if (import.meta.main) {
  try {
    const [manifest, checkout, ...files] = process.argv.slice(2)
    if (!manifest || !checkout) throw new Error("Usage: bun integrations/harness/review.ts grants.json CHECKOUT SLOT=PATCH ...")
    process.stdout.write(JSON.stringify(await reviewBranches(manifest, checkout, files), null, 2) + "\n")
  } catch (error) {
    process.stderr.write((error instanceof Error ? error.message : "Review failed.") + "\n")
    process.exitCode = 1
  }
}
