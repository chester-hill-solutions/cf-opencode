import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { z } from "zod"
import type { PodmanInventory } from "./standalone-native-lifecycle"

const exec = promisify(execFile)
const execution = "org.aboiteau.execution"
const generation = "org.aboiteau.generation"
const containerID = z.string().regex(/^[a-f0-9]{64}$/)

async function local(args: string[]) {
  const { stdout, stderr } = await exec("/usr/bin/podman", ["--remote=false", ...args], {
    // A cold local info probe can initialize rootless storage on a fresh Linux runner.
    timeout: args[0] === "info" ? 15_000 : 5000, killSignal: "SIGKILL", maxBuffer: 256 * 1024, encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
  }).catch(error => {
    if (args[0] === "info") throw new PodmanUnavailable(infoFailure(error))
    throw error
  })
  if (stderr.trim()) throw new PodmanUnavailable("incomplete-output")
  return stdout.trim()
}

class PodmanUnavailable extends Error {}

function infoFailure(error: NodeJS.ErrnoException & { killed?: boolean; signal?: string }) {
  if (error.code === "ENOENT") return "podman-missing"
  if (error.code === "EACCES") return "podman-not-executable"
  if (error.killed && error.signal === "SIGKILL") return "info-timeout-15s"
  return "info-command-failed"
}

export async function requireRootlessPodman() {
  if (process.platform !== "linux") throw new PodmanUnavailable("non-linux")
  if (!process.getuid?.() || !process.geteuid?.()) throw new PodmanUnavailable("root-or-unknown-uid")
  if (await local(["info", "--format", "{{.Host.Security.Rootless}}"]) !== "true") {
    throw new PodmanUnavailable("rootless-not-confirmed")
  }
}

/** Only recognized host limitations may skip the disposable CI fixture. */
export async function rootlessPreflight() {
  try {
    await requireRootlessPodman()
    return "ready"
  } catch (error) {
    if (error instanceof PodmanUnavailable) return error.message
    throw error
  }
}

// Search by execution alone: filtering on generation or digest could hide a
// second claimant. Inspect by full ID, then check for inventory churn.
async function inspectRootless(executionID: string) {
  z.uuid().lowercase().parse(executionID)
  await requireRootlessPodman()
  const list = () => local(["ps", "--all", "--no-trunc", "--filter", `label=${execution}=${executionID}`, "--format", "{{.ID}}"])
  const ids = await list()
  if (!ids) return
  const id = singlePodmanID(ids)
  const data = await local(["container", "inspect", id])
  if (await list() !== id) throw new Error("Podman inventory changed")
  return { id, data: JSON.parse(data) as unknown }
}

export const readRootlessPodman: PodmanInventory = async executionID => {
  const found = await inspectRootless(executionID)
  return found ? podmanObservation(found.id, found.data) : []
}

export async function readRootlessWorkload(executionID: string) {
  const found = await inspectRootless(executionID)
  if (!found) return []
  const [owner] = podmanObservation(found.id, found.data)
  const [row] = z.tuple([z.object({ State: z.object({
    StartedAt: z.string(), Status: z.string(), Running: z.boolean(), ExitCode: z.int(),
  }) })]).parse(found.data)
  const { StartedAt, Status, Running, ExitCode } = row.State
  return [{ ...owner, startedAt: StartedAt, status: Status, running: Running, exitCode: ExitCode }]
}

export class AmbiguousPodmanInventory extends Error {}

/** Separate competing full IDs from a malformed or failed inventory read. */
export function singlePodmanID(output: string) {
  const ids = output.split("\n").map(id => containerID.parse(id))
  if (new Set(ids).size > 1) throw new AmbiguousPodmanInventory("Multiple Podman candidates")
  if (ids.length !== 1 || !ids[0]) throw new Error("Repeated Podman inventory row")
  return ids[0]
}

/** Only the immutable manifest digest counts; never substitute a tag or config ID. */
export function podmanObservation(id: string, data: unknown) {
  const [row] = z.tuple([z.object({
    Id: containerID, ImageDigest: z.string(), Config: z.object({ Labels: z.record(z.string(), z.string()) }),
  })]).parse(data)
  if (row.Id !== id) throw new Error("Podman inventory changed")
  return [{ containerID: id, executionID: row.Config.Labels[execution],
    generation: row.Config.Labels[generation], imageDigest: row.ImageDigest }]
}

// Dockerfile's agent is 1001:1001. Support the default rootless layout only:
// guest root maps to the caller, then a disjoint subordinate range starts at 1.
const mapping = z.strictObject({
  container_id: z.int().nonnegative(), host_id: z.int().positive().lt(0xffffffff), size: z.int().positive(),
})
function mappedAgent(value: unknown, caller: number) {
  const rows = z.tuple([mapping, mapping]).safeParse(value)
  if (!rows.success) return
  const [root, subordinate] = rows.data.sort((a, b) => a.container_id - b.container_id)
  if (root.container_id !== 0 || root.host_id !== caller || root.size !== 1) return
  const end = subordinate.host_id + subordinate.size
  if (subordinate.container_id !== 1 || subordinate.size < 1001 || end > 0xffffffff) return
  if (caller >= subordinate.host_id && caller < end) return
  return subordinate.host_id + 1000
}

const controls = ["cpu", "memory", "pids"] as const
const hostInfo = z.object({ host: z.object({
  security: z.object({ rootless: z.literal(true) }),
  idMappings: z.object({ uidmap: z.unknown(), gidmap: z.unknown() }),
  cgroupVersion: z.string(), cgroupControllers: z.array(z.string()),
}) })
type Layout = { uid: number; gid: number }

/** Report availability only. No proof of applied limits or permission to launch.
 * Restore callers must supply the previously pinned host layout. */
export function podmanCapabilities(info: unknown, caller: Layout, expected?: Layout | null) {
  const parsed = hostInfo.safeParse(info)
  if (!parsed.success) return { status: "unsupported", reason: "host-info" } as const
  const { idMappings, cgroupVersion, cgroupControllers } = parsed.data.host
  const uid = mappedAgent(idMappings.uidmap, caller.uid)
  const gid = mappedAgent(idMappings.gidmap, caller.gid)
  if (!uid || !gid || (expected !== undefined && (uid !== expected?.uid || gid !== expected.gid))) {
    return { status: "unsupported", reason: "agent-mapping" } as const
  }
  if (cgroupVersion !== "v2") return { status: "unsupported", reason: "cgroup-version" } as const
  const missing = controls.filter(name => !cgroupControllers.includes(name))
  if (missing.length) return { status: "unsupported", reason: "controllers", missing } as const
  return { status: "available", layout: { uid, gid } } as const
}

function unsupportedInfo(error: unknown) {
  if (error instanceof SyntaxError) return { status: "unsupported", reason: "invalid-info-json" } as const
  if (error instanceof PodmanUnavailable) return { status: "unsupported", reason: error.message } as const
  throw error
}

export async function readPodmanCapabilities(expected?: Layout | null) {
  try {
    await requireRootlessPodman()
    const uid = process.geteuid?.()
    const gid = process.getegid?.()
    if (!uid || !gid || uid !== process.getuid?.() || gid !== process.getgid?.()) {
      return { status: "unsupported", reason: "caller" } as const
    }
    return podmanCapabilities(JSON.parse(await local(["info", "--format", "json"])), { uid, gid }, expected)
  } catch (error) { return unsupportedInfo(error) }
}
