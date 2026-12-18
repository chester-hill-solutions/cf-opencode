import { expect, test } from "bun:test"
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serviceAccountPlan } from "../scripts/standalone-install/account"
import {
  initialAccountState, type AccountOps, type CommandResult, type PathStat,
} from "../scripts/standalone-install/activation-host"
import {
  assertCaddyVersionOutput, assertRegularExtractedCaddy, caddyRelease, caddyVersion, digestBytes,
  hostCaddyArch, matchesCaddyVersion, verifyCaddyBytes, verifyDigests, type CaddyArch,
} from "../scripts/standalone-install/caddy-release"
import { sseHeartbeatIntervalMs } from "../scripts/standalone-fetch-host"
import { listenerIdleTimeoutSeconds } from "../scripts/standalone-install/host"
import {
  caConfig, internalOrigin, serverConfig, subjectAltNameFindings, tlsBind, tlsCertificatePath, tlsDirectory,
  tlsInstalledFindings, tlsKeyPath, tlsOrigin, tlsRehearsalNames,
} from "../scripts/standalone-install/tls"
import {
  cleanTlsAccount, prepareTlsAccount, tlsAccountChecks, type TlsAccountArtifacts,
} from "../scripts/standalone-install/tls-account"
import { classifyCaddyLogs, heartbeatTimingFindings } from "../scripts/standalone-install/tls-checks"

test("the Caddy 2.8.4 release pin is fixed per Linux architecture", () => {
  const amd64 = caddyRelease("amd64")
  expect(amd64).toMatchObject({
    version: "2.8.4", arch: "amd64", asset: "caddy_2.8.4_linux_amd64.tar.gz",
    sha256: "a7e8306c54138cf88e371c5ec0caf7baf142ecc1d60a30897dfb67d65d3748c8",
  })
  expect(amd64.url).toBe("https://github.com/caddyserver/caddy/releases/download/v2.8.4/caddy_2.8.4_linux_amd64.tar.gz")
  expect(amd64.sha512).toStartWith("b8bec15d14fb033562af9f207850027bcbaa1f891edc9efe00d38bf39e1bf9944")
  const arm64 = caddyRelease("arm64")
  expect(arm64).toMatchObject({
    version: "2.8.4", arch: "arm64", asset: "caddy_2.8.4_linux_arm64.tar.gz",
    sha256: "93a3eb31883d678c6590c6d823eb6bb9f7a3af66dcd9d53df3eb2c7528b2af05",
  })
  expect(arm64.sha512).toStartWith("5466234be3e988071cef937aedbdd94c15b6f75cf7307397e67c2641219ac9bf")
  expect(caddyVersion).toBe("2.8.4")
  expect(hostCaddyArch("x64")).toBe("amd64")
  expect(hostCaddyArch("arm64")).toBe("arm64")
  expect(() => hostCaddyArch("ia32")).toThrow("Unsupported Caddy host architecture")
  expect(() => caddyRelease("riscv64" as CaddyArch)).toThrow("Unsupported Caddy architecture")
})

function accountTestOps(
  entries: Record<string, string>,
  override?: (args: string[]) => CommandResult | undefined,
): AccountOps {
  return {
    root(args) {
      const custom = override?.(args)
      if (custom !== undefined) return custom
      const name = args[args.length - 1] ?? ""
      switch (args[0]) {
        case "groupadd": entries["group:" + args[2]] = (args[2] ?? "") + ":x:996:"; return { status: 0, output: "" }
        case "useradd": entries["passwd:" + name] = name + ":x:996:996::/nonexistent:/usr/sbin/nologin"; return { status: 0, output: "" }
        case "groupdel": delete entries["group:" + args[1]]; return { status: 0, output: "" }
        case "userdel": delete entries["passwd:" + args[1]]; return { status: 0, output: "" }
        default: return { status: 0, output: "" }
      }
    },
    entry(database, name) {
      const value = entries[database + ":" + name]
      return value === undefined ? { status: 2, output: "" } : { status: 0, output: value }
    },
  }
}

