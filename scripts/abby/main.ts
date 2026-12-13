import { deliver } from "./delivery"
import { install } from "./install"
import { check, pending, printReport, queueDir, readReport } from "./queue"

const [action, sha, extra] = process.argv.slice(2)
const root = process.cwd()

async function main() {
  const dir = queueDir(root)
  if (extra) throw new Error("Unexpected arguments")
  if (action === "check") return printReport(check(root, sha))
  if (action === "list" && !sha) {
    const ids = pending(dir)
    console.log(ids.length, "commits awaiting review")
    for (const id of ids.slice(0, 10)) printReport(readReport(dir, id))
    return
  }
  if (action === "submit" && sha) {
    console.log("Abby Work turn", await deliver(dir, sha, process.env))
    return
  }
  if (action === "install" && !sha) {
    await install(root)
    console.log("Installed a local-only post-commit check for this repository and linked worktrees.")
    return
  }
  throw new Error("Choose an action")
}

if (import.meta.main) {
  main().catch(() => {
    console.error("Abby action incomplete. See docs/abby.md. Check Work before retrying an uncertain submission.")
    process.exitCode = 1
  })
}
