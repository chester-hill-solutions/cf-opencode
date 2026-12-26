import { PreflightError, assertStagingGuard, type StagingGuardOptions, type StagingTarget } from "./preflight"
import type { CleanupReceipt } from "./receipt"

export interface CleanupAdapter {
  deleteWorker(workerName: string): Promise<void>
  deleteContainerApps(containerName: string): Promise<void>
  listContainerApps(containerName: string): Promise<string[]>
  deleteD1(databaseName: string): Promise<void>
  deleteR2Bucket(bucketName: string): Promise<void>
  workerExists(workerName: string): Promise<boolean>
  d1Exists(databaseName: string): Promise<boolean>
  r2Exists(bucketName: string): Promise<boolean>
  removeLocalSecrets?(): Promise<void>
}

export interface CleanupResources {
  workerName: string
  containerName: string
  d1DatabaseName: string
  r2BucketName: string
}

export function cleanupResourcesFromTarget(target: StagingTarget, containerName: string): CleanupResources {
  return {
    workerName: target.workerName,
    containerName,
    d1DatabaseName: target.d1DatabaseName,
    r2BucketName: target.r2BucketName,
  }
}

function unconfirmed(attempted: boolean): CleanupReceipt {
  return {
    attempted,
    confirmed: false,
    workerAbsent: false,
    containerAppsAbsent: false,
    d1Absent: false,
    r2Absent: false,
  }
}

async function safe(task: () => Promise<void>): Promise<void> {
  try {
    await task()
  } catch {
    // Cleanup continues through every resource; absence verification decides the result.
  }
}

async function exists(task: () => Promise<boolean>): Promise<boolean> {
  try {
    return await task()
  } catch {
    // Unknown existence is treated as present so absence is never falsely confirmed.
    return true
  }
}

async function absentList(task: () => Promise<string[]>): Promise<boolean> {
  try {
    return (await task()).length === 0
  } catch {
    return false
  }
}

/** Delete exact staging resources and verify absence. Refuses production targets before deletion. */
export async function runCleanup(
  adapter: CleanupAdapter,
  target: StagingTarget,
  resources: CleanupResources,
  options: StagingGuardOptions & { containerName?: string } = {},
): Promise<CleanupReceipt> {
  try {
    assertStagingGuard(target, options)
  } catch {
    return unconfirmed(false)
  }
  if (resources.workerName !== target.workerName || resources.r2BucketName !== target.r2BucketName ||
    resources.d1DatabaseName !== target.d1DatabaseName) {
    return unconfirmed(false)
  }
  await safe(() => adapter.deleteWorker(resources.workerName))
  await safe(() => adapter.deleteContainerApps(resources.containerName))
  await safe(() => adapter.deleteD1(resources.d1DatabaseName))
  await safe(() => adapter.deleteR2Bucket(resources.r2BucketName))
  if (adapter.removeLocalSecrets) await safe(() => adapter.removeLocalSecrets?.() ?? Promise.resolve())
  const workerAbsent = !(await exists(() => adapter.workerExists(resources.workerName)))
  const containerAppsAbsent = await absentList(() => adapter.listContainerApps(resources.containerName))
  const d1Absent = !(await exists(() => adapter.d1Exists(resources.d1DatabaseName)))
  const r2Absent = !(await exists(() => adapter.r2Exists(resources.r2BucketName)))
  const confirmed = workerAbsent && containerAppsAbsent && d1Absent && r2Absent
  return {
    attempted: true,
    confirmed,
    workerAbsent,
    containerAppsAbsent,
    d1Absent,
    r2Absent,
  }
}

function stableErrorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code
  }
  return "operation_failed"
}

export interface GuaranteedCleanupResult<T> {
  ok: boolean
  value?: T
  errorCode?: string
  cleanup: CleanupReceipt
}

/** Run an operation and always attempt cleanup, including when the operation throws. */
export async function runWithGuaranteedCleanup<T>(
  operation: () => Promise<T>,
  cleanup: () => Promise<CleanupReceipt>,
): Promise<GuaranteedCleanupResult<T>> {
  let value: T | undefined
  let ok = true
  let errorCode: string | undefined
  try {
    value = await operation()
  } catch (error) {
    ok = false
    errorCode = stableErrorCode(error)
  }
  let receipt: CleanupReceipt
  try {
    receipt = await cleanup()
  } catch {
    receipt = unconfirmed(true)
  }
  return {
    ok,
    ...(ok ? { value: value as T } : {}),
    ...(errorCode ? { errorCode } : {}),
    cleanup: receipt,
  }
}

/** Throw if a cleanup target would touch production resources; used by CLIs before deletion. */
export function assertCleanupTarget(target: StagingTarget, resources: CleanupResources, options: StagingGuardOptions = {}): void {
  assertStagingGuard(target, options)
  if (resources.workerName !== target.workerName || resources.r2BucketName !== target.r2BucketName ||
    resources.d1DatabaseName !== target.d1DatabaseName) {
    throw new PreflightError("invalid_target")
  }
}
