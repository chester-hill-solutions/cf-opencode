#!/usr/bin/env bun
/**
 * Provision one CrabScape browser container per conversation on a standalone
 * host. The harness attaches with the printed CRAB_BROWSER_* values and must
 * mount the same support directory at the same path.
 *
 *   bun scripts/browser-host.ts up <conversation> --image <digest-pinned-ref>
 *   bun scripts/browser-host.ts down <conversation>
 *   bun scripts/browser-host.ts status <conversation>
 */

import { chownSync, chmodSync, mkdirSync } from "node:fs"
import { browserDockerArgs, browserHostSpec, browserStatusArgs, browserStopArgs, type BrowserHostMode } from "../src/browser-host"
import { waitForBrowserDiscovery, readBrowserDiscovery } from "../src/browser-attachment"

type Action = "up" | "down" | "status"

const USAGE = `Usage: bun scripts/browser-host.ts <up|down|status> <conversation> [options]

Options:
  --image REF       crab-headless image, digest-pinned (or CRAB_HEADLESS_IMAGE)
  --root DIR        host support root (or CRAB_BROWSER_HOST_ROOT; default /var/lib/aboiteau/browser)
  --headed          run headed Chromium on Xvfb
  --uid N           browser uid (default 1001)
  --gid N           browser gid (default 1001)
  --memory SIZE     Docker memory limit (default 4g)
  --cpus N          Docker CPU limit (default 2)
  --pids-limit N    Docker pid limit (default 512)
  --allow-sensitive ORIGIN
                    allow one exact http(s) origin; repeatable
  --locale BCP47    browser UI and Accept-Language language
  --timezone ZONE   IANA zone for every tab
  --user-agent UA   fixed user agent
  --proxy URL       http(s) or socks proxy without inline credentials
  --print-env       print harness environment exports
  --mcp PATH        crab-mcp path printed for the harness (default /usr/local/bin/crab-mcp)
  --wait-ms N       wait for discovery before returning (default 30000; 0 disables)
  --dry-run         print the Docker command without running it
`

function value(args: string[], name: string): string | undefined {
  const index = args.indexOf(name)
  return index >= 0 ? args[index + 1] : undefined
}

function has(args: string[], name: string): boolean {
  return args.includes(name)
}

function allValues(args: string[], name: string): string[] {
  const values: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const next = args[index + 1]
    if (args[index] === name && next !== undefined && !next.startsWith("--")) values.push(next)
  }
  return values
}

async function docker(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn(["docker", ...args], { stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { code, stdout: stdout.trim(), stderr: stderr.trim() }
}

const args = process.argv.slice(2)
const action = args[0] as Action | undefined
const conversation = args[1]
if (!action || !["up", "down", "status"].includes(action) || !conversation) {
  console.error(USAGE.trim())
  process.exit(2)
}

const mode: BrowserHostMode = has(args, "--headed") ? "headed" : "headless"
const image = value(args, "--image") ?? process.env.CRAB_HEADLESS_IMAGE
const root = value(args, "--root") ?? process.env.CRAB_BROWSER_HOST_ROOT ?? "/var/lib/aboiteau/browser"
const uid = Number(value(args, "--uid") ?? 1001)
const gid = Number(value(args, "--gid") ?? 1001)

if (action === "up" && !image) {
  console.error("crab-headless image is required: --image or CRAB_HEADLESS_IMAGE")
  process.exit(2)
}

const spec = browserHostSpec({
  conversation,
  root,
  image: image ?? "unused",
  mode,
  uid,
  gid,
  memory: value(args, "--memory"),
  cpus: value(args, "--cpus"),
  pidsLimit: value(args, "--pids-limit") === undefined ? undefined : Number(value(args, "--pids-limit")),
  allowedSensitive: allValues(args, "--allow-sensitive"),
  identity: {
    locale: value(args, "--locale"),
    timezone: value(args, "--timezone"),
    userAgent: value(args, "--user-agent"),
    proxy: value(args, "--proxy"),
  },
})

if (action === "up") {
  mkdirSync(spec.supportDir, { recursive: true, mode: 0o700 })
  chmodSync(spec.supportDir, 0o700)
  if (process.getuid?.() === 0) chownSync(spec.supportDir, spec.uid, spec.gid)
}

const command = action === "up" ? browserDockerArgs(spec) : action === "down" ? browserStopArgs(spec) : browserStatusArgs(spec)
if (has(args, "--dry-run")) {
  console.log(JSON.stringify({ spec, docker: ["docker", ...command] }, null, 2))
  process.exit(0)
}

const result = await docker(command)
if (result.code !== 0) {
  if (action === "down" && /No such container/i.test(result.stderr)) {
    console.log(`browser ${spec.containerName} was already absent`)
    process.exit(0)
  }
  console.error(result.stderr || `docker exited ${result.code}`)
  process.exit(result.code)
}

if (action === "up") {
  const waitMs = Number(value(args, "--wait-ms") ?? 30_000)
  if (!Number.isInteger(waitMs) || waitMs < 0) {
    console.error("--wait-ms must be a non-negative integer")
    process.exit(2)
  }
  if (waitMs > 0) {
    try {
      const discovery = await waitForBrowserDiscovery(spec.supportDir, waitMs)
      console.log(`ready: ${discovery.socket}`)
    } catch (error) {
      await docker(browserStopArgs(spec))
      console.error(error instanceof Error ? error.message : String(error))
      console.error(`check that ${spec.supportDir} is writable by uid ${spec.uid}, or pass --uid/--gid matching its owner`)
      process.exit(1)
    }
  }
  console.log(`browser ${spec.containerName} started for ${spec.conversation}`)
  console.log(`support: ${spec.supportDir}`)
  if (has(args, "--print-env")) {
    console.log(`export CRAB_BROWSER_ENABLED=1`)
    console.log(`export CRAB_BROWSER_MODE=${spec.mode}`)
    console.log(`export CRAB_BROWSER_MCP=${value(args, "--mcp") ?? "/usr/local/bin/crab-mcp"}`)
    console.log(`export CRAB_BROWSER_SUPPORT_DIR=${spec.supportDir}`)
  }
} else if (action === "status") {
  console.log(result.stdout)
  try {
    const discovery = readBrowserDiscovery(spec.supportDir)
    console.log(`ready: ${discovery.socket}`)
  } catch (error) {
    console.log(`not ready: ${error instanceof Error ? error.message : String(error)}`)
  }
} else {
  console.log(`browser ${spec.containerName} removed`)
}
