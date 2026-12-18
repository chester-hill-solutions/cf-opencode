/** Injectable host command seams for the Linux activation rehearsal. */
import {
  accountFindings, isNonLoginShell, parseGroupEntry, parsePasswdEntry, type ServiceAccountPlan,
} from "./account"

export interface CommandResult { status: number | null; output: string }
export type RootRunner = (args: string[]) => CommandResult
export type AccountDatabase = "passwd" | "group"

export interface AccountOps {
  root: RootRunner
  entry(database: AccountDatabase, name: string): CommandResult
}

export interface ServiceIdentity { user: string; group: string }
export interface ProvisionedAccount { identity: ServiceIdentity; uid: number; gid: number }

export interface AccountState {
  baseline: { user: boolean; group: boolean }
  attempted: { user: boolean; group: boolean }
  expectedUid?: number
  expectedGid?: number
}

export interface ActivationArtifacts {
  root: boolean
  work: boolean
  unitFile: boolean
  dropInDir: boolean
  dropInFile: boolean
  enableAttempted: boolean
  reloaded: boolean
  account: AccountState
}

export interface CleanupNames {
  unit: string
  root: string
  work: string
  unitFile: string
  dropInDir: string
  dropInFile: string
  wantsLink: string
}

export function initialAccountState(): AccountState {
  return { baseline: { user: false, group: false }, attempted: { user: false, group: false } }
}

