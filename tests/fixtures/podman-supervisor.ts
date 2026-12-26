import { expect } from "bun:test"
import { RuntimeUseGate } from "../../src/conversation/runtime-gate"
import { disposableSupervisor } from "../../scripts/standalone-disposable-supervisor"
import { readPodmanCapabilities, readRootlessWorkload } from "../../scripts/standalone-podman-discovery"
import { fixtureDirectory, observeRootlessPodmanContainment, verifyLimits, withOfflineImage } from "../standalone-podman-fixture"
import { fixture, health, turn } from "./standalone-idle"

type PodmanOutputReader = { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> }

async function readLine(reader: PodmanOutputReader, label: string, timeoutMs = 2500) {
  let output = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      (async () => {
        const decoder = new TextDecoder()
        while (!output.endsWith("\n")) {
          const chunk = await reader.read()
          if (chunk.done || !chunk.value || output.length + chunk.value.length > 256) throw new Error(`Missing ${label}`)
          output += decoder.decode(chunk.value)
        }
        return output
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for ${label}`))
          void reader.cancel().catch(() => {})
        }, timeoutMs)
      }),
    ])
  } finally { if (timer) clearTimeout(timer) }
}

type StorageProbe = (root: string, marker: string, run: (verify: () => Promise<void>) => Promise<void>) => Promise<void>

export async function observeOwnedExit(storage?: StorageProbe) {
  if (!!storage !== (process.env.ABOITEAU_PODMAN_STORAGE === "1")) throw new Error("Storage probe configuration mismatch")
  const host = await readPodmanCapabilities()
  if (host.status !== "available") throw new Error(`Rootless supervisor unqualified: ${host.reason}`)
  await using f = await fixture()
  const generation = String(f.handle.fence.generation)
  await withOfflineImage(async (executionID, imageDigest, create) => {
    const run = async (verify?: () => Promise<void>) => {
      const containerID = await create(generation)
      const inspect = () => readRootlessWorkload(executionID)
      expect(await inspect()).toMatchObject([{ containerID, executionID, generation, imageDigest, running: false }])
      expect(await readPodmanCapabilities(host.layout)).toEqual(host)
      // Only this creator has the private stdin pipe. No stop-by-ID or signal fallback.
      const child = Bun.spawn(["/usr/bin/podman", "--remote=false", "start", "--attach", "--interactive", containerID], {
        env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR },
        stdin: "pipe", stdout: "pipe", stderr: "inherit",
      })
      try {
        const reader = child.stdout.getReader()
        const decoder = new TextDecoder()
        let output = ""
        while (!output.endsWith("pids.max 64\n")) {
          const chunk = await reader.read()
          if (chunk.done || output.length > 1024) throw new Error("Missing disposable readiness")
          output += decoder.decode(chunk.value)
        }
        verifyLimits(executionID, output.slice(0, -1))
        await verify?.()
        // No descendant is created until the exact original limit readback passes.
        child.stdin.write(`spawn:${executionID}\n`)
        await child.stdin.flush()
        const descendant = /^descendant:([1-9][0-9]*):1\n$/.exec(await readLine(reader, "synthetic descendant confirmation"))
        if (!descendant || Number(descendant[1]) <= 1) throw new Error("Missing direct descendant in the private PID namespace")
        const containmentEmpty = await observeRootlessPodmanContainment(containerID)
        if (await containmentEmpty()) throw new Error("Podman cgroup unexpectedly empty while both members are live")
        const [running] = await inspect()
        if (!running || running.status !== "running") throw new Error("Missing running workload")
        const identity = { executionID, imageDigest, generation, containerID, startedAt: running.startedAt }
        let requests = 0
        const stop = disposableSupervisor(f.handle, {
          turn, conversationID: f.handle.scopeID, gate: new RuntimeUseGate(),
          current: () => true, quiescent: () => child.exitCode === null && requests === 0,
          workload: {
            disposable: true, identity, inspect,
            exited: (async () => {
              const code = await child.exited
              if (code !== 0) throw new Error("Attach failed")
              // Podman reporting PID 1 exited is insufficient: the original host
              // cgroup must independently be empty or removed before this resolves.
              const deadline = performance.now() + 2000
              while (performance.now() < deadline) {
                if (await containmentEmpty()) return
                await Bun.sleep(20)
              }
              throw new Error("Podman cgroup remained populated after creator exit")
            })(),
            async requestExit() {
              requests++
              child.stdin.write(`exit:${executionID}\n`)
              await child.stdin.flush()
              const ack = await readLine(reader, "exit acknowledgement")
              if (ack !== `accepted:${executionID}\n`) throw new Error("Wrong exit acknowledgement")
            },
          },
        })
        expect(await stop.stop()).toBe("exited")
        expect(requests).toBe(1)
        expect(await child.exited).toBe(0)
        expect(await inspect()).toEqual([{ ...identity, running: false, status: "exited", exitCode: 0 }])
        expect(await health(f.service.origin)).toBe("ok")
      } finally {
        child.stdin.end()
        await child.exited
      }
    }
    if (storage) await storage(fixtureDirectory(executionID), executionID, run)
    else await run()
  }, storage ? "storage" : "supervised")
}
