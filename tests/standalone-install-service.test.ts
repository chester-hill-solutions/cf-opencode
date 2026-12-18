import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { currentIdentity, renderUnit, supervised, unitFindings } from "../scripts/standalone-install/service"

const staged = await readFile(join(import.meta.dir, "../deploy/standalone/aboiteau.service"), "utf8")

test("the staged systemd unit is exactly the installer's rendered production service", () => {
  expect(renderUnit({ root: "/opt/aboiteau" })).toBe(staged)
  expect(unitFindings(staged)).toEqual([])
  expect(unitFindings(staged, { executable: "/opt/aboiteau/current/bin/aboiteau" })).toEqual([])
})

test("an installer root uses a relative StateDirectory or an explicit state path with systemd-safe directives", () => {
  const unit = renderUnit({ root: "/opt/aboiteau", statePath: "/opt/aboiteau/state" })
  expect(unitFindings(unit, {
    executable: "/opt/aboiteau/current/bin/aboiteau", workingDirectory: "/opt/aboiteau/state", statePath: "/opt/aboiteau/state",
  })).toEqual([])
  expect(supervised(unit).stateDirectory).toBe("/opt/aboiteau/state")
  expect(unit).toContain("WorkingDirectory=/opt/aboiteau/state")
  expect(unit).toContain("Environment=STATE_DIRECTORY=/opt/aboiteau/state")
  expect(unit).toContain("ReadWritePaths=/opt/aboiteau/state")
  expect(unit).not.toContain("StateDirectory=")
  expect(() => renderUnit({ root: "/opt/aboiteau", stateDirectory: "/opt/aboiteau/state" })).toThrow()
  expect(() => renderUnit({ root: "/opt/aboiteau", statePath: "/opt/../etc" })).toThrow()
  expect(unitFindings(staged.replace("StateDirectory=aboiteau", "StateDirectory=/opt/aboiteau/state"))).not.toEqual([])
})

test("the unit runs one direct executable with private state, restart and loopback-only limits", () => {
  const service = supervised(staged)
  expect(service).toEqual({
    executable: "/opt/aboiteau/current/bin/aboiteau",
    workingDirectory: "/var/lib/aboiteau",
    stateDirectory: "aboiteau",
    umask: 0o077,
  })
  expect(staged).toContain("Restart=on-failure")
  expect(staged).toContain("StateDirectory=aboiteau")
  expect(staged).not.toMatch(/^(?:Environment|PassEnvironment|ExecStartPre|ExecStartPost)=/m)
})

test("unit findings reject a shell wrapper, injected environment or outbound network dependency", () => {
  const cases: [string, string][] = [
    ["shell wrapper", staged.replace("ExecStart=/opt/aboiteau/current/bin/aboiteau", "ExecStart=/bin/sh -c /opt/aboiteau/current/bin/aboiteau")],
    ["second command", staged.replace("ExecStart=/opt/aboiteau/current/bin/aboiteau\n", "ExecStart=/opt/aboiteau/current/bin/aboiteau\nExecStartPre=/bin/true\n")],
    ["credentials in environment", staged.replace("UMask=0077\n", "UMask=0077\nEnvironment=TOKEN=secret\n")],
    ["restart disabled", staged.replace("Restart=on-failure", "Restart=no")],
    ["root account", staged.replace("User=aboiteau", "User=root")],
    ["network ordering", staged.replace("After=local-fs.target", "After=network-online.target")],
    ["outbound address", staged.replace("IPAddressDeny=any", "IPAddressDeny=")],
    ["public socket", staged.replace("SocketBindAllow=ipv4:tcp:8787", "SocketBindAllow=ipv4:tcp:443")],
    ["world-readable state", staged.replace("UMask=0077", "UMask=0022")],
  ]
  for (const [label, unit] of cases) expect(unitFindings(unit), label).not.toEqual([])
})

test("the renderer refuses unsafe roots, accounts and directories", () => {
  const bad = [
    { root: "/" }, { root: "relative/root" }, { root: "/opt/../etc" }, { root: "/opt/aboiteau\nExecStart=/bin/sh" },
    { root: "/opt/aboiteau", user: "root" }, { root: "/opt/aboiteau", user: "bad user" },
    { root: "/opt/aboiteau", group: "root" }, { root: "/opt/aboiteau", stateDirectory: "../state" },
    { root: "/opt/aboiteau", workingDirectory: "relative" },
  ]
  for (const options of bad) expect(() => renderUnit(options)).toThrow()
})

test("a rehearsal-shaped unit binds the private state directory as its working directory", () => {
  const identity = currentIdentity()
  const unit = renderUnit({
    root: "/tmp/rehearsal/root", user: identity.user, group: identity.group,
    workingDirectory: "/tmp/rehearsal/root/state",
  })
  expect(unitFindings(unit, {
    executable: "/tmp/rehearsal/root/current/bin/aboiteau",
    workingDirectory: "/tmp/rehearsal/root/state",
  })).toEqual([])
  expect(supervised(unit)).toMatchObject({
    executable: "/tmp/rehearsal/root/current/bin/aboiteau",
    workingDirectory: "/tmp/rehearsal/root/state",
  })
})

test.skipIf(!Bun.which("systemd-analyze"))("systemd-analyze verifies the rendered unit against existing paths", async () => {
  const identity = currentIdentity()
  const directory = await mkdtemp(join(tmpdir(), "install-unit-"))
  try {
    const root = join(directory, "root")
    await mkdir(join(root, "current/bin"), { recursive: true, mode: 0o700 })
    await writeFile(join(root, "current/bin/aboiteau"), "#!/bin/sh\nexit 0\n", { mode: 0o700 })
    await chmod(join(root, "current/bin/aboiteau"), 0o700)
    const unit = renderUnit({ root, user: identity.user, group: identity.group, statePath: directory })
    const file = join(directory, "aboiteau.service")
    await writeFile(file, unit, { mode: 0o600 })
    const result = Bun.spawnSync([Bun.which("systemd-analyze") ?? "systemd-analyze", "verify", file])
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0)
  } finally { await rm(directory, { recursive: true, force: true }) }
})
