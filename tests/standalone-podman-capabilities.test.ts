import { expect, test } from "bun:test"
import { podmanCapabilities, readPodmanCapabilities } from "../scripts/standalone-podman-discovery"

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
