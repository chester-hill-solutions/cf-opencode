import { podmanContainmentLayout } from "../scripts/workspace-check-containment"
import { expect, test } from "bun:test"
import { podmanCapabilities, readPodmanCapabilities } from "../scripts/standalone-podman-discovery"
import { confirmProbeExit, observeLimits, verifyLimits } from "./standalone-podman-fixture"

test("Podman containment binds the exact scope ID and the crun container leaf", () => {
  const id = "a".repeat(64)
  const scope = "/user.slice/libpod-" + id + ".scope"
  expect(podmanContainmentLayout(scope, id)).toBe("direct")
  expect(podmanContainmentLayout(scope + "/container", id)).toBe("systemd-container")
  for (const path of [scope + "/other", scope + "/nested/container", "/container",
    scope.replace(id, "b".repeat(64)) + "/container", "/.." + scope, "/docker-" + id + ".scope"]) {
    expect(podmanContainmentLayout(path, id)).toBeUndefined()
  }
})

test("limit probe requires the same incarnation to reach exited:0 after attach", async () => {
  const id = "a".repeat(64)
  const read = (...states: string[]) => async (args: string[]) => {
    expect(args.slice(0, 3)).toEqual(["container", "inspect", "--format"])
    expect(args.at(-1)).toBe(id)
    return states.shift() ?? "unexpected read"
  }
  await confirmProbeExit(id, read("exited:0:start"))
  await confirmProbeExit(id, read("stopped:0:start", "exited:0:start"))
  for (const state of ["running:0:start", "stopped:1:start", "exited:1:start", "exited:0:other", ""]) {
    await expect(confirmProbeExit(id, read("stopped:0:start", state, "exited:0:start"))).rejects.toThrow("Podman limit probe")
  }
  await expect(confirmProbeExit(id, async () => "stopped:0:start")).rejects.toThrow("stopped:0")
})

const caller = { uid: 1000, gid: 2000 }
const root = { container_id: 0, host_id: caller.uid, size: 1 }
const range = { container_id: 1, host_id: 100000, size: 65536 }
const idMappings = {
  uidmap: [root, range],
  gidmap: [{ ...root, host_id: caller.gid }, { ...range, host_id: 200000 }],
}
const host = { security: { rootless: true }, idMappings, cgroupVersion: "v2", cgroupControllers: ["cpu", "io", "memory", "pids"] }

test("default rootless layout translates both agent IDs and refuses changed restore ownership", () => {
  const layout = { uid: 101000, gid: 201000 }
  expect(podmanCapabilities({ host }, caller, layout)).toEqual({ status: "available", layout })
  for (const changed of [null, { ...layout, uid: 1001 }, { ...layout, gid: 1001 }]) {
    expect(podmanCapabilities({ host }, caller, changed)).toEqual({ status: "unsupported", reason: "agent-mapping" })
  }
})

test("missing, overlapping, truncated or malformed UID/GID mappings never qualify", () => {
  for (const uidmap of [
    [], [root], [root, range, range], [root, { ...range, size: 1000 }],
    [root, { ...range, container_id: 2 }], [root, { ...range, host_id: 999 }],
    [root, { ...range, host_id: 0 }], [root, { ...range, host_id: 0xfffffffe }],
    [root, { ...range, size: "65536" }], [{ ...root, host_id: 1002 }, range],
  ]) expect(podmanCapabilities({ host: { ...host, idMappings: { ...idMappings, uidmap } } }, caller).status).toBe("unsupported")
  const wrongGroup = { ...idMappings, gidmap: idMappings.uidmap }
  expect(podmanCapabilities({ host: { ...host, idMappings: wrongGroup } }, caller).status).toBe("unsupported")
})

test("rootless alone, legacy cgroups and partial resource controls fail closed", () => {
  for (const missing of ["cpu", "memory", "pids"] as const) {
    const cgroupControllers = host.cgroupControllers.filter(name => name !== missing)
    expect(podmanCapabilities({ host: { ...host, cgroupControllers } }, caller))
      .toEqual({ status: "unsupported", reason: "controllers", missing: [missing] })
  }
  for (const change of [{ cgroupVersion: "v1" }, { security: { rootless: false } }, { cgroupControllers: null }, { idMappings: null }]) {
    expect(podmanCapabilities({ host: { ...host, ...change } }, caller).status).toBe("unsupported")
  }
})

if (process.env.ABOITEAU_PODMAN_CAPABILITIES === "1") test("observe local Podman capabilities without creating a container", async () => {
  const result = await readPodmanCapabilities()
  if (result.status === "unsupported") {
    const detail = "missing" in result && Array.isArray(result.missing) ? `missing controllers: ${result.missing.join(",")}` : result.reason
    console.log(`::notice::Podman capabilities unsupported: ${detail}`)
    return
  }
  expect(await readPodmanCapabilities(result.layout)).toEqual(result)
  console.log("Podman capabilities observed: stable 1001:1001 mapping; cgroup v2 cpu,memory,pids advertised; enforcement untested")
}, 65_000)

test("kernel readback rejects wrong jobs, missing, unlimited, malformed or mismatched limits", () => {
  const lines = ["cpu.max 100000 100000", "memory.max 536870912", "pids.max 64"]
  const output = ["job", ...lines].join("\n")
  expect(verifyLimits("job", output)).toBe(lines.join("; "))
  expect(() => verifyLimits("other", output)).toThrow("wrong offline fixture")
  for (const line of lines) {
    for (const changed of ["", line.split(" ")[0] + " max", line + "0", line + "\n" + line]) {
      expect(() => verifyLimits("job", output.replace(line, changed))).toThrow("unqualified")
    }
  }
  expect(() => verifyLimits("job", output.replace("100000 100000", "max 100000"))).toThrow("unqualified")
})

if (process.env.ABOITEAU_PODMAN_LIMITS === "1") test("read effective rootless cgroup limits in a disposable offline job", async () => {
  const result = await observeLimits()
  if (result.status === "unsupported") {
    const detail = "missing" in result && Array.isArray(result.missing) ? result.missing.join(",") : result.reason
    console.log(`::notice::Podman limits unsupported: ${detail}; enforcement unqualified`)
    return
  }
  console.log(`Rootless Podman kernel readback: ${result.readback}; probe exited and removed`)
}, 180_000)

if (process.env.ABOITEAU_PODMAN_SUPERVISOR === "1") test("confirm the explicitly owned rootless workload exits on its private channel", async () => {
  const { observeOwnedExit } = await import("./fixtures/podman-supervisor")
  await observeOwnedExit()
  console.log("Rootless supervisor verified: pinned running incarnation, one private request, matching clean exit, sibling healthy")
  console.log("Rootless Podman descendant verified: live direct child shared the exact cgroup; original host cgroup empty or removed before exit receipt")
}, 120_000)
