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
  })
  if (stderr.trim()) throw new Error("Podman observation was incomplete")
  return stdout.trim()
}

export async function requireRootlessPodman() {
  if (process.platform !== "linux" || !process.getuid?.() || !process.geteuid?.() ||
    await local(["info", "--format", "{{.Host.Security.Rootless}}"]) !== "true") {
    throw new Error("Local rootless Podman unavailable")
  }
}

// Search by execution alone: filtering on generation or digest could hide a
// second claimant. Inspect by full ID, then check for inventory churn.
export const readRootlessPodman: PodmanInventory = async executionID => {
  z.uuid().lowercase().parse(executionID)
  await requireRootlessPodman()
  const list = () => local(["ps", "--all", "--no-trunc", "--filter", `label=${execution}=${executionID}`, "--format", "{{.ID}}"])
  const ids = await list()
  if (!ids) return []
  const id = singlePodmanID(ids)
  const data = await local(["container", "inspect", id])
  if (await list() !== id) throw new Error("Podman inventory changed")
  return podmanObservation(id, JSON.parse(data))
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
