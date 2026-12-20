import { readFile, stat } from "node:fs/promises"
import { basename, join } from "node:path"

/** crun's default systemd subgroup is "container". Keep the full scope ID
 * and observe the actual member leaf, never an arbitrary nested group. */
export function podmanContainmentLayout(path: string, containerID: string) {
  if (!/^[a-f0-9]{64}$/.test(containerID) || !path.startsWith("/") || path.split("/").includes("..")) return
  const scope = `libpod-${containerID}.scope`
  if (path.endsWith(`/${scope}/container`)) return "systemd-container"
  return [containerID, `libpod-${containerID}`, scope].includes(basename(path)) ? "direct" : undefined
}

async function containmentPath(containerID: string, pid: number, runtime: "docker" | "podman") {
  const membership = await readFile(`/proc/${pid}/cgroup`, "utf8")
  const path = /^0::(\/[^\n]+)\n?$/.exec(membership)?.[1]
  if (!path || path.split("/").includes("..")) throw new Error("Checker containment unavailable")
  if (runtime === "podman") {
    const layout = podmanContainmentLayout(path, containerID)
    if (!layout) throw new Error("Unrecognized rootless Podman containment layout")
    console.log("Rootless Podman containment layout:", layout)
  } else if (![containerID, `docker-${containerID}.scope`].includes(basename(path))) {
    throw new Error("Checker containment unavailable")
  }
  return path
}

/** Observe the original Docker or explicitly selected Podman cgroup on a local Linux v2 host. A missing
 * process alone says nothing about other members, the exit code or usage. */
export async function observeCheckContainment(containerID: string, pid: number, runtime: "docker" | "podman" = "docker") {
  if (!/^[a-f0-9]{64}$/.test(containerID) || !Number.isSafeInteger(pid) || pid <= 1) throw new Error("Invalid containment identity")
  const path = await containmentPath(containerID, pid, runtime)
  const root = "/sys/fs/cgroup"
  const group = join(root, path)
  const events = () => readFile(join(group, "cgroup.events"), "utf8")
  const mount = await stat(root)
  const original = await stat(group)
  if (!/^populated 1$/m.test(await events()) || !(await readFile(join(group, "cgroup.procs"), "utf8")).split("\n").includes(String(pid))) {
    throw new Error("Checker containment changed")
  }

  // cgroup v2 only permits removal of an empty group. Distinguish its
  // removal from losing the mount or encountering an unreadable events file.
  return async () => {
    const current = await stat(root)
    if (current.dev !== mount.dev || current.ino !== mount.ino) return false
    const info = await stat(group).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
      return undefined
    })
    if (!info) return true
    return info.dev === original.dev && info.ino === original.ino && /^populated 0$/m.test(await events())
  }
}
