/**
 * Host-side provisioning contract for one CrabScape browser container.
 *
 * The harness image never contains Chromium. On a standalone host the operator
 * runs one `crab-headless` container per conversation, shares its support
 * directory with the harness, and attaches through the `CRAB_BROWSER_*` values.
 * This module only builds and validates the container specification; the CLI in
 * `scripts/browser-host.ts` executes it.
 */

import { isAbsolute, join, resolve } from "node:path"
import { printable } from "./printable"

export type BrowserHostMode = "headless" | "headed"

export type BrowserIdentity = Readonly<{
  locale?: string
  timezone?: string
  userAgent?: string
  proxy?: string
}>

export type BrowserHostInput = Readonly<{
  conversation: string
  root: string
  image: string
  mode?: BrowserHostMode
  uid?: number
  gid?: number
  memory?: string
  cpus?: string
  pidsLimit?: number
  allowedSensitive?: string[]
  identity?: BrowserIdentity
}>

export type BrowserHostSpec = Readonly<{
  conversation: string
  containerName: string
  supportDir: string
  image: string
  mode: BrowserHostMode
  uid: number
  gid: number
  memory: string
  cpus: string
  pidsLimit: number
  allowedSensitive: readonly string[]
  identity: BrowserIdentity
}>

const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/
const MEMORY = /^[1-9][0-9]*(m|g)$/
const CPUS = /^[1-9][0-9]*(\.[0-9]+)?$/

export function browserHostSpec(input: BrowserHostInput): BrowserHostSpec {
  const conversation = requireConversation(input.conversation)
  const root = requireRoot(input.root)
  const image = requireImage(input.image)
  const mode = requireMode(input.mode)
  const uid = requirePositive(input.uid ?? 1001, "browser uid")
  const gid = requirePositive(input.gid ?? 1001, "browser gid")
  const memory = requireMemory(input.memory ?? "4g")
  const cpus = requireCpus(input.cpus ?? "2")
  const pidsLimit = requirePids(input.pidsLimit ?? 512)
  const allowedSensitive = requireOrigins(input.allowedSensitive ?? [])
  const identity = parseIdentity(input.identity)
  const supportDir = join(root, conversation)
  if (!supportDir.startsWith(`${root}/`)) throw new Error("browser support directory escaped its root")

  return Object.freeze({
    conversation,
    containerName: `aboiteau-crab-${conversation}`,
    supportDir,
    image,
    mode,
    uid,
    gid,
    memory,
    cpus,
    pidsLimit,
    allowedSensitive,
    identity,
  })
}

/** One ephemeral, read-only browser container with only `/data` writable. */
export function browserDockerArgs(spec: BrowserHostSpec): string[] {
  const args = [
    "run", "-d",
    "--name", spec.containerName,
    "--label", `aboiteau.browser.conversation=${spec.conversation}`,
    "--user", `${spec.uid}:${spec.gid}`,
    "--init",
    "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,size=512m",
    "--memory", spec.memory,
    "--cpus", spec.cpus,
    "--pids-limit", String(spec.pidsLimit),
    "--restart", "no",
    "-e", "HOME=/tmp",
    "-v", `${spec.supportDir}:/data:rw`,
    spec.image,
    "--agent", "--support-dir", "/data", "--chrome", "/usr/bin/chromium", "--url", "about:blank",
    ...spec.allowedSensitive.flatMap(origin => ["--allow-sensitive", origin]),
    ...(spec.identity.locale ? ["--locale", spec.identity.locale] : []),
    ...(spec.identity.timezone ? ["--timezone", spec.identity.timezone] : []),
    ...(spec.identity.userAgent ? ["--user-agent", spec.identity.userAgent] : []),
    ...(spec.identity.proxy ? ["--proxy", spec.identity.proxy] : []),
  ]
  if (spec.mode === "headed") args.push("--headed")
  return args
}

export function browserStopArgs(spec: BrowserHostSpec): string[] {
  return ["rm", "-f", spec.containerName]
}

export function browserStatusArgs(spec: BrowserHostSpec): string[] {
  return ["inspect", "--format", "{{.State.Status}}", spec.containerName]
}

function requireConversation(value: string): string {
  if (!CONVERSATION.test(value)) throw new Error("conversation key is invalid")
  return value
}

function requireRoot(value: string): string {
  if (!isAbsolute(value)) throw new Error("browser host root must be an absolute path")
  return resolve(value)
}

function requireImage(value: string): string {
  if (!IMAGE.test(value)) throw new Error("browser image reference is invalid")
  return value
}

function requireMode(value: BrowserHostMode | undefined): BrowserHostMode {
  const mode = value ?? "headless"
  if (mode === "headless" || mode === "headed") return mode
  throw new Error("browser mode must be headless or headed")
}

function requirePositive(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new Error(`${name} is invalid`)
  return value
}

function requireMemory(value: string): string {
  if (!MEMORY.test(value)) throw new Error("browser memory must be a Docker size such as 4g")
  return value
}

function requireCpus(value: string): string {
  if (!CPUS.test(value)) throw new Error("browser cpus must be a positive number")
  return value
}

function requirePids(value: number): number {
  if (!Number.isInteger(value) || value < 16) throw new Error("browser pids limit is invalid")
  return value
}

const LOCALE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/
const TIMEZONE = /^(?:UTC|[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/
const SENSITIVE_SCHEMES = new Set(["http:", "https:"])
const PROXY_SCHEMES = new Set(["http:", "https:", "socks4:", "socks5:"])

function requireOrigins(values: string[]): string[] {
  return values.map((value) => {
    let url: URL
    try {
      url = new URL(value)
    } catch {
      throw new Error(`browser sensitive origin is invalid: ${value}`)
    }
    if (!SENSITIVE_SCHEMES.has(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      throw new Error(`browser sensitive origin must be an exact http(s) origin: ${value}`)
    }
    return url.origin
  })
}

function parseIdentity(value: BrowserIdentity | undefined): BrowserIdentity {
  if (!value) return {}
  return {
    ...(value.locale === undefined ? {} : { locale: requireLocale(value.locale) }),
    ...(value.timezone === undefined ? {} : { timezone: requireTimezone(value.timezone) }),
    ...(value.userAgent === undefined ? {} : { userAgent: requireUserAgent(value.userAgent) }),
    ...(value.proxy === undefined ? {} : { proxy: requireProxy(value.proxy) }),
  }
}

function requireLocale(value: string): string {
  if (!LOCALE.test(value)) throw new Error("browser locale is invalid")
  return value
}

function requireTimezone(value: string): string {
  if (!TIMEZONE.test(value)) throw new Error("browser timezone is invalid")
  return value
}

function requireUserAgent(value: string): string {
  if (!value || value.length > 512 || !printable(value) || value.includes("\n") || value.includes("\t")) {
    throw new Error("browser user agent is invalid")
  }
  return value
}

function requireProxy(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("browser proxy is invalid")
  }
  if (!PROXY_SCHEMES.has(url.protocol) || url.username || url.password) {
    throw new Error("browser proxy must not contain inline credentials")
  }
  return value
}
