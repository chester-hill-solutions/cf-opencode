import { randomUUID } from "node:crypto"
import { execFile as execFileCallback } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { requireRootlessPodman } from "../scripts/standalone-podman-discovery"

const execFile = promisify(execFileCallback)

async function podman(args: string[]) {
  const { stdout } = await execFile("/usr/bin/podman", ["--remote=false", ...args], {
    timeout: 10_000,
    killSignal: "SIGKILL",
    maxBuffer: 256 * 1024,
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: process.env.HOME,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    },
  })
  return stdout.trim()
}

// Disposable CI only. Import a single inert file, then create stopped
// containers. No registry, runnable payload, start or host setup.
export async function withOfflineImage(check: (executionID: string, digest: string,
  create: (generation: string) => Promise<string>) => Promise<void>) {
  if (process.env.ABOITEAU_PODMAN_FIXTURE !== "1") throw new Error("Hosted fixture disabled")
  await requireRootlessPodman()
  const executionID = randomUUID()
  const reference = `localhost/aboiteau-${executionID}:test`
  const temp = await mkdtemp(join(tmpdir(), "aboiteau-podman-hosted-"))
  const containers: string[] = []
  let imported = false
  try {
    await writeFile(join(temp, "marker"), executionID)
    const archive = join(temp, "offline.tar")
    await execFile("/usr/bin/tar", ["-C", temp, "-cf", archive, "marker"])
    await podman(["import", archive, reference])
    imported = true
    const digest = await podman(["image", "inspect", "--format", "{{.Digest}}", reference])
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("No local image manifest digest")
    await check(executionID, digest, async generation => {
      const id = await podman(["create", "--pull=never", "--network=none",
        "--label", `org.aboiteau.execution=${executionID}`,
        "--label", `org.aboiteau.generation=${generation}`, reference, "/never-start"])
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Missing fixture ID")
      containers.push(id)
      return id
    })
  } finally {
    try {
      if (containers.length) await podman(["rm", ...containers])
      if (imported) await podman(["rmi", reference])
    } finally { await rm(temp, { recursive: true, force: true }) }
  }
}
