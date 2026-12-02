import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { executeRepositoryAction, WorkspaceRepositoryHost } from "../../../workspace-repository"
import { importWorkspaceRepository } from "../../../workspace-repository-import"
import { loopbackGitRunner } from "../harness/repository-import-transport"

const [root, fixtureURL, bindingJSON, expectedCommit] = process.argv.slice(2)
assert.ok(root && fixtureURL && bindingJSON && expectedCommit, "checkout helper arguments are required")

const workspace = join(root, "prepared", "checkout")
const stateRoot = join(root, "prepared", "state")
const runDir = join(root, "prepared", "run")
await Promise.all([workspace, stateRoot, runDir].map(path => mkdir(path, { recursive: true, mode: 0o700 })))

const binding = JSON.parse(bindingJSON)
const host = new WorkspaceRepositoryHost({
  workspace,
  stateRoot,
  runDir,
  authorization: () => process.env.FIXTURE_GIT_TOKEN,
  perform: input => executeRepositoryAction(input, loopbackGitRunner(fixtureURL, binding.repository)),
})
host.configure(binding)

let head: string | null = null
let revision: unknown
const store = {
  async create(files: Array<{path: string; executable?: boolean; data: Uint8Array}>, candidateRevisionID: string) {
    if (head !== null) throw new Error("duplicate memory root")
    revision = {
      revisionID: candidateRevisionID,
      parentRevision: null,
      files: files.map(file => ({ path: file.path, mode: file.executable ? 0o755 : 0o644, data: new Uint8Array(file.data) })),
    }
    head = candidateRevisionID
    return { status: "committed", revisionID: candidateRevisionID }
  },
  async head() { return head },
  async read(revisionID: string) {
    if (revisionID !== head) throw new Error("missing prepared snapshot")
    return revision
  },
}

const imported = await importWorkspaceRepository({ host, workspace, store })
assert.equal(imported.binding.baseCommit, expectedCommit)
assert.equal(imported.reused, false)
process.stdout.write(JSON.stringify({ workspace, stateRoot, runDir, imported }))
