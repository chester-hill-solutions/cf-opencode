import type { ConversationSourceCheckpoint } from "../conversation/source-checkpoint"
import type { Env } from "../env"
import { parseWorkspaceRepositoryReceipt } from "../workspace-repository"
import { recoveryContext, type RecoveryRequest } from "./repository-admission"
import { denied } from "./repository-broker-authority"
import { parsePin, pinKey, readWork, type Reader, type Source } from "./repository-result-proof"
import {
  describeRepositorySource, type RepositorySourceBinding, type RepositorySourceEvidence,
  type RepositorySourceSnapshot, type RetainedSource,
} from "./repository-source-snapshot"

export type CaptureRequest = RecoveryRequest & {
  assignment: string
  patch: Uint8Array<ArrayBuffer>
  sha256: string
}
type Archive = Pick<ConversationSourceCheckpoint, "retain" | "readRetained" | "discardRetained">
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const sourceKey = (binding: RepositorySourceBinding) => "repository-source:v1:" + binding.approvalSHA256

function context(env: Env, ctx: DurableObjectState, request: RecoveryRequest) {
  return recoveryContext({
    env, storageFor: key => {
      if (!env.CONVERSATION.idFromName(key).equals(ctx.id)) throw denied()
      return ctx.storage
    },
  }, request)
}

async function sourceBinding(storage: Reader, source: Source): Promise<RepositorySourceBinding> {
  const [work, saved] = await Promise.all([readWork(storage, source), storage.get(pinKey)])
  if (!work.session.stop) throw denied()
  const { approvalSHA256, assignment, bindingSHA256, criteria } = parsePin(work.identity, saved)
  const { objectiveID, turnID, objectiveRevision } = source.approval
  const binding = parseWorkspaceRepositoryReceipt(work.binding)
  return { approvalSHA256, assignment, bindingSHA256, criteria, objectiveID, objectiveRevision, turnID, binding }
}

async function readOriginal(archive: Archive, binding: RepositorySourceBinding, saved: RetainedSource) {
  const { blob, snapshot } = saved
  if (blob.bindingID !== binding.binding.bindingID) throw denied()
  const patch = await archive.readRetained(blob)
  const expected = await describeRepositorySource(binding, patch, blob.sha256)
  if (!same(snapshot, expected)) throw denied()
  return { patch, snapshot: expected }
}

async function storeFirst(
  storage: DurableObjectStorage, source: Source, binding: RepositorySourceBinding, candidate: RetainedSource,
) {
  return storage.transaction(async txn => {
    const current = await sourceBinding(txn, source)
    if (!same(current, binding)) throw denied()
    const key = sourceKey(current)
    const prior = await txn.get<RetainedSource>(key)
    if (prior) return prior
    await txn.put(key, candidate)
    return candidate
  })
}

/** Retain exactly one encrypted capture. Never remove a possibly committed object
 * after a lost transaction acknowledgement or an inconclusive storage read. */
async function retain(
  ctx: DurableObjectState, archive: Archive, source: Awaited<ReturnType<typeof context>>,
  input: { binding: RepositorySourceBinding; snapshot: RepositorySourceSnapshot; patch: Uint8Array<ArrayBuffer> },
) {
  const { binding, patch, snapshot } = input
  const blob = await archive.retain(binding.binding, patch)
  try {
    if (await source.confirm() !== binding.objectiveRevision) throw denied()
    return await storeFirst(ctx.storage, source, binding, { snapshot, blob })
  } finally {
    const current = await ctx.storage.get<RetainedSource>(sourceKey(binding))
    if (current?.blob.key !== blob.key) await archive.discardRetained(blob.key)
  }
}

export async function captureRepositorySource(
  env: Env, ctx: DurableObjectState, archive: Archive, request: CaptureRequest,
): Promise<RepositorySourceSnapshot> {
  const source = await context(env, ctx, request)
  const binding = await sourceBinding(ctx.storage, source)
  if (binding.assignment !== request.assignment || binding.objectiveRevision !== source.record.current.revision) throw denied()
  const [snapshot, existing] = await Promise.all([
    describeRepositorySource(binding, request.patch, request.sha256),
    ctx.storage.get<RetainedSource>(sourceKey(binding)),
  ])
  const saved = existing ?? await retain(ctx, archive, source, { binding, snapshot, patch: request.patch })
  if (!same(saved.snapshot, snapshot)) throw denied()
  await readOriginal(archive, binding, saved)
  if (!same(binding, await sourceBinding(ctx.storage, source))) throw denied()
  if (await source.confirm() !== binding.objectiveRevision) throw denied()
  return snapshot
}

export async function recoverRepositorySource(
  env: Env, ctx: DurableObjectState, archive: Archive, request: RecoveryRequest,
): Promise<RepositorySourceEvidence> {
  const source = await context(env, ctx, request)
  const binding = await sourceBinding(source.storage, source)
  const saved = await source.storage.get<RetainedSource>(sourceKey(binding))
  if (!saved) throw denied()
  const original = await readOriginal(archive, binding, saved)
  if (!same(binding, await sourceBinding(source.storage, source))) throw denied()
  return { ...original, binding: binding.binding, historical: binding.objectiveRevision !== await source.confirm() }
}