function accountFixture() {
  const names = { user: "aboiteau-tls-11", group: "aboiteau-tls-11" }
  const entries: Record<string, string> = {}
  const artifacts: TlsAccountArtifacts = {
    plan: serviceAccountPlan(names.user, names.group),
    account: initialAccountState(),
  }
  return { names, entries, artifacts }
}

test("Caddy archive verification rejects a changed SHA-256 or SHA-512 digest", () => {
  const bytes = new TextEncoder().encode("abc")
  const sha256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
  const sha512 = "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f"
  expect(digestBytes("sha256", bytes)).toBe(sha256)
  expect(digestBytes("sha512", bytes)).toBe(sha512)
  expect(verifyDigests(bytes, { sha256, sha512 })).toEqual({ sha256, sha512 })
  expect(() => verifyDigests(bytes, { sha256: "0".repeat(64), sha512 })).toThrow("SHA-256")
  expect(() => verifyDigests(bytes, { sha256, sha512: "0".repeat(128) })).toThrow("SHA-512")
  expect(() => verifyCaddyBytes(bytes, "amd64")).toThrow("SHA-256")
})

test("TLS rehearsal names are PID-derived, unprivileged and confined to one work tree", () => {
  const names = tlsRehearsalNames(4321)
  expect(names).toEqual({
    name: "aboiteau-tls-4321", user: "aboiteau-tls-4321", group: "aboiteau-tls-4321",
    work: "/opt/aboiteau-tls-4321", home: "/opt/aboiteau-tls-4321/home",
    caddy: "/opt/aboiteau-tls-4321/caddy", config: "/opt/aboiteau-tls-4321/Caddyfile",
  })
  expect(names.user).not.toBe("root")
  expect(names.group).not.toBe("root")
  for (const pid of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(() => tlsRehearsalNames(pid)).toThrow("Unsafe rehearsal PID")
  }
})

test("offline openssl fixture is one CA and a server leaf limited to DNS localhost", () => {
  expect(caConfig).toContain("basicConstraints = critical,CA:TRUE")
  expect(caConfig).toContain("keyUsage = critical,keyCertSign,cRLSign")
  expect(serverConfig).toContain("basicConstraints = critical,CA:FALSE")
  expect(serverConfig).toContain("subjectAltName = DNS:localhost")
  expect(serverConfig).toContain("extendedKeyUsage = serverAuth")
  expect(serverConfig).not.toMatch(/IP Address|IP:|\*|127\.0\.0\.1|::1/)
  expect(subjectAltNameFindings("X509v3 Subject Alternative Name:\n    DNS:localhost\n")).toEqual([])
  expect(subjectAltNameFindings("    DNS:localhost, DNS:example.invalid\n")).not.toEqual([])
  expect(subjectAltNameFindings("    IP Address:127.0.0.1\n")).not.toEqual([])
  expect(subjectAltNameFindings("")).not.toEqual([])
})

test("installed TLS files require root-owned paths, a public certificate and a dedicated-group key", () => {
  const stat = (mode: number, uid = 0, gid = 0): PathStat => ({ mode, uid, gid, inode: 1 })
  const directory = 0o040755
  const caddyGid = 996
  const valid = {
    root: stat(directory), directory: stat(directory),
    certificate: stat(0o100644), key: stat(0o100640, 0, caddyGid),
  }
  expect(tlsInstalledFindings(valid, caddyGid)).toEqual([])
  expect(tlsInstalledFindings({ ...valid, certificate: stat(0o100666) }, caddyGid)).not.toEqual([])
  expect(tlsInstalledFindings({ ...valid, key: stat(0o100640, 0, 0) }, caddyGid)).not.toEqual([])
  expect(tlsInstalledFindings({ ...valid, key: stat(0o100640, 1000, caddyGid) }, caddyGid)).not.toEqual([])
  expect(tlsInstalledFindings({ ...valid, directory: stat(0o120777) }, caddyGid)).not.toEqual([])
  expect(tlsInstalledFindings({ ...valid, root: stat(0o040700) }, caddyGid)).not.toEqual([])
})

