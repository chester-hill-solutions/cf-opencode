/** One source for the installed controller's systemd unit and the supervised foreground rehearsal. */
import { userInfo } from "node:os"
import { isAccountName, safeAccountName, serviceAccountName } from "./account"

export function currentIdentity() {
  const user = userInfo().username
  const group = Bun.spawnSync(["id", "-gn"]).stdout.toString().trim() || user
  return { user, group }
}

export interface ServiceUnitOptions {
  root: string
  user?: string
  group?: string
  /** Relative systemd StateDirectory name (resolved under /var/lib); the staged production layout. */
  stateDirectory?: string
  /** Absolute installer state path, rendered with Environment=STATE_DIRECTORY and ReadWritePaths. */
  statePath?: string
  workingDirectory?: string
}

export interface UnitEntry { section: string; key: string; value: string }

const safePath = /^\/[A-Za-z0-9._/-]+$/
const directoryName = /^[a-z][a-z0-9_-]{0,31}$/

function absolute(value: string, label: string) {
  if (value === "/" || !safePath.test(value) || value !== value.replace(/\/{2,}/g, "/") ||
    /\/\.\.?(\/|$)/.test(value) || value.endsWith("/")) throw new Error("Unsafe " + label)
  return value
}

function named(value: string, label: string) {
  return safeAccountName(value, label)
}

function explicitStateBlock(options: ServiceUnitOptions, value: string) {
  if (options.stateDirectory !== undefined) throw new Error("Ambiguous state location")
  const statePath = absolute(value, "state path")
  if (options.workingDirectory !== undefined && absolute(options.workingDirectory, "working directory") !== statePath) {
    throw new Error("Unsafe working directory")
  }
  return `WorkingDirectory=${statePath}
Environment=STATE_DIRECTORY=${statePath}
ReadWritePaths=${statePath}`
}

function stateBlock(options: ServiceUnitOptions) {
  if (options.statePath !== undefined) return explicitStateBlock(options, options.statePath)
  const stateDirectory = named(options.stateDirectory ?? serviceAccountName, "state directory")
  if (!directoryName.test(stateDirectory)) throw new Error("Unsafe state directory")
  const workingDirectory = absolute(options.workingDirectory ?? "/var/lib/" + stateDirectory, "working directory")
  return `StateDirectory=${stateDirectory}
StateDirectoryMode=0700
WorkingDirectory=${workingDirectory}`
}