export function checked(label: string, result: CommandResult): CommandResult {
  if (result.status !== 0) throw new Error(label + " failed (" + String(result.status) + "): " + result.output.slice(0, 240))
  return result
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function parseSystemctlShow(text: string) {
  const properties: Record<string, string> = {}
  for (const line of text.split("\n")) {
    const index = line.indexOf("=")
    if (index > 0) properties[line.slice(0, index)] = line.slice(index + 1)
  }
  return properties
}

export interface PathStat { mode: number; uid: number; gid: number; inode: number }

function decimalField(value: string | undefined) {
  if (!value || !/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

export function parsePathStat(text: string): PathStat | undefined {
  const fields = text.trim().split(/\s+/)
  if (fields.length !== 4) return undefined
  const [modeText, uidText, gidText, inodeText] = fields
  if (!modeText || !/^[0-9a-fA-F]+$/.test(modeText)) return undefined
  const uid = decimalField(uidText)
  const gid = decimalField(gidText)
  const inode = decimalField(inodeText)
  if (uid === undefined || gid === undefined || inode === undefined) return undefined
  return { mode: Number.parseInt(modeText, 16), uid, gid, inode }
}

export function fileKind(mode: number) {
  const type = mode & 0o170000
  if (type === 0o040000) return "directory"
  if (type === 0o100000) return "file"
  if (type === 0o120000) return "symlink"
  return "other"
}

function statArgs(path: string) {
  return ["stat", "-c", "%f %u %g %i", "--", path]
}

function inspectFailed(result: CommandResult, label = "inspect privileged path") {
  return new Error(label + " failed (" + String(result.status) + "): " + result.output.slice(0, 240))
}

export function privilegedStat(root: RootRunner, path: string): PathStat {
  const result = root(statArgs(path))
  if (result.status !== 0) throw inspectFailed(result)
  const parsed = parsePathStat(result.output)
  if (!parsed) throw new Error("Unparseable privileged stat result")
  return parsed
}

function missingEntry(result: CommandResult) {
  if (result.status === 0) return false
  if (/Permission denied|EACCES/i.test(result.output)) return false
  return /No such file or directory|ENOENT/i.test(result.output)
}

/** Return undefined only for a real ENOENT; permission and sudo errors throw. */
export function privilegedStatIfPresent(root: RootRunner, path: string): PathStat | undefined {
  const result = root(statArgs(path))
  if (result.status !== 0) {
    if (missingEntry(result)) return undefined
    throw inspectFailed(result)
  }
  const parsed = parsePathStat(result.output)
  if (!parsed) throw new Error("Unparseable privileged stat result")
  return parsed
}

export function privilegedReadText(root: RootRunner, path: string, label = "read privileged file") {
  return checked(label, root(["cat", "--", path])).output
}

export interface TreeEntry { type: string; uid: number; gid: number; mode: number; path: string }
const treeFormat = "%y %U %G %m %p\\n"

export function parseTreeListing(output: string): TreeEntry[] {
  const lines = output.trim().split("\n").filter(line => line.length > 0)
  if (lines.length === 0) throw new Error("Empty privileged state listing")
  return lines.map(line => {
    const match = /^(\S) (\d+) (\d+) ([0-7]+) (.+)$/.exec(line)
    if (!match) throw new Error("Malformed privileged state listing")
    return {
      type: match[1] ?? "", uid: Number(match[2]), gid: Number(match[3]),
      mode: Number.parseInt(match[4] ?? "", 8), path: match[5] ?? "",
    }
  })
}

export function treeEntryFindings(entry: TreeEntry, uid: number, gid: number): string[] {
  const findings: string[] = []
  if (entry.type === "l") return ["symbolic link: " + entry.path]
  if (entry.uid !== uid || entry.gid !== gid) findings.push("ownership: " + entry.path)
  if (entry.type === "d") {
    if ((entry.mode & 0o7777) !== 0o700) findings.push("directory mode: " + entry.path)
  } else if (entry.type === "f") {
    if ((entry.mode & 0o077) !== 0) findings.push("file mode: " + entry.path)
  } else findings.push("non-regular entry: " + entry.path)
  return findings
}

export function statePrivacyFindings(entries: TreeEntry[], state: string, uid: number, gid: number): string[] {
  const findings: string[] = []
  if (!entries.some(entry => entry.path === state && entry.type === "d")) findings.push("missing state root")
  for (const entry of entries) findings.push(...treeEntryFindings(entry, uid, gid))
  return findings
}

export function inspectStatePrivacy(root: RootRunner, state: string, uid: number, gid: number): string[] {
  const result = checked("inspect service state tree", root(["find", "-P", state, "-printf", treeFormat]))
  return statePrivacyFindings(parseTreeListing(result.output), state, uid, gid)
}

export function killMainProcess(
  root: RootRunner, unit: string, expectedPid: number, current: Record<string, string>,
): void {
  const matches = current.ActiveState === "active" && current.SubState === "running" && current.MainPID === String(expectedPid)
  if (!matches) {
    throw new Error("Refusing to signal; unit MainPID does not match " + expectedPid +
      " (" + (current.ActiveState ?? "?") + "/" + (current.SubState ?? "?") + " pid=" + (current.MainPID ?? "?") + ")")
  }
  checked("kill service main process", root(["systemctl", "kill", "--kill-who=main", "-s", "KILL", unit]))
}

export function accountEntryText(ops: AccountOps, database: AccountDatabase, name: string): string | undefined {
  const result = ops.entry(database, name)
  if (result.status === 2) return undefined
  if (result.status !== 0) {
    throw new Error("Cannot inspect " + database + " entry for " + name + ": " + result.output.slice(0, 120))
  }
  return result.output
}

function existingEntry(ops: AccountOps, database: AccountDatabase, name: string, label: string) {
  const text = accountEntryText(ops, database, name)
  if (text === undefined) throw new Error(label + " failed: missing " + database + " entry")
  return text
}

export function provisionAccount(plan: ServiceAccountPlan, state: AccountState, ops: AccountOps): ProvisionedAccount {
  state.attempted.group = true
  checked("create service group", ops.root(plan.createGroup))
  const groupText = existingEntry(ops, "group", plan.group, "lookup service group")
  const group = parseGroupEntry(groupText)
  if (!group || group.name !== plan.group || group.gid === 0) throw new Error("Invalid provisioned service group")
  state.expectedGid = group.gid
  state.attempted.user = true
  checked("create service user", ops.root(plan.createUser))
  const passwdText = existingEntry(ops, "passwd", plan.user, "lookup service user")
  const findings = accountFindings(passwdText, groupText, plan.user, plan.group)
  if (findings.length > 0) throw new Error("Invalid provisioned service account: " + findings.join("; "))
  const user = parsePasswdEntry(passwdText)
  if (!user) throw new Error("Missing provisioned service user")
  state.expectedUid = user.uid
  return { identity: { user: plan.user, group: plan.group }, uid: user.uid, gid: group.gid }
}

function verifiedUserEntry(plan: ServiceAccountPlan, state: AccountState, text: string) {
  const user = parsePasswdEntry(text)
  if (!user || user.name !== plan.user || user.uid === 0 || user.gid === 0) return false
  if (!isNonLoginShell(user.shell)) return false
  if (state.expectedUid !== undefined && user.uid !== state.expectedUid) return false
  if (state.expectedGid !== undefined && user.gid !== state.expectedGid) return false
  return true
}

function verifiedGroupEntry(plan: ServiceAccountPlan, state: AccountState, text: string) {
  const group = parseGroupEntry(text)
  if (!group || group.name !== plan.group || group.gid === 0) return false
  return state.expectedGid === undefined || group.gid === state.expectedGid
}

interface EntryKey { database: AccountDatabase; name: string }

function confirmEntryRemoved(label: string, result: CommandResult, ops: AccountOps, key: EntryKey): string[] {
  try {
    if (accountEntryText(ops, key.database, key.name) !== undefined) {
      return [label + ": " + (result.output.slice(0, 120) || "account entry remains")]
    }
  } catch (error) {
    return [label + ": " + errorMessage(error)]
  }
  return []
}

function removeUser(plan: ServiceAccountPlan, state: AccountState, ops: AccountOps): string[] {
  if (!state.attempted.user || state.baseline.user) return []
  let text: string | undefined
  try { text = accountEntryText(ops, "passwd", plan.user) }
  catch (error) { return ["lookup service user: " + errorMessage(error)] }
  if (text === undefined) return []
  if (!verifiedUserEntry(plan, state, text)) return ["refusing to remove unverified service user entry"]
  return confirmEntryRemoved("remove service user", ops.root(plan.removeUser), ops, { database: "passwd", name: plan.user })
}

function removeGroup(plan: ServiceAccountPlan, state: AccountState, ops: AccountOps): string[] {
  if (!state.attempted.group || state.baseline.group) return []
  let text: string | undefined
  try { text = accountEntryText(ops, "group", plan.group) }
  catch (error) { return ["lookup service group: " + errorMessage(error)] }
  if (text === undefined) return []
  if (!verifiedGroupEntry(plan, state, text)) return ["refusing to remove unverified service group entry"]
  return confirmEntryRemoved("remove service group", ops.root(plan.removeGroup), ops, { database: "group", name: plan.group })
}

export function removeAccount(plan: ServiceAccountPlan, state: AccountState, ops: AccountOps): string[] {
  return [...removeUser(plan, state, ops), ...removeGroup(plan, state, ops)]
}

function benignMissing(output: string) {
  return /not loaded|not found|not-found|does not exist|No such file or directory/i.test(output)
}

function attempt(errors: string[], label: string, result: CommandResult, allowBenign = false) {
  if (result.status === 0) return
  if (allowBenign && benignMissing(result.output)) return
  errors.push(label + ": " + result.output.slice(0, 120))
}

function unitState(root: RootRunner, unit: string) {
  const result = root(["systemctl", "show", "--no-pager", "-p", "ActiveState", "-p", "SubState", "-p", "MainPID", unit])
  if (result.status !== 0) {
    return { inactive: false, detail: "systemctl show failed (" + String(result.status) + "): " + result.output.slice(0, 120) }
  }
  const props = parseSystemctlShow(result.output)
  const detail = (props.ActiveState ?? "?") + "/" + (props.SubState ?? "?") + " pid=" + (props.MainPID ?? "?")
  return { inactive: props.ActiveState === "inactive" && props.MainPID === "0", detail }
}

export function cleanupActivation(
  plan: ServiceAccountPlan, names: CleanupNames, artifacts: ActivationArtifacts, ops: AccountOps,
): string[] {
  const errors: string[] = []
  if (artifacts.enableAttempted) {
    attempt(errors, "stop", ops.root(["systemctl", "stop", names.unit]), true)
    const observed = unitState(ops.root, names.unit)
    if (!observed.inactive) {
      errors.push("refusing destructive cleanup; unit not confirmed inactive: " + observed.detail)
      return errors
    }
    attempt(errors, "disable", ops.root(["systemctl", "disable", names.unit]), true)
    attempt(errors, "remove enable link", ops.root(["rm", "-f", "--", names.wantsLink]))
  }
  const removals: [string, string, boolean][] = [
    ["remove unit file", names.unitFile, artifacts.unitFile],
    ["remove drop-in file", names.dropInFile, artifacts.dropInFile],
    ["remove drop-in directory", names.dropInDir, artifacts.dropInDir],
    ["remove installation root", names.root, artifacts.root],
    ["remove rehearsal work directory", names.work, artifacts.work],
  ]
  for (const [label, path, present] of removals) {
    if (present) attempt(errors, label, ops.root(["rm", "-rf", "--", path]))
  }
  errors.push(...removeAccount(plan, artifacts.account, ops))
  if (artifacts.reloaded || artifacts.unitFile || artifacts.dropInDir || artifacts.enableAttempted) {
    attempt(errors, "daemon-reload", ops.root(["systemctl", "daemon-reload"]))
  }
  return errors
}
