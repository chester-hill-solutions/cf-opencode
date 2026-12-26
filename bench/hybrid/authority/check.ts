import { inspect } from "./contract"
import { fixture } from "./episode"

export async function report() {
  const { rows, history, access } = await fixture()
  const reference = await inspect(rows, history, access, "inspect")
  const issues = [502, 134, 482, 483, 467, 476].map(id => "https://github.com/chester-hill-solutions/cf-opencode/issues/" + id)
  return {
    currentHost: {
      qualified: false, evidence: "Separate episodes; this CLI runs neither Worker nor private host",
      command: "bun run test:workers test/portable-authority.test.ts test/slack-reviewed-draft-episode.test.ts",
      coding: {
        command: "bun --no-env-file scripts/smoke-repository-runtime.ts",
        records: ["source snapshot metadata", "checker pin", "signed check", "result seal"],
        readerLimit: "historical signed patch observation only", currentByteAvailability: "unknown",
        limits: "Synthetic owner and provider; no authenticated four-role history, steer join or publication",
      },
      unresolved: ["director", "authorizer", "executor", "acceptor", "grant revision", "observed effect and usage on the steered turn"],
    },
    reference, issues,
  }
}

async function main(args: string[]) {
  if (args.some(arg => !["--json", "--qualify"].includes(arg))) throw new Error()
  const result = await report()
  console.log(args.includes("--json") ? JSON.stringify(result, null, 2) :
    "Synthetic contract checked. Run the Worker test separately. Current host attribution remains incomplete (#502).")
  if (args.includes("--qualify")) {
    console.error("Blocked #502. Retained Work receipts cannot identify all four roles. Use --json for checks and issues.")
    process.exitCode = 1
  }
}

if (import.meta.main) {
  try {
    await main(Bun.argv.slice(2))
  } catch {
    console.error("No evidence verified. Run with --json or --qualify and check the offline fixture.")
    process.exitCode = 2
  }
}
