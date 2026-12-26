import { describe, expect, test } from "bun:test"
import {
  assertCleanupTarget, cleanupResourcesFromTarget, runCleanup, runWithGuaranteedCleanup,
  type CleanupAdapter, type CleanupResources,
} from "./cleanup"
import type { StagingTarget } from "./preflight"
import { FakeR2 } from "./test-fakes"

const target: StagingTarget = {
  url: "https://g1q-testrun-abc123.workers.dev",
  workerName: "g1q-testrun-abc123-worker",
  accountID: "staging-account-0001",
  d1DatabaseID: "staging-d1-0001",
  d1DatabaseName: "g1q-testrun-abc123-db",
  r2BucketName: "g1q-testrun-abc123-r2",
  runID: "g1q-testrun-abc123",
  durableObjectIDs: [],
}
const resources: CleanupResources = cleanupResourcesFromTarget(target, "g1q-testrun-abc123-container")

class TestCleanupAdapter implements CleanupAdapter {
  worker = true
  containers = ["app-1", "app-2"]
  d1 = true
  readonly r2 = new FakeR2()
  readonly calls: string[] = []
  removedSecrets = false
  failDeleteD1: string | undefined

  constructor() {
    this.r2.create(target.r2BucketName)
  }

  async deleteWorker(name: string): Promise<void> { this.calls.push(`worker:${name}`); this.worker = false }
  async deleteContainerApps(name: string): Promise<void> {
    this.calls.push(`containers:${name}`)
    this.containers = []
  }
  async listContainerApps(): Promise<string[]> { return [...this.containers] }
  async deleteD1(name: string): Promise<void> {
    this.calls.push(`d1:${name}`)
    if (this.failDeleteD1 === name) throw new Error("d1 delete failed")
    this.d1 = false
  }
  async deleteR2Bucket(name: string): Promise<void> { this.calls.push(`r2:${name}`); await this.r2.deleteBucket(name) }
  async workerExists(): Promise<boolean> { return this.worker }
  async d1Exists(): Promise<boolean> { return this.d1 }
  async r2Exists(name: string): Promise<boolean> { return this.r2.exists(name) }
  async removeLocalSecrets(): Promise<void> { this.calls.push("secrets"); this.removedSecrets = true }
}

describe("cleanup and absence verification", () => {
  test("deletes every staging resource and verifies absence", async () => {
    const adapter = new TestCleanupAdapter()
    const receipt = await runCleanup(adapter, target, resources)
    expect(receipt).toEqual({
      attempted: true,
      confirmed: true,
      workerAbsent: true,
      containerAppsAbsent: true,
      d1Absent: true,
      r2Absent: true,
    })
    expect(adapter.calls).toEqual([
      `worker:${target.workerName}`, `containers:g1q-testrun-abc123-container`,
      `d1:${target.d1DatabaseName}`, `r2:${target.r2BucketName}`, "secrets",
    ])
    expect(adapter.removedSecrets).toBe(true)
    expect(adapter.r2.deleted).toEqual([target.r2BucketName])
  })

  test("continues cleanup after a delete failure and leaves confirmation false", async () => {
    const adapter = new TestCleanupAdapter()
    adapter.failDeleteD1 = target.d1DatabaseName
    adapter.r2.failDelete = target.r2BucketName
    const receipt = await runCleanup(adapter, target, resources)
    expect(receipt.attempted).toBe(true)
    expect(receipt.confirmed).toBe(false)
    expect(receipt.workerAbsent).toBe(true)
    expect(receipt.containerAppsAbsent).toBe(true)
    expect(receipt.d1Absent).toBe(false)
    expect(receipt.r2Absent).toBe(false)
    expect(adapter.calls).toContain(`r2:${target.r2BucketName}`)
  })

  test("refuses production cleanup targets before deleting anything", async () => {
    const adapter = new TestCleanupAdapter()
    const production = { ...target, url: "https://cf-opencode.chester-hill-solutions.workers.dev" }
    const receipt = await runCleanup(adapter, production, resources)
    expect(receipt).toMatchObject({ attempted: false, confirmed: false })
    expect(adapter.calls).toEqual([])
    expect(() => assertCleanupTarget(production, resources)).toThrow()
  })

  test("runs cleanup when the qualification operation fails", async () => {
    const adapter = new TestCleanupAdapter()
    const result = await runWithGuaranteedCleanup(
      async () => { throw Object.assign(new Error("suite failure"), { code: "suite_failed" }) },
      () => runCleanup(adapter, target, resources),
    )
    expect(result.ok).toBe(false)
    expect(result.errorCode).toBe("suite_failed")
    expect(result.cleanup.confirmed).toBe(true)
    expect(adapter.calls).toContain(`worker:${target.workerName}`)
    expect(adapter.r2.exists(target.r2BucketName)).toBe(false)
  })

  test("turns a throwing cleanup into an unconfirmed receipt", async () => {
    const result = await runWithGuaranteedCleanup(
      async () => "ok",
      async () => { throw new Error("cleanup failed") },
    )
    expect(result.ok).toBe(true)
    expect(result.cleanup.attempted).toBe(true)
    expect(result.cleanup.confirmed).toBe(false)
  })
})
