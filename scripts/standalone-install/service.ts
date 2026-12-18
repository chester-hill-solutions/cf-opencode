/** One source for the installed controller's systemd unit and the supervised foreground rehearsal. */
import { userInfo } from "node:os"

export function currentIdentity() {
  const user = userInfo().username
  const group = Bun.spawnSync(["id", "-gn"]).stdout.toString().trim() || user
  return { user, group }
}

export interface ServiceUnitOptions {
  root: string
  user?: string
  group?: string
  stateDirectory?: string
  workingDirectory?: string
}

export interface UnitEntry { section: string; key: string; value: string }

const safePath = /^\/[A-Za-z0-9._/-]+$/
const account = /^[a-z_][a-z0-9_-]{0,31}$/
const directoryName = /^[a-z][a-z0-9_-]{0,31}$/

function absolute(value: string, label: string) {
  if (value === "/" || !safePath.test(value) || value !== value.replace(/\/{2,}/g, "/") ||
    /\/\.\.?(\/|$)/.test(value) || value.endsWith("/")) throw new Error("Unsafe " + label)
  return value
}

function named(value: string, label: string) {
  if (!account.test(value)) throw new Error("Unsafe " + label)
  return value
}

function stateTarget(value: string) {
  const target = value.startsWith("/") ? absolute(value, "state directory") : named(value, "state directory")
  if (!target.startsWith("/") && !directoryName.test(target)) throw new Error("Unsafe state directory")
  return target
}

export function renderUnit(options: ServiceUnitOptions) {
  const root = absolute(options.root, "installation root")
  const user = named(options.user ?? "aboiteau", "service user")
  const group = named(options.group ?? "aboiteau", "service group")
  const stateDirectory = stateTarget(options.stateDirectory ?? "aboiteau")
  if (user === "root" || group === "root") throw new Error("Unprivileged service account required")
  const workingDirectory = absolute(options.workingDirectory ??
    (stateDirectory.startsWith("/") ? stateDirectory : "/var/lib/" + stateDirectory), "working directory")
  return `[Unit]
Description=Aboiteau private Fetch controller
After=local-fs.target
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
Type=exec
User=${user}
Group=${group}
StateDirectory=${stateDirectory}
StateDirectoryMode=0700
WorkingDirectory=${workingDirectory}
UMask=0077
ExecStart=${root}/current/bin/aboiteau
Restart=on-failure
RestartSec=5s
TimeoutStopSec=30s
LimitCORE=0

NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
PrivateDevices=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectHome=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RestrictAddressFamilies=AF_UNIX AF_INET
IPAddressDeny=any
IPAddressAllow=127.0.0.1/32
SocketBindDeny=any
SocketBindAllow=ipv4:tcp:8787

[Install]
WantedBy=multi-user.target
`
}

export function parseUnit(text: string): UnitEntry[] {
  const entries: UnitEntry[] = []
  let section = ""
  for (const line of text.split("\n")) {
    if (!line.trim()) continue
    if (line.startsWith("[") && line.endsWith("]")) { section = line.slice(1, -1); continue }
    const index = line.indexOf("=")
    if (index < 1 || !section) throw new Error("Malformed unit line")
    entries.push({ section, key: line.slice(0, index), value: line.slice(index + 1) })
  }
  return entries
}

function values(entries: UnitEntry[], section: string, key: string) {
  return entries.filter(entry => entry.section === section && entry.key === key).map(entry => entry.value)
}

function exactly(entries: UnitEntry[], section: string, key: string, value: string) {
  const found = values(entries, section, key)
  return found.length === 1 && found[0] === value
}

const serviceSettings: [string, string][] = [
  ["Type", "exec"], ["StateDirectoryMode", "0700"], ["UMask", "0077"], ["Restart", "on-failure"],
  ["RestartSec", "5s"], ["TimeoutStopSec", "30s"], ["LimitCORE", "0"], ["NoNewPrivileges", "yes"],
  ["CapabilityBoundingSet", ""], ["AmbientCapabilities", ""], ["PrivateDevices", "yes"], ["PrivateTmp", "yes"],
  ["ProtectSystem", "strict"], ["ProtectHome", "yes"], ["ProtectKernelTunables", "yes"],
  ["ProtectKernelModules", "yes"], ["ProtectKernelLogs", "yes"], ["ProtectControlGroups", "yes"],
  ["ProtectClock", "yes"], ["ProtectHostname", "yes"], ["RestrictNamespaces", "yes"],
  ["RestrictRealtime", "yes"], ["RestrictSUIDSGID", "yes"], ["LockPersonality", "yes"],
  ["RestrictAddressFamilies", "AF_UNIX AF_INET"], ["IPAddressDeny", "any"],
  ["IPAddressAllow", "127.0.0.1/32"], ["SocketBindDeny", "any"], ["SocketBindAllow", "ipv4:tcp:8787"],
]

