import { mkdtemp, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { randomBytes } from "node:crypto"
import { branchGrant, branchScope } from "../../src/branch-grant"
import { sha256Hex } from "../../src/control-auth"

const usage = "bun integrations/harness/grant.ts [--split] TENANT AGENT https://github.com/OWNER/REPO BASE COMMIT SLOT [SLOT ...]"

export async function issueBranches(args: string[], parent = homedir()) {
  const split = args[0] === "--split"
  const [tenantID, agentID, repository, baseBranch, expectedBaseCommit, ...slots] = args.slice(split ? 1 : 0)
  const runID = crypto.randomUUID()
  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
  const scope = { runID, tenantID, agentID, repository, baseBranch, expectedBaseCommit, slots, expiresAt }
  const validated = branchGrant.parse({ ...scope, tokenSHA256: "0".repeat(64) })
  await branchScope(validated)
  const groups = split ? slots.map(slot => [slot]) : [slots]
  const directory = await mkdtemp(join(parent, ".aboiteau-branches-"))
  const write = (name: string, content: string) => writeFile(join(directory, name), content + "\n", { flag: "wx", mode: 0o600 })
  const grants = await Promise.all(groups.map(async group => {
    const token = randomBytes(32).toString("hex")
    await write(split ? `${group[0]}.token` : "supervisor.token", token)
    return { ...validated, slots: group, tokenSHA256: await sha256Hex(token) }
  }))
  await write("grants.json", JSON.stringify(grants))
  return directory
}

if (import.meta.main) {
  try {
    process.stdout.write(await issueBranches(process.argv.slice(2)) + "\n")
  } catch {
    process.stderr.write(`Could not issue grants. Check the arguments and home directory permissions.\n${usage}\n`)
    process.exitCode = 1
  }
}
