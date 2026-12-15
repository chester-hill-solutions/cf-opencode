import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const ISSUE_PATH = /^\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/issues\/[1-9][0-9]*\/?$/
const INVALID_RESPONSE = "GitHub returned an invalid issue response."

function validatedIssueUrl(value: string): string | undefined {
  let parsed: URL | null
  try {
    parsed = new URL(value)
  } catch {
    parsed = null
  }
  if (!parsed) return undefined
  if (parsed.origin !== "https://github.com" || parsed.protocol !== "https:" || parsed.username || parsed.password || !ISSUE_PATH.test(parsed.pathname)) {
    return undefined
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, "")}`
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined
}

export async function issueAsText(input: string): Promise<string> {
  const url = validatedIssueUrl(input)
  if (!url) throw new Error("--issue must be an HTTPS github.com/owner/repo/issues/<number> URL.")
  const env = { ...process.env }
  for (const name of ["ABOITEAU_API_KEY", "OPERATOR_TOKEN", "API_TOKEN", "MCP_TOKEN"]) delete env[name]

  let stdout: string
  try {
    ({ stdout } = await execFileAsync("gh", ["issue", "view", url, "--json", "title,body,url"], {
      env: { ...env, GH_PROMPT_DISABLED: "1" },
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
    }))
  } catch (error) {
    if (errorCode(error) === "ENOENT") throw new Error("GitHub CLI (gh) is required to use --issue.")
    throw new Error("Could not look up the GitHub issue. Check gh setup and try again.")
  }

  return formatIssue(stdout, url)
}

function formatIssue(stdout: string, requestedUrl: string): string {
  const result = parseIssueResponse(stdout)
  const canonicalUrl = validatedIssueUrl(result.url)
  if (!canonicalUrl || canonicalUrl.split("/").at(-1) !== requestedUrl.split("/").at(-1)) {
    throw new Error(INVALID_RESPONSE)
  }
  const body = result.body ?? ""
  return `# ${result.title}\n\nSource: ${canonicalUrl}${body ? `\n\n${body}` : ""}`
}

function parseIssueResponse(stdout: string): { title: string; body: string | null; url: string } {
  let result: unknown
  try {
    result = JSON.parse(stdout)
  } catch {
    throw new Error(INVALID_RESPONSE)
  }
  if (typeof result !== "object" || result === null || Array.isArray(result)) {
    throw new Error(INVALID_RESPONSE)
  }
  const issue = result as { title?: unknown; body?: unknown; url?: unknown }
  if (typeof issue.title !== "string" || !issue.title.trim() ||
      (issue.body !== null && typeof issue.body !== "string") || typeof issue.url !== "string") {
    throw new Error(INVALID_RESPONSE)
  }
  return { title: issue.title, body: issue.body, url: issue.url }
}
