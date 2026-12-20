import { expect } from "bun:test"
import { RuntimeUseGate } from "../../src/conversation/runtime-gate"
import { disposableSupervisor } from "../../scripts/standalone-disposable-supervisor"
import { readPodmanCapabilities, readRootlessWorkload } from "../../scripts/standalone-podman-discovery"
import { verifyLimits, withOfflineImage } from "../standalone-podman-fixture"
import { fixture, health, turn } from "./standalone-idle"

export async function observeOwnedExit() {
  const host = await readPodmanCapabilities()
  if (host.status !== "available") throw new Error(`Rootless supervisor unqualified: ${host.reason}`)
  await using f = await fixture()
  const generation = String(f.handle.fence.generation)
  await withOfflineImage(async (executionID, imageDigest, create) => {
    const containerID = await create(generation)
    const inspect = () => readRootlessWorkload(executionID)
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
      verifyLimits(executionID, output.trim())
      const [running] = await inspect()
      if (!running || running.status !== "running") throw new Error("Missing running workload")
      const identity = { executionID, imageDigest, generation, containerID, startedAt: running.startedAt }
      let requests = 0
      const stop = disposableSupervisor(f.handle, {
        turn, conversationID: f.handle.scopeID, gate: new RuntimeUseGate(),
        current: () => true, quiescent: () => child.exitCode === null && requests === 0,
        workload: {
          disposable: true, identity, inspect,
          exited: child.exited.then(code => { if (code !== 0) throw new Error("Attach failed") }),
          async requestExit() {
            requests++
            child.stdin.write(`exit:${executionID}\n`)
            await child.stdin.flush()
            let ack = ""
            while (!ack.endsWith("\n")) {
              const chunk = await reader.read()
              if (chunk.done || ack.length > 128) throw new Error("Missing exit acknowledgement")
              ack += decoder.decode(chunk.value)
            }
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
  }, "supervised")
}