const forbiddenKeys = new Set(["Environment", "PassEnvironment", "EnvironmentFile", "ExecStartPre", "ExecStartPost",
  "ExecReload", "ExecStop", "ExecStopPost", "SupplementaryGroups", "User", "Group"])

export interface UnitExpectation { executable?: string; workingDirectory?: string }

function single(entries: UnitEntry[], section: string, key: string) {
  const found = values(entries, section, key)
  return found.length === 1 ? found[0] : undefined
}

function checked<T extends string>(value: T | undefined, pattern: RegExp, label: string): T {
  if (!value || !pattern.test(value)) throw new Error("Unsafe " + label)
  return value
}

function settingFindings(entries: UnitEntry[]) {
  return serviceSettings.filter(([key, value]) => !exactly(entries, "Service", key, value)).map(([key, value]) => "Expected " + key + "=" + value)
}

function execFindings(entries: UnitEntry[], expected: UnitExpectation) {
  const exec = single(entries, "Service", "ExecStart")
  const direct = exec !== undefined && safePath.test(exec) && exec.endsWith("/current/bin/aboiteau")
  if (!direct || (expected.executable !== undefined && exec !== expected.executable)) return ["Expected one direct ExecStart"]
  return []
}

function accountFindings(entries: UnitEntry[]) {
  const findings: string[] = []
  for (const key of ["User", "Group"]) {
    const value = single(entries, "Service", key)
    if (!value || !account.test(value) || value === "root") findings.push("Expected unprivileged " + key)
  }
  return findings
}

function validStateTarget(state: string) {
  return state.startsWith("/") ? safePath.test(state) && state !== "/" && !state.endsWith("/") : directoryName.test(state)
}

function directoryFindings(entries: UnitEntry[], expected: UnitExpectation) {
  const state = single(entries, "Service", "StateDirectory")
  if (!state || !validStateTarget(state)) return ["Expected StateDirectory name or absolute path"]
  const working = expected.workingDirectory ?? (state.startsWith("/") ? state : "/var/lib/" + state)
  const directory = single(entries, "Service", "WorkingDirectory")
  if (directory !== working || !safePath.test(working)) return ["Expected WorkingDirectory=" + working]
  return []
}

function policyFindings(entries: UnitEntry[]) {
  const findings = entries
    .filter(entry => forbiddenKeys.has(entry.key) && entry.key !== "User" && entry.key !== "Group")
    .map(entry => "Unexpected " + entry.key)
  const network = entries.some(entry => entry.section === "Unit" &&
    (entry.key === "Wants" || entry.key === "Requires" ||
      entry.key === "After" && /network|online|internet/i.test(entry.value)))
  if (network) findings.push("Unexpected network dependency")
  if (!exactly(entries, "Install", "WantedBy", "multi-user.target")) findings.push("Expected WantedBy=multi-user.target")
  return findings
}

/** Static contract for the shipped service: direct unprivileged executable, private loopback-only listener. */
export function unitFindings(text: string, expected: UnitExpectation = {}): string[] {
  let entries: UnitEntry[]
  try { entries = parseUnit(text) }
  catch (error) { return [String(error)] }
  return [...new Set([
    ...settingFindings(entries), ...execFindings(entries, expected), ...accountFindings(entries),
    ...directoryFindings(entries, expected), ...policyFindings(entries),
  ])]
}

export interface SupervisedService { executable: string; workingDirectory: string; stateDirectory: string; umask: number }

/** What systemd Type=exec launches: one executable, its working directory, state directory name and umask. */
export function supervised(unit: string): SupervisedService {
  const entries = parseUnit(unit)
  const executable = checked(single(entries, "Service", "ExecStart"), safePath, "ExecStart")
  if (!executable.endsWith("/current/bin/aboiteau")) throw new Error("Expected one direct ExecStart")
  return {
    executable,
    workingDirectory: checked(single(entries, "Service", "WorkingDirectory"), safePath, "WorkingDirectory"),
    stateDirectory: (() => {
      const value = single(entries, "Service", "StateDirectory")
      if (!value || !validStateTarget(value)) throw new Error("Unsafe StateDirectory")
      return value
    })(),
    umask: Number.parseInt(checked(single(entries, "Service", "UMask"), /^0[0-7]{3}$/, "UMask"), 8),
  }
}
