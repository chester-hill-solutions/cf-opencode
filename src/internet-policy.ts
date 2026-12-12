import type { HarnessSettings } from "./settings"

export type InternetPolicy = { mode: "on" | "off" | "filtered"; hosts: string[] }

const internal = /(?:^|\.)(?:local|localhost|localdomain|internal|intranet|arpa|lan|home|corp|invalid|test|onion|svc|metadata\.google\.internal)$/
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/** Accept only plain, canonical ASCII DNS names with a nonnumeric final
 * label. Reject URLs, ambiguous IP forms and single-label search suffixes. */
export function internetHostname(hostname: string): string | undefined {
  if (hostname.length > 254 || !/^[a-zA-Z0-9.-]+$/.test(hostname)) return
  const host = hostname.toLowerCase().replace(/\.$/, "")
  const labels = host.split(".")
  if (host.length > 253 || labels.length < 2 || !labels.every(label => dnsLabel.test(label))) return
  const suffix = labels.at(-1) ?? ""
  if (internal.test(host) || !/^[a-z]/.test(suffix)) return
  return host
}

type Atom = { characters: string; repeat: string }
const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789-"
const invalid = { error: "Use a whole-host pattern with letters, digits, hyphens, escaped dots, character classes, *, +, ? or |. Groups and other escapes are unsupported." }

function characterSet(text: string) {
  if (!text || !/^[a-z0-9-]+$/.test(text)) return
  let set = ""
  for (let i = 0; i < text.length; i++) {
    const first = text[i] ?? ""
    const last = text[i + 2]
    if (!last || text[i + 1] !== "-") {
      set += first
      continue
    }
    if (!/^[a-z]{2}$|^[0-9]{2}$/.test(first + last) || first > last) return
    set += alphabet.slice(alphabet.indexOf(first), alphabet.indexOf(last) + 1)
    i += 2
  }
  return set
}

function token(source: string, start: number) {
  const char = source[start]
  if (!char) return
  if (char === "[") {
    const end = source.indexOf("]", start + 1)
    if (end === -1) return
    const characters = characterSet(source.slice(start + 1, end))
    if (characters) return { characters, end: end + 1 }
    return
  }
  if (char === "\\" && source[start + 1] === ".") return { characters: ".", end: start + 2 }
  if (char === ".") return { characters: alphabet + ".", end: start + 1 }
  if (alphabet.includes(char)) return { characters: char, end: start + 1 }
  return undefined
}

function alternative(source: string) {
  const atoms: Atom[] = []
  const body = source.replace(/^\^/, "").replace(/\$$/, "")
  for (let i = 0; i < body.length;) {
    const atom = token(body, i)
    if (!atom) return
    const suffix = body[atom.end] ?? ""
    const repeat = /^[*+?]$/.test(suffix) ? suffix : ""
    atoms.push({ characters: atom.characters, repeat })
    i = atom.end + repeat.length
  }
  return atoms.length ? atoms : undefined
}

function compile(source: unknown) {
  if (typeof source !== "string" || !source.length || source.length > 200 || !/^[!-~]+$/.test(source)) return
  const alternatives = source.toLowerCase().split("|").map(alternative)
  return alternatives.every(branch => branch !== undefined) ? alternatives : undefined
}

/** Evaluate a small regular language in bounded O(pattern length × host length)
 * time. No caller-supplied source reaches the JavaScript RegExp engine. */
function match(host: string, atoms: Atom[]) {
  let prior = new Uint8Array(host.length + 1)
  prior[0] = 1
  for (const { characters, repeat } of atoms) {
    const optional = ["?", "*"].includes(repeat)
    const multiple = ["+", "*"].includes(repeat)
    const next = optional ? prior.slice() : new Uint8Array(prior.length)
    for (let i = 0; i < host.length; i++) {
      if ((prior[i] || (multiple && next[i])) && characters.includes(host[i] ?? "")) next[i + 1] = 1
    }
    prior = next
  }
  return prior[host.length] === 1
}

export function parseInternetPolicy(input: unknown): InternetPolicy | { error: string } {
  if (!input || typeof input !== "object" || !("hosts" in input) || !("mode" in input) || Object.keys(input).length !== 2) {
    return { error: "Choose an Internet mode and its hostname rules." }
  }
  const { mode, hosts } = input
  if (mode === "on" || mode === "off") return unrestrictedOrOffline(mode, hosts)
  return mode === "filtered" ? filtered(hosts) : { error: "Choose On, Off or Filtered." }
}

function unrestrictedOrOffline(mode: "on" | "off", hosts: unknown): InternetPolicy | { error: string } {
  return Array.isArray(hosts) && !hosts.length ? { mode, hosts: [] } : { error: "Hostname rules require Filtered mode." }
}

function filtered(hosts: unknown): InternetPolicy | { error: string } {
  if (!Array.isArray(hosts) || hosts.length < 1 || hosts.length > 32) return { error: "Enter 1–32 allowed hostname patterns." }
  const rules = new Set<string>()
  for (const value of hosts) {
    if (typeof value !== "string" || !compile(value)) return invalid
    rules.add(value.toLowerCase())
  }
  return { mode: "filtered", hosts: [...rules] }
}

function permitted(policy: InternetPolicy, hostname: string) {
  if (policy.mode === "on") return true
  return policy.mode === "filtered" && policy.hosts.some(pattern => compile(pattern)?.some(atoms => match(hostname, atoms)))
}

export function allowsInternetHost(policies: InternetPolicy[], hostname: string): boolean {
  const host = internetHostname(hostname)
  return Boolean(host && policies.every(policy => permitted(policy, host)))
}

export const openInternet = (): InternetPolicy => ({ mode: "on", hosts: [] })

/** An invalid stored restriction must never become an unrestricted startup. */
export function internetPolicy(settings: Pick<HarnessSettings, "internet" | "internetBounds">): InternetPolicy[] {
  const policies: InternetPolicy[] = []
  for (const raw of [settings.internetBounds, settings.internet]) {
    if (raw === undefined) continue
    const value = parseInternetPolicy(raw)
    if ("error" in value) throw new Error("Invalid sandbox Internet policy")
    if (value.mode !== "on") policies.push(value)
  }
  return policies
}
