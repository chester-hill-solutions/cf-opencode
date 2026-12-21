import { controllerPaths } from "../bench/hybrid/standalone/controller-paths"
import { randomUUID } from "node:crypto"
import { execFile as execFileCallback } from "node:child_process"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual, promisify } from "node:util"
import { readPodmanCapabilities, readRootlessPodman, requireRootlessPodman } from "../scripts/standalone-podman-discovery"
import { observeCheckContainment } from "../scripts/workspace-check-containment"

const execFile = promisify(execFileCallback)

async function podman(args: string[], timeout = 10_000) {
  const { stdout } = await execFile("/usr/bin/podman", ["--remote=false", ...args], {
    timeout,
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

/** Pin the running creator PID to its exact Podman cgroup before requesting exit. */
export async function observeRootlessPodmanContainment(containerID: string) {
  if (!/^[a-f0-9]{64}$/.test(containerID)) throw new Error("Invalid Podman containment identity")
  const output = await podman(["container", "inspect", "--format", "{{.State.Pid}}", containerID])
  if (!/^[1-9][0-9]*$/.test(output)) throw new Error("Podman containment PID unavailable")
  return observeCheckContainment(containerID, Number(output), "podman")
}

function requireFixture(probe: boolean | "supervised") {
  const enabled = probe === "supervised" ? process.env.ABOITEAU_PODMAN_SUPERVISOR :
    probe ? process.env.ABOITEAU_PODMAN_LIMITS : process.env.ABOITEAU_PODMAN_FIXTURE
  if (enabled !== "1") throw new Error("Hosted fixture disabled")
}

// Discovery remains stopped and inert. Only the separately gated offline probe is runnable.
export async function withOfflineImage(check: (executionID: string, digest: string,
  create: (generation: string) => Promise<string>) => Promise<void>, probe: boolean | "supervised" = false) {
  requireFixture(probe)
  await requireRootlessPodman()
  const executionID = randomUUID()
  const reference = `localhost/aboiteau-${executionID}:test`
  const temp = fixtureDirectory(executionID)
  await mkdir(temp, { mode: 0o700 })
  const containers: string[] = []
  let imported = false
  try {
    await writeFile(join(temp, "marker"), executionID, { mode: 0o644 })
    if (probe) {
      await execFile("go", ["build", "-trimpath", "-buildvcs=false", "-ldflags=-s -w", "-o", join(temp, "probe"),
        join(import.meta.dir, "fixtures/podman-limits.go")], {
        timeout: 60_000, killSignal: "SIGKILL", env: { PATH: process.env.PATH, HOME: process.env.HOME,
          CGO_ENABLED: "0", GO111MODULE: "off", GOPROXY: "off", GOTOOLCHAIN: "local" },
      })
    }
    const archive = join(temp, "offline.tar")
    await execFile("/usr/bin/tar", ["-C", temp, "-cf", archive, "marker", ...(probe ? ["probe"] : [])], { timeout: 5000 })
    await podman(["import", archive, reference])
    imported = true
    const digest = await podman(["image", "inspect", "--format", "{{.Digest}}", reference])
    if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new Error("No local image manifest digest")
    await check(executionID, digest, async generation => {
      const id = await podman(["create", "--pull=never", "--network=none",
        ...checkoutMount(probe === true, temp),
        "--label", `org.aboiteau.execution=${executionID}`,
        "--label", `org.aboiteau.generation=${generation}`,
        ...(probe ? [...limits, "--user=1001:1001", "--read-only", "--cap-drop=all", "--security-opt=no-new-privileges",
          "--cgroupns=private", "--pid=private", "--timeout=8", ...(probe === "supervised" ? ["--interactive", reference, "/probe", "supervised"] : [reference, "/probe"])] : [reference, "/never-start"])])
      if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Missing fixture ID")
      containers.push(id)
      return id
    })
  } finally {
    try {
      if (containers.length) await podman(["rm", ...(probe === true ? ["--force"] : []), ...containers])
      if (imported) await podman(["rmi", reference])
    } finally { await rm(temp, { recursive: true, force: true }) }
  }
}

function fixtureDirectory(executionID: string) {
  return join(tmpdir(), "aboiteau-podman-hosted-" + executionID)
}

function checkoutMount(limitsProbe: boolean, root: string) {
  if (!limitsProbe || process.env.ABOITEAU_PODMAN_STORAGE !== "1") return []
  const { workspaceRoot } = controllerPaths(root)
  return ["--userns=keep-id:uid=1001,gid=1001", "--env=CHECK_STORAGE=1",
    "--workdir", workspaceRoot, "--volume", `${workspaceRoot}:${workspaceRoot}:rw`]
}

const limits = ["--cpu-period=100000", "--cpu-quota=100000", "--memory=536870912", "--pids-limit=64"]
const expected = "cpu.max 100000 100000\nmemory.max 536870912\npids.max 64"

export function verifyLimits(executionID: string, output: string) {
  const [marker, ...lines] = output.split("\n")
  if (marker !== executionID) throw new Error("Podman limits: wrong offline fixture")
  const actual = lines.join("\n")
  if (actual !== expected) throw new Error(`Podman limits unqualified: ${JSON.stringify(actual)}`)
  return actual.replaceAll("\n", "; ")
}

// Attach can finish before Podman releases the runtime. Only observe the
// original container; a stopped process alone never proves cleanup.
export async function confirmProbeExit(id: string, inspect = podman) {
  const format = "{{.State.Status}}:{{.State.ExitCode}}:{{.State.StartedAt}}"
  let startedAt: string | undefined
  for (const delay of [0, 25, 50, 100, 200, 400]) {
    if (delay) await Bun.sleep(delay)
    const state = await inspect(["container", "inspect", "--format", format, id], 2000)
    const match = /^(stopped|exited):0:(.+)$/.exec(state)
    if (!match || (startedAt && startedAt !== match[2])) throw new Error(`Podman limit probe unexpected state: ${state}`)
    if (match[1] === "exited") {
      if (startedAt) console.log("Podman limit probe: observed stopped:0 then exited:0 on the same incarnation")
      return
    }
    startedAt = match[2]
  }
  throw new Error("Podman limit probe remained stopped:0 without exited:0")
}

// The probe lives in a separate image from the stopped discovery fixtures.
export async function observeLimits(storage?: (root: string, marker: string, run: () => Promise<void>) => Promise<void>) {
  if (!!storage !== (process.env.ABOITEAU_PODMAN_STORAGE === "1")) throw new Error("Storage probe configuration mismatch")
  if (process.env.ABOITEAU_PODMAN_LIMITS !== "1") throw new Error("Hosted limits probe disabled")
  const host = await readPodmanCapabilities()
  if (host.status !== "available") return host
  const { layout } = host
  let readback: string | undefined
  await withOfflineImage(async (executionID, imageDigest, create) => {
    const root = fixtureDirectory(executionID)
    async function run() {
      const id = await create("1")
      const inventory = await readRootlessPodman(executionID)
      if (!isDeepStrictEqual(inventory, [{ containerID: id, executionID, imageDigest, generation: "1" }])) {
        throw new Error("Podman limit fixture identity changed")
      }
      const current = await readPodmanCapabilities(layout)
      if (current.status !== "available") throw new Error(`Podman limit preflight changed: ${current.reason}`)
      if (storage) {
        const { workspaceRoot } = controllerPaths(root)
        const mounts = JSON.parse(await podman(["container", "inspect", "--format", "{{json .Mounts}}", id]))
        const [mount] = mounts
        if (mounts.length !== 1 || mount.Type !== "bind" || mount.Source !== workspaceRoot ||
          mount.Destination !== workspaceRoot || mount.RW !== true) throw new Error("Expected only the checkout mount")
      }
      const output = await podman(["start", "--attach", id])
      await confirmProbeExit(id)
      readback = verifyLimits(executionID, output)
    }
    if (storage) await storage(root, executionID, run)
    else await run()
  }, true)
  if (!readback) throw new Error("Podman limits unqualified: no readback")
  return { status: "observed" as const, readback }
}
