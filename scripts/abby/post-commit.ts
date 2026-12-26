import { check } from "./queue"

// Local-only entrypoint. No delivery client or model credentials in the hook.
try {
  const report = check(process.argv[2] ?? process.cwd())
  if (report.findings.length) console.log("Abby queued", report.findings.length, "review candidates for", report.commit)
} catch {
  console.log("Abby could not inspect this commit. Use the full quality checks.")
}
