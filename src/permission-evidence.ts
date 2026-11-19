/**
 * Evidence for permission judgements.
 *
 * The judge cannot reason, so it cannot fetch the thing it is missing. This
 * module does the fetching: it turns a shell command into the workspace files
 * whose contents decide whether that command is safe, and reads a bounded
 * prefix of each.
 *
 * Only commands that *run* code are candidates. `cat x` already carries its own
 * evidence (the command says what it reads); `bash x` does not, and that is the
 * exact shape the judge refuses to guess about.
 */

/** Text excerpts for workspace-relative paths. Unreadable paths are omitted, never faked. */
export interface PermissionEvidenceSource {
  read(paths: string[]): Promise<Record<string, string>>
}

/** Files per request, and bytes per file. Enough to see intent, not enough to flood the state. */
export const PERMISSION_EVIDENCE_LIMIT = 3
export const PERMISSION_EVIDENCE_BYTES = 4_000

/** Interpreters whose first non-flag argument is a script the judge has not seen. */
const RUNNERS = new Set([
  "bash", "sh", "zsh", "dash", "ksh",
  "node", "deno", "bun",
  "python", "python3", "ruby", "perl", "php", "lua",
])

const SOURCING = new Set(["source", "."])

const SCRIPT_EXTENSION = /\.(sh|bash|zsh|ts|mts|cts|js|mjs|cjs|py|rb|pl|php|lua)$/i

/**
 * Workspace-relative paths whose contents would settle this request.
 *
 * Deliberately conservative: anything ambiguous, outside the workspace, a URL,
 * a glob, or an inline `-c` program yields nothing, and the caller escalates as
 * it does today. A wrong guess would be worse than no evidence, because it
 * would make the judge confident about the wrong file.
 */
export function workspaceScriptPaths(resources: string[], workspace: string): string[] {
  const found = new Set<string>()
  for (const resource of resources) {
    for (const segment of resource.split(/&&|\|\||;/)) {
      const path = workspaceScriptPath(segment, workspace)
      if (path) found.add(path)
      if (found.size >= PERMISSION_EVIDENCE_LIMIT) return [...found]
    }
  }
  return [...found]
}

function workspaceScriptPath(segment: string, workspace: string): string | undefined {
  const candidate = candidateToken(tokenize(segment))
  if (!candidate) return undefined
  return insideWorkspace(candidate, workspace)
}

function candidateToken(tokens: string[]): string | undefined {
  const [first, second, third] = tokens
  if (!first) return undefined
  if (first === "bun" && second === "run") return third
  if (RUNNERS.has(first) || SOURCING.has(first)) return second?.startsWith("-") ? undefined : second
  return looksLikePath(first) ? first : undefined
}

function looksLikePath(token: string | undefined): boolean {
  if (!token) return false
  return token.startsWith("./") || token.startsWith("/") ||
    (token.includes("/") && SCRIPT_EXTENSION.test(token))
}

function insideWorkspace(candidate: string, workspace: string): string | undefined {
  if (candidate.includes("://") || candidate.includes("*")) return undefined
  const root = normalize(workspace)
  if (!root || root === "/") return undefined
  const target = normalize(candidate.startsWith("/") ? candidate : `${root}/${candidate}`)
  if (!target || !target.startsWith(`${root}/`)) return undefined
  return target.slice(root.length + 1)
}

/** Resolve `.` and `..` textually; `undefined` when it escapes above the root. */
function normalize(path: string): string | undefined {
  const parts: string[] = []
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (parts.length === 0) return undefined
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return `/${parts.join("/")}`
}

/** Whitespace tokens with quoting honoured, so `bash "a b.sh"` yields `a b.sh`. */
function tokenize(command: string): string[] {
  const tokens: string[] = []
  for (const match of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? "")
  }
  return tokens
}
