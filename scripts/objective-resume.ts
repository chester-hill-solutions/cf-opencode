import { resumeGoal } from "../integrations/harness/objective-resume"

const help = `bun --no-env-file scripts/objective-resume.ts ORIGIN GOAL_ID [--open]
Print the Work link for a saved goal, or open it in your browser with --open.
Sign in to the account and agent that saved it. No task starts or credentials are read by this command.
Use an HTTPS origin, or HTTP for local development on loopback.`

async function openBrowser(link: string) {
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer.exe" : "xdg-open"
  const child = Bun.spawn([opener, link], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  if (await child.exited !== 0) throw new Error("Browser unavailable")
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === "--help") console.log(help)
else {
  try { console.log(await resumeGoal(args, openBrowser)) }
  catch {
    console.error("Couldn’t prepare the goal link. Check the origin and ID, or omit --open to print the link.\n" + help)
    process.exitCode = 1
  }
}
