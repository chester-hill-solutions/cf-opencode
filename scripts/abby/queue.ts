import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { reviewFile, rules, type Issue } from "./review"

export const version = "v1"
const hash = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const pathPattern = /^src\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]{1,100}\.ts$/
type Finding = Issue & { file: string }
export type Report = { commit: string; version: string; findings: Finding[]; files: number }

function git(root: string, args: string[], limit = 256 * 1024) {
  const result = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: root, timeout: 2000, maxBuffer: limit, encoding: "utf8",
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  })
  if (result.error || result.status !== 0 || Buffer.byteLength(result.stdout) > limit) {
    throw new Error("Committed input unavailable or too large")
  }
  return result.stdout
}

export function queueDir(root: string) {
  const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trimEnd()
  return join(common, "abby", version)
}

function blob(root: string, id: string) {
  if (/^0+$/.test(id)) return ""
  const bytes = Number(git(root, ["cat-file", "-s", id]))
  if (!Number.isSafeInteger(bytes) || bytes > 256 * 1024) throw new Error("Unsupported source size")
  const source = git(root, ["cat-file", "blob", id])
  if (Buffer.byteLength(source) !== bytes) throw new Error("Incomplete or invalid text")
  return source
}

function record(meta: string, file: string) {
  const [, , before, after] = meta.split(" ")
  if (!pathPattern.test(file) || file.length > 200 || !before || !after) throw new Error("Unsupported file")
  return { file, before, after }
}

function changes(root: string, commit: string) {
  // The commit header preserves the parent ID even at a shallow boundary.
  const header = git(root, ["cat-file", "commit", commit]).split("\n\n", 1)[0]
  const parent = header?.match(/^parent ([a-f0-9]+)$/m)?.[1]
  const refs = parent ? [parent, commit] : ["--root", commit]
  const raw = git(root, ["diff-tree", "-r", "-z", "--no-commit-id", "--no-renames", "--no-ext-diff",
    "--no-textconv", "--no-abbrev", ...refs, "--", "src"]).split("\0")
  const files = []
  for (let i = 0; i < raw.length - 1; i += 2) {
    const file = raw[i + 1] ?? ""
    if (!file.endsWith(".ts") || /\.(?:d|test|spec)\.ts$/.test(file)) continue
    files.push(record(raw[i] ?? "", file))
  }
  if (files.length > 32) throw new Error("Too many changed files")
  return files
}

// Publish complete records once even when two linked worktrees review the same commit.
export function publish(path: string, value: unknown) {
  const tmp = path + "." + randomUUID()
  writeFileSync(tmp, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600 })
  try {
    linkSync(tmp, path)
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
  } finally { unlinkSync(tmp) }
}

export function check(root: string, ref = "HEAD"): Report {
  if (ref !== "HEAD" && !hash.test(ref)) throw new Error("Supply the full commit ID")
  const commit = git(root, ["rev-parse", "--verify", ref + "^{commit}"]).trim()
  if (!hash.test(commit)) throw new Error("No commit")
  const dir = queueDir(root)
  const path = join(dir, commit + ".json")
  if (existsSync(path)) return readReport(dir, commit)
  const files = changes(root, commit)
  const findings: Finding[] = []
  for (const { file, before, after } of files) {
    for (const issue of reviewFile(file, blob(root, before), blob(root, after))) findings.push({ ...issue, file })
    if (findings.length > 100) throw new Error("Review exceeds local bound")
  }
  const report = { version, commit, files: files.length, findings }
  if (findings.length) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    publish(path, report)
  }
  return report
}

function validIssue(hit: Finding) {
  return typeof hit.rule === "string" && Object.hasOwn(rules, hit.rule) &&
    typeof hit.file === "string" && pathPattern.test(hit.file) &&
    Number.isSafeInteger(hit.line) && hit.line > 0
}

export function readReport(dir: string, commit: string): Report {
  if (!hash.test(commit)) throw new Error("Use a full commit ID")
  const report: Report = JSON.parse(readFileSync(join(dir, commit + ".json"), "utf8"))
  if (report.version !== version || report.commit !== commit || !Array.isArray(report.findings) ||
    report.findings.length > 100 || !report.findings.every(validIssue)) throw new Error("Invalid review record")
  return report
}

export function pending(dir: string) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5))
    .filter(id => hash.test(id) && !existsSync(join(dir, id + ".turn")))
}

export function printReport(report: Report) {
  console.log("Abby", report.commit, report.findings.length, "review candidates")
  for (const [index, hit] of report.findings.entries()) {
    const spec = rules[hit.rule]
    console.log("  " + (index + 1) + ". " + (hit.parent ? "parent " : "") + hit.file + ":" + hit.line,
      "[" + spec.owner + ", " + spec.confidence + "]", spec.reason, spec.fix, spec.test)
  }
}
