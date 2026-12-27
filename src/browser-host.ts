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
import { browserHostBackend } from "./blood/api-browser-host.js"
import { baseBackend } from "./blood/api-base.js"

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

const launch = browserHostBackend.browserHostLaunch()

function check(error: string): void {
  if (error) throw new Error(error)
}

function validate(field: "conversation" | "image" | "memory" | "cpus", value: string): string {
  check(browserHostBackend.browserHostError(field, `${value}`))
  return value
}

function integer(field: "uid" | "gid" | "pidsLimit", value: number): number {
  const valid = Number.isInteger(value)
  check(browserHostBackend.browserHostError(field, "", valid, valid ? value : 0))
  return value
}

function browserUrl(field: "origin" | "proxy", value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(browserHostBackend.browserHostError(field) + (field === "origin" ? `${value}` : ""))
  }
  const clean = !url.username && !url.password
  const extra = Boolean(url.pathname !== "/" || url.search || url.hash)
  const error = browserHostBackend.browserHostError(field, url.protocol, clean, Number(extra))
  if (error) throw new Error(error + (field === "origin" ? `${value}` : ""))
  return field === "origin" ? url.origin : value
}

function requireOrigins(values: string[]): string[] {
  return values.map(value => browserUrl("origin", value))
}

function requireUserAgent(value: string): string {
  check(browserHostBackend.browserHostError("userAgentLength", "", Boolean(value), value ? Number(value.length) : 0))
  const clean = baseBackend.printable(value) && !value.includes("\n") && !value.includes("\t")
  check(browserHostBackend.browserHostError("userAgent", "", clean))
  return value
}

function parseIdentity(value: BrowserIdentity | undefined): BrowserIdentity {
  const identity: Partial<Record<keyof BrowserIdentity, string>> = {}
  if (!value) return identity
  for (const [key] of launch.identity) {
    if (value[key] === undefined) continue
    const item = value[key]
    if (key === "proxy") identity[key] = browserUrl(key, item)
    else if (key === "userAgent") identity[key] = requireUserAgent(item)
    else {
      check(browserHostBackend.browserHostError(key, `${item}`))
      identity[key] = item
    }
  }
  return identity
}

export function browserHostSpec(input: BrowserHostInput): BrowserHostSpec {
  const conversation = validate("conversation", input.conversation)
  const path = input.root
  check(browserHostBackend.browserHostError("root", "", isAbsolute(path)))
  const root = resolve(path)
  const image = validate("image", input.image)
  const mode = input.mode ?? launch.mode
  check(browserHostBackend.browserHostError("mode", typeof mode === "string" ? mode : ""))
  const uid = integer("uid", input.uid ?? launch.uid)
  const gid = integer("gid", input.gid ?? launch.gid)
  const memory = validate("memory", input.memory ?? launch.memory)
  const cpus = validate("cpus", input.cpus ?? launch.cpus)
  const pidsLimit = integer("pidsLimit", input.pidsLimit ?? launch.pidsLimit)
  const allowedSensitive = requireOrigins(input.allowedSensitive ?? [])
  const identity = parseIdentity(input.identity)
  const supportDir = join(root, conversation)
  check(browserHostBackend.browserHostError("support", "", supportDir.startsWith(`${root}/`)))
  return Object.freeze({
    conversation, containerName: launch.prefix + conversation, supportDir, image, mode,
    uid, gid, memory, cpus, pidsLimit, allowedSensitive, identity,
  })
}

/** Whole string slots pass through unchanged. Only interpolate the template once. */
const runArgs = launch.run.map(arg => {
  switch (arg) {
    case "{containerName}": return (spec: BrowserHostSpec) => spec.containerName
    case "{memory}": return (spec: BrowserHostSpec) => spec.memory
    case "{cpus}": return (spec: BrowserHostSpec) => spec.cpus
    case "{image}": return (spec: BrowserHostSpec) => spec.image
    case "{pidsLimit}": return (spec: BrowserHostSpec) => String(spec.pidsLimit)
    default: return arg.includes("{")
      ? (spec: BrowserHostSpec) => arg.replace(/\{(\w+)\}/g, (_, key: keyof BrowserHostSpec) => `${spec[key]}`)
      : () => arg
  }
})

export function browserDockerArgs(spec: BrowserHostSpec): string[] {
  const run = runArgs.map(read => read(spec))
  const args = [...run, ...spec.allowedSensitive.flatMap(origin => [launch.origin, origin])]
  for (const [key, flag] of launch.identity) {
    if (spec.identity[key]) args.push(flag, spec.identity[key])
  }
  if (spec.mode === launch.headedMode) args.push(launch.headed)
  return args
}

export function browserStopArgs(spec: BrowserHostSpec): string[] {
  return [...launch.stop, spec.containerName]
}

export function browserStatusArgs(spec: BrowserHostSpec): string[] {
  return [...launch.status, spec.containerName]
}
