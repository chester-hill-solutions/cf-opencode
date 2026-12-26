/** Pure planning and validation for the dedicated non-login Linux service account rehearsal. */
export const serviceAccountName = "aboiteau"

const accountPattern = /^[a-z_][a-z0-9_-]{0,31}$/
const nonLoginShell = /(?:^|\/)(?:nologin|false)$/

export function isAccountName(value: string) {
  return accountPattern.test(value)
}

export function safeAccountName(value: string, label = "service account") {
  if (!isAccountName(value)) throw new Error("Unsafe " + label)
  return value
}

export function isNonLoginShell(shell: string) {
  return nonLoginShell.test(shell)
}

export interface ServiceAccountPlan {
  user: string
  group: string
  createGroup: string[]
  createUser: string[]
  removeUser: string[]
  removeGroup: string[]
}

export function serviceAccountPlan(user = serviceAccountName, group = serviceAccountName): ServiceAccountPlan {
  safeAccountName(user, "service user")
  safeAccountName(group, "service group")
  if (user === "root" || group === "root") throw new Error("Unprivileged service account required")
  return {
    user, group,
    createGroup: ["groupadd", "--system", group],
    createUser: [
      "useradd", "--system", "--gid", group, "--no-create-home", "--home-dir", "/nonexistent",
      "--shell", "/usr/sbin/nologin", user,
    ],
    removeUser: ["userdel", user],
    removeGroup: ["groupdel", group],
  }
}

export interface PasswdEntry { name: string; uid: number; gid: number; shell: string }
export interface GroupEntry { name: string; gid: number }

function decimal(value: string | undefined) {
  if (!value || !/^(?:0|[1-9]\d*)$/.test(value)) return undefined
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : undefined
}

function firstLine(text: string) {
  return text.split("\n").map(line => line.trim()).find(Boolean)
}

export function parsePasswdEntry(text: string): PasswdEntry | undefined {
  const line = firstLine(text)
  if (!line) return undefined
  const fields = line.split(":")
  if (fields.length !== 7) return undefined
  const [name, , uidText, gidText, , , shell] = fields
  const uid = decimal(uidText)
  const gid = decimal(gidText)
  if (!name || !accountPattern.test(name) || uid === undefined || gid === undefined || !shell) return undefined
  return { name, uid, gid, shell }
}

export function parseGroupEntry(text: string): GroupEntry | undefined {
  const line = firstLine(text)
  if (!line) return undefined
  const fields = line.split(":")
  if (fields.length < 3) return undefined
  const [name, , gidText] = fields
  const gid = decimal(gidText)
  if (!name || !accountPattern.test(name) || gid === undefined) return undefined
  return { name, gid }
}

function identityFindings(passwd: PasswdEntry, entry: GroupEntry, user: string, group: string) {
  const findings: string[] = []
  if (passwd.name !== user) findings.push("Unexpected service user")
  if (entry.name !== group) findings.push("Unexpected service group")
  if (passwd.uid === 0) findings.push("Service user must be unprivileged")
  if (passwd.gid === 0 || entry.gid === 0) findings.push("Service group must be unprivileged")
  if (passwd.gid !== entry.gid) findings.push("Service user primary group mismatch")
  if (!isNonLoginShell(passwd.shell)) findings.push("Service user must be non-login")
  return findings
}

export function accountFindings(passwdText: string, groupText: string, user: string, group: string): string[] {
  const passwd = parsePasswdEntry(passwdText)
  const entry = parseGroupEntry(groupText)
  const findings: string[] = []
  if (!passwd) findings.push("Missing or malformed service user")
  if (!entry) findings.push("Missing or malformed service group")
  if (passwd && entry) findings.push(...identityFindings(passwd, entry, user, group))
  return findings
}