test("the packaged loopback listener keeps an idle SSE stream open past its heartbeat interval", () => {
  expect(sseHeartbeatIntervalMs).toBe(15_000)
  expect(listenerIdleTimeoutSeconds).toBe(60)
  expect(listenerIdleTimeoutSeconds * 1000).toBeGreaterThan(sseHeartbeatIntervalMs)
})

test("Caddy version matching accepts only the exact first token", () => {
  expect(matchesCaddyVersion("v2.8.4 h1:q3pe0wpBj1OcHFZ3n/1nl4V4bxBrYoSoab7rL9BMYNk=\n")).toBe(true)
  expect(matchesCaddyVersion("v2.8.4")).toBe(true)
  expect(() => assertCaddyVersionOutput("v2.8.4 h1:x")).not.toThrow()
  for (const invalid of ["v2.8.40 h1:x", "v2.8.4-rc1 h1:x", "v2.8.4x", "2.8.4 h1:x", ""]) {
    expect(matchesCaddyVersion(invalid)).toBe(false)
    expect(() => assertCaddyVersionOutput(invalid)).toThrow("Unexpected Caddy version")
  }
})

test("Caddy archive extraction requires a regular, single-link, non-empty caddy file", () => {
  const directory = mkdtempSync(join(tmpdir(), "caddy-extract-guard-"))
  try {
    const real = join(directory, "real")
    writeFileSync(real, "binary")
    expect(assertRegularExtractedCaddy(real).isFile()).toBe(true)
    const symlink = join(directory, "symlink")
    symlinkSync(real, symlink)
    expect(() => assertRegularExtractedCaddy(symlink)).toThrow("regular caddy binary")
    const hardlink = join(directory, "hardlink")
    linkSync(real, hardlink)
    expect(() => assertRegularExtractedCaddy(hardlink)).toThrow("regular caddy binary")
    const subdirectory = join(directory, "directory")
    mkdirSync(subdirectory)
    expect(() => assertRegularExtractedCaddy(subdirectory)).toThrow("regular caddy binary")
    const empty = join(directory, "empty")
    writeFileSync(empty, "")
    expect(() => assertRegularExtractedCaddy(empty)).toThrow("regular caddy binary")
    expect(() => assertRegularExtractedCaddy(join(directory, "missing"))).toThrow("did not extract caddy")
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test("partial temporary-account provisioning removes a created group when user creation fails", () => {
  const { names, entries, artifacts } = accountFixture()
  const ops = accountTestOps(entries, args => args[0] === "useradd" ? { status: 1, output: "useradd failed" } : undefined)
  expect(() => prepareTlsAccount(names, artifacts, ops)).toThrow("create service user")
  expect(artifacts.identity).toBeUndefined()
  expect(artifacts.account.attempted).toEqual({ group: true, user: true })
  expect(entries["group:" + names.group]).toBeDefined()
  let processChecks = 0
  expect(cleanTlsAccount(names, artifacts, ops, () => { processChecks++; return [] })).toEqual([])
  expect(processChecks).toBe(0)
  expect(entries).toEqual({})
  expect(tlsAccountChecks(names, ops, [])).toEqual({ accountGone: true, groupGone: true })
  expect(cleanTlsAccount(names, artifacts, ops, () => [])).toEqual([])
})

test("partial temporary-account validation failure refuses unverified deletion and reports leftovers", () => {
  const { names, entries, artifacts } = accountFixture()
  const invalidUser = (args: string[]) => {
    if (args[0] !== "useradd") return undefined
    const name = args[args.length - 1] ?? ""
    entries["passwd:" + name] = name + ":x:996:996::/nonexistent:/bin/sh"
    return { status: 0, output: "" }
  }
  const ops = accountTestOps(entries, invalidUser)
  expect(() => prepareTlsAccount(names, artifacts, ops)).toThrow("Invalid provisioned service account")
  expect(artifacts.identity).toBeUndefined()
  let processChecks = 0
  const errors = cleanTlsAccount(names, artifacts, ops, () => { processChecks++; return [] })
  expect(processChecks).toBe(0)
  expect(errors).toContain("refusing to remove unverified service user entry")
  expect(errors).toContain("service user remains: " + names.user)
  expect(entries["passwd:" + names.user]).toBeDefined()
  expect(entries["group:" + names.group]).toBeUndefined()
  const checkErrors: string[] = []
  expect(tlsAccountChecks(names, ops, checkErrors)).toEqual({ accountGone: false, groupGone: true })
  expect(checkErrors).toEqual([])
})

test("account cleanup blocks deletion while an identity process remains and removes exact entries", () => {
  const { names, entries, artifacts } = accountFixture()
  const ops = accountTestOps(entries)
  expect(prepareTlsAccount(names, artifacts, ops)).toMatchObject({ identity: { user: names.user, group: names.group } })
  expect(artifacts.identity).toMatchObject({ uid: 996, gid: 996 })
  expect(cleanTlsAccount(names, artifacts, ops, () => [4321])).toContain(
    "refusing account removal while processes remain for " + names.user,
  )
  expect(entries["passwd:" + names.user]).toBeDefined()
  expect(entries["group:" + names.group]).toBeDefined()
  expect(cleanTlsAccount(names, artifacts, ops, () => [])).toEqual([])
  expect(entries).toEqual({})
  expect(tlsAccountChecks(names, ops, [])).toEqual({ accountGone: true, groupGone: true })
})

test("heartbeat timing requires arrival after the 10s cutoff window and near the 15s cadence", () => {
  expect(heartbeatTimingFindings(15_000)).toEqual([])
  expect(heartbeatTimingFindings(10_000)).toEqual([])
  expect(heartbeatTimingFindings(20_000)).toEqual([])
  expect(heartbeatTimingFindings(9_999)).not.toEqual([])
  expect(heartbeatTimingFindings(20_001)).not.toEqual([])
  expect(heartbeatTimingFindings(Number.NaN)).not.toEqual([])
})

test("Caddy log classification accepts only the startup-only discard sequence", () => {
  const startup = [
    JSON.stringify({ level: "info", msg: "using config from file", file: "/opt/aboiteau-tls-11/Caddyfile" }),
    JSON.stringify({ level: "info", msg: "adapted config to JSON", adapter: "caddyfile" }),
    JSON.stringify({ level: "info", msg: "redirected default logger", from: "stderr", to: "discard" }),
  ].join("\n") + "\n"
  expect(classifyCaddyLogs(startup)).toEqual({ status: "startup-only-discard" })
  expect(classifyCaddyLogs(startup + JSON.stringify({ level: "info", msg: "shutting down apps, then terminating" }) + "\n").status)
    .toBe("startup-only-discard")
  expect(classifyCaddyLogs(startup + JSON.stringify({ msg: "handled request" }) + "\n").status).toBe("unexpected")
  expect(classifyCaddyLogs(startup + JSON.stringify({ level: "info", msg: "unexpected line" }) + "\n").status).toBe("unexpected")
  const wrongDestination = [
    JSON.parse(startup.split("\n")[0] ?? "{}"),
    JSON.parse(startup.split("\n")[1] ?? "{}"),
    { level: "info", msg: "redirected default logger", from: "stderr", to: "stderr" },
  ].map(line => JSON.stringify(line)).join("\n")
  expect(classifyCaddyLogs(wrongDestination).status).toBe("unexpected")
  expect(classifyCaddyLogs("").status).toBe("unexpected")
  expect(classifyCaddyLogs("not json").status).toBe("unexpected")
})

test("TLS rehearsal endpoints and certificate paths match the staged Caddyfile", () => {
  const caddyfile = readFileSync(join(import.meta.dir, "../deploy/standalone/Caddyfile"), "utf8")
  expect(caddyfile).toContain(tlsOrigin)
  expect(caddyfile).toContain("bind " + tlsBind.replace(/:8443$/, ""))
  expect(caddyfile).toContain(tlsDirectory + "/localhost.crt")
  expect(caddyfile).toContain(tlsDirectory + "/localhost.key")
  expect(caddyfile).toContain(tlsCertificatePath)
  expect(caddyfile).toContain(tlsKeyPath)
  expect(caddyfile).toContain("reverse_proxy " + internalOrigin.replace("http://", ""))
})