export function renderUnit(options: ServiceUnitOptions) {
  const root = absolute(options.root, "installation root")
  const user = named(options.user ?? serviceAccountName, "service user")
  const group = named(options.group ?? serviceAccountName, "service group")
  if (user === "root" || group === "root") throw new Error("Unprivileged service account required")
  return `[Unit]
Description=Aboiteau private Fetch controller
After=local-fs.target
StartLimitIntervalSec=60
StartLimitBurst=3

[Service]
Type=exec
User=${user}
Group=${group}
${stateBlock(options)}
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

export interface UnitExpectation { executable?: string; workingDirectory?: string; statePath?: string }

function single(entries: UnitEntry[], section: string, key: string) {
  const found = values(entries, section, key)
  return found.length === 1 ? found[0] : undefined
}

function checked<T extends string>(value: T | undefined, pattern: RegExp, label: string): T {
  if (!value || !pattern.test(value)) throw new Error("Unsafe " + label)
  return value
}

function settingFindings(entries: UnitEntry[]) {
  const stateMode = values(entries, "Service", "StateDirectory").length === 0
  return serviceSettings
    .filter(([key, value]) => !(stateMode && key === "StateDirectoryMode") && !exactly(entries, "Service", key, value))
    .map(([key, value]) => "Expected " + key + "=" + value)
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
    if (!value || !isAccountName(value) || value === "root") findings.push("Expected unprivileged " + key)
  }
  return findings
}

function absoluteStatePath(entries: UnitEntry[]) {
  const environment = values(entries, "Service", "Environment")
  if (environment.length !== 1 || !environment[0]?.startsWith("STATE_DIRECTORY=")) return undefined
  const candidate = environment[0].slice("STATE_DIRECTORY=".length)
  try { return absolute(candidate, "state path") === candidate ? candidate : undefined }
  catch { return undefined }
}

function relativeStateFindings(entries: UnitEntry[], expected: UnitExpectation) {
  const stateValues = values(entries, "Service", "StateDirectory")
  const state = stateValues.length === 1 ? stateValues[0] ?? "" : ""
  if (!state || !directoryName.test(state)) return ["Expected relative StateDirectory name"]
  const expectedWorking = expected.workingDirectory ?? "/var/lib/" + state
  if (single(entries, "Service", "WorkingDirectory") !== expectedWorking || !safePath.test(expectedWorking)) {
    return ["Expected WorkingDirectory=" + expectedWorking]
  }
  return []
}

function explicitStateFindings(entries: UnitEntry[], expected: UnitExpectation) {
  const path = absoluteStatePath(entries)
  if (!path) return ["Expected private state path"]
  const findings: string[] = []
  if (expected.statePath !== undefined && path !== expected.statePath) findings.push("Expected state path " + expected.statePath)
  const working = single(entries, "Service", "WorkingDirectory")
  if (working !== path) findings.push("Expected WorkingDirectory=" + path)
  if (expected.workingDirectory !== undefined && working !== expected.workingDirectory) findings.push("Expected WorkingDirectory=" + expected.workingDirectory)
  const readWrite = values(entries, "Service", "ReadWritePaths")
  if (readWrite.length !== 1 || readWrite[0] !== path) findings.push("Expected ReadWritePaths=" + path)
  return findings
}

function directoryFindings(entries: UnitEntry[], expected: UnitExpectation) {
  const stateValues = values(entries, "Service", "StateDirectory")
  if (stateValues.length > 0) {
    return expected.statePath !== undefined ? ["Unexpected StateDirectory with state path"] : relativeStateFindings(entries, expected)
  }
  if (expected.statePath === undefined && expected.workingDirectory === undefined) return ["Expected StateDirectory name or state path"]
  return explicitStateFindings(entries, expected)
}

function forbiddenServiceFindings(entries: UnitEntry[]) {
  return entries
    .filter(entry => entry.key !== "User" && entry.key !== "Group" && entry.key !== "Environment" && forbiddenKeys.has(entry.key))
    .map(entry => "Unexpected " + entry.key)
}

function environmentFindings(entries: UnitEntry[], stateMode: boolean, statePath: string | undefined) {
  const environment = values(entries, "Service", "Environment")
  const allowed = stateMode && statePath !== undefined && environment.length === 1 && environment[0] === "STATE_DIRECTORY=" + statePath
  return environment.length > 0 && !allowed ? ["Unexpected Environment"] : []
}

function networkFindings(entries: UnitEntry[]) {
  const findings: string[] = []
  const network = entries.some(entry => entry.section === "Unit" &&
    (entry.key === "Wants" || entry.key === "Requires" ||
      entry.key === "After" && /network|online|internet/i.test(entry.value)))
  if (network) findings.push("Unexpected network dependency")
  if (!exactly(entries, "Install", "WantedBy", "multi-user.target")) findings.push("Expected WantedBy=multi-user.target")
  return findings
}

function policyFindings(entries: UnitEntry[]) {
  const stateMode = values(entries, "Service", "StateDirectory").length === 0
  const statePath = stateMode ? absoluteStatePath(entries) : undefined
  const findings = [
    ...forbiddenServiceFindings(entries), ...environmentFindings(entries, stateMode, statePath), ...networkFindings(entries),
  ]
  if (!stateMode && values(entries, "Service", "ReadWritePaths").length > 0) findings.push("Unexpected ReadWritePaths")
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
      const state = single(entries, "Service", "StateDirectory")
      if (state !== undefined) {
        if (!directoryName.test(state)) throw new Error("Unsafe StateDirectory")
        return state
      }
      const path = absoluteStatePath(entries)
      if (!path) throw new Error("Unsafe state path")
      return path
    })(),
    umask: Number.parseInt(checked(single(entries, "Service", "UMask"), /^0[0-7]{3}$/, "UMask"), 8),
  }
}
