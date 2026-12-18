import { isAccountName } from "./account"
import { fileKind, type PathStat } from "./activation-host"

export const tlsOrigin = "https://localhost:8443"
export const tlsBind = "127.0.0.1:8443"
export const internalOrigin = "http://127.0.0.1:8787"
export const tlsDirectory = "/etc/aboiteau/tls"
export const tlsCertificatePath = tlsDirectory + "/localhost.crt"
export const tlsKeyPath = tlsDirectory + "/localhost.key"

export interface TlsRehearsalNames {
  name: string
  user: string
  group: string
  work: string
  home: string
  caddy: string
  config: string
}

/** PID-derived temporary account and root-owned work tree for one TLS rehearsal. */
export function tlsRehearsalNames(pid: number): TlsRehearsalNames {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Unsafe rehearsal PID")
  const name = "aboiteau-tls-" + pid
  if (!isAccountName(name)) throw new Error("Unsafe rehearsal account")
  const work = "/opt/" + name
  return {
    name, user: name, group: name, work,
    home: work + "/home", caddy: work + "/caddy", config: work + "/Caddyfile",
  }
}

export const caConfig = `[req]
distinguished_name = dn
x509_extensions = ca_ext
prompt = no
[dn]
CN = Aboiteau offline TLS rehearsal CA
[ca_ext]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
`

export const serverConfig = `[req]
distinguished_name = dn
req_extensions = server_ext
prompt = no
[dn]
CN = localhost
[server_ext]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost
`

export function subjectAltNameFindings(output: string): string[] {
  const values = [...output.matchAll(/(DNS:[^,\s]+|IP Address:[^,\s]+|IP:[^,\s]+)/g)].map(match => match[1] ?? "")
  if (values.length === 1 && values[0] === "DNS:localhost") return []
  return ["Expected only DNS:localhost subject alternative name, observed: " + (values.join(", ") || "none")]
}

export interface TlsInstalledStats {
  root: PathStat
  directory: PathStat
  certificate: PathStat
  key: PathStat
}

interface InstalledExpectation {
  label: string
  stat: PathStat
  kind: "directory" | "file"
  mode: number
  owner: [uid: number, gid: number]
}

function installedFinding({ label, stat, kind, mode, owner }: InstalledExpectation) {
  if (fileKind(stat.mode) !== kind) return label + " is not a " + kind
  if (stat.uid !== owner[0] || stat.gid !== owner[1]) return label + " ownership mismatch"
  if ((stat.mode & 0o7777) !== mode) return label + " mode mismatch"
  return undefined
}

export function tlsInstalledFindings(stats: TlsInstalledStats, caddyGid: number): string[] {
  const findings = [
    installedFinding({ label: "/etc/aboiteau", stat: stats.root, kind: "directory", mode: 0o755, owner: [0, 0] }),
    installedFinding({ label: "certificate directory", stat: stats.directory, kind: "directory", mode: 0o755, owner: [0, 0] }),
    installedFinding({ label: "certificate", stat: stats.certificate, kind: "file", mode: 0o644, owner: [0, 0] }),
    installedFinding({ label: "private key", stat: stats.key, kind: "file", mode: 0o640, owner: [0, caddyGid] }),
  ]
  return findings.filter((finding): finding is string => finding !== undefined)
}
