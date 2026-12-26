import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import {
  openStandaloneWorkspaceLedger,
  provisionStandaloneWorkspaceLedger,
  setStandaloneLedgerBarrierHooksForTests,
  StandaloneLedgerCommitUncertainError,
} from '../../../../../scripts/standalone-workspace-ledger'

type Pair = Record<string, string>
type Ledger = Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>>

const engine = 'ledger-eio'
if (process.pid !== 1 || process.cwd() !== '/work' || Bun.version !== '1.4.5') throw new Error('Guest only')
const match = /\boracle=(ledger-eio),(seed|precommit|read-precommit|barrier|read-barrier|fresh|read-fresh),([a-f0-9]{32})\b/.exec(readFileSync('/proc/cmdline', 'utf8'))
if (!match) throw new Error('Missing ledger EIO oracle')
const [, profile, phase, token] = match
if (profile !== engine) throw new Error('Wrong ledger EIO profile')

const disk = '/dev/vda'
const mapperName = 'port-eio'
const mapperPath = `/dev/mapper/${mapperName}`
const root = '/data/state'
const baseline: Pair = { 'receipt/op-1': 'receipt-1', 'wake/op-1': 'wake-1' }
const barrierPair: Pair = { 'receipt/op-3': 'receipt-3', 'wake/op-3': 'wake-3' }

function report(kind: string, payload: Record<string, unknown>): never {
  writeSync(1, `${kind} ${engine} ${token} ${JSON.stringify(payload)}\n`)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  throw new Error('Interrupted observer')
}

function errorCode(value: unknown): string | null {
  return typeof value === 'object' && value !== null && 'code' in value && typeof value.code === 'string' ? value.code : null
}

function errorMessage(value: unknown): string | null {
  return value instanceof Error ? value.message : null
}

function cause(value: unknown): unknown {
  if (!(value instanceof Error) || !('cause' in value)) return undefined
  return (value as Error & { cause?: unknown }).cause
}

function causeMessage(value: unknown): string | null {
  const inner = cause(value)
  return inner instanceof Error ? inner.message : null
}

function causeCode(value: unknown): string | null {
  return errorCode(cause(value))
}

function run(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed (${result.status}): ${result.stderr}`)
  }
  return result.stdout.trim()
}

function sectors(): number {
  const raw = readFileSync('/sys/class/block/vda/size', 'utf8').trim()
  if (!/^[1-9][0-9]*$/.test(raw)) throw new Error('Invalid vda sector count')
  const count = Number(raw)
  if (!Number.isSafeInteger(count)) throw new Error('Invalid vda sector count')
  return count
}

function dmsetup(args: string[]): string {
  return run('/usr/sbin/dmsetup', args)
}

// Fresh boot: map the whole fresh ext4 disk through a healthy linear device and mount it.
function prepareMachine(): void {
  const length = sectors()
  dmsetup(['create', mapperName, '--noudevsync', '--noudevrules', '--addnodeoncreate',
    '--table', `0 ${length} linear ${disk} 0`])
  const device = existsSync(mapperPath) ? mapperPath : '/dev/dm-0'
  if (!existsSync(device)) throw new Error('Missing device-mapper node')
  const mounted = spawnSync('/bin/mount', ['-t', 'ext4', device, '/data'], { encoding: 'utf8' })
  if (mounted.error) throw mounted.error
  if (mounted.status !== 0) throw new Error(`Mount failed (${mounted.status}): ${mounted.stderr}`)
}

// Stage an inactive dm-flakey table whose writes fail with kernel EIO in every interval.
function loadErrorTable(): void {
  const length = sectors()
  dmsetup(['reload', mapperName, '--noudevsync', '--noudevrules',
    '--table', `0 ${length} flakey ${disk} 0 0 1 1 error_writes`])
}

// Switch the active table. --nolockfs --noflush keeps dirty metadata and page-cache state
// pending until the caller's next fsync, which then receives the kernel EIO.
function activateErrorTable(): void {
  dmsetup(['suspend', mapperName, '--noudevsync', '--noudevrules', '--nolockfs', '--noflush'])
  dmsetup(['resume', mapperName, '--noudevsync', '--noudevrules'])
}

async function snapshot(ledger: Ledger): Promise<Record<string, unknown>> {
  return ledger.transaction(async transaction => {
    const rows = await transaction.list()
    return Object.fromEntries([...rows.entries()].sort(([left], [right]) => left.localeCompare(right)))
  })
}

function completeGroup(state: Record<string, unknown>, pair: Pair): Pair {
  return Object.entries(pair).every(([key, value]) => state[key] === value) ? { ...pair } : {}
}

async function replayPairs(ledger: Ledger, pairs: Pair): Promise<Record<string, unknown>> {
  if (Object.keys(pairs).length === 0) return {}
  return ledger.transaction(async transaction => {
    const values: Record<string, unknown> = {}
    for (const [key, expected] of Object.entries(pairs)) {
      const current = await transaction.get(key)
      if (!isDeepStrictEqual(current, expected)) throw new Error('Unexpected replay source')
      await transaction.put(key, current)
      values[key] = await transaction.get(key)
    }
    return values
  })
}

async function seed() {
  prepareMachine()
  mkdirSync(root, { mode: 0o700 })
  await provisionStandaloneWorkspaceLedger(root)
  const ledger = await openStandaloneWorkspaceLedger(root)
  const ack = await ledger.transaction(async transaction => {
    await transaction.put('receipt/op-1', 'receipt-1')
    await transaction.put('wake/op-1', 'wake-1')
    return { operation: 'op-1', receipt: 'receipt-1', wake: 'wake-1' }
  })
  report('ACK', ack)
}

async function precommit() {
  prepareMachine()
  const ledger = await openStandaloneWorkspaceLedger(root)
  const before = await snapshot(ledger)
  if (!isDeepStrictEqual(before, baseline)) throw new Error('Seed baseline missing before EIO fault')
  loadErrorTable()
  activateErrorTable()

  let firstCallbackRan = false
  let secondCallbackRan = false
  const attempt = async (mark: () => void): Promise<{ committed?: Record<string, string>; error?: unknown }> => {
    try {
      const committed = await ledger.transaction(async transaction => {
        mark()
        await transaction.put('receipt/op-2', 'receipt-2')
        await transaction.put('wake/op-2', 'wake-2')
        return { operation: 'op-2', receipt: 'receipt-2', wake: 'wake-2' }
      })
      return { committed }
    } catch (error) {
      return { error }
    }
  }
  const first = await attempt(() => { firstCallbackRan = true })
  if (first.committed) report('ACK', first.committed)
  const second = await attempt(() => { secondCallbackRan = true })
  if (second.committed) report('ACK', second.committed)
  report('FAULT', {
    operation: 'op-2',
    acknowledged: false,
    firstCallbackRan,
    secondCallbackRan,
    errorCode: errorCode(first.error),
    errorMessage: errorMessage(first.error),
    repeatErrorCode: errorCode(second.error),
    repeatMessage: errorMessage(second.error),
  })
}

async function readPrecommit() {
  prepareMachine()
  const ledger = await openStandaloneWorkspaceLedger(root)
  const state = await snapshot(ledger)
  const replay = await replayPairs(ledger, completeGroup(state, baseline))
  const stateAfter = await snapshot(ledger)
  report('READ', { operation: 'read-precommit', state, replay, stateAfter })
}

async function barrier() {
  prepareMachine()
  const ledger = await openStandaloneWorkspaceLedger(root)
  const before = await snapshot(ledger)
  if (!isDeepStrictEqual(before, baseline)) throw new Error('Seed baseline missing before barrier EIO fault')
  loadErrorTable()

  let signalStarted: (() => void) | undefined
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  let releaseGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  let hookSwitched = false
  let firstCallbackRuns = 0
  let queuedRan = false
  let laterRan = false
  setStandaloneLedgerBarrierHooksForTests({
    beforeDirectorySync(context) {
      if (context.phase !== 'transaction' || hookSwitched) return
      // Isolate the post-COMMIT directory fsync. The hook only switches the dm table;
      // the EIO raised by fsyncSync is produced by the kernel block layer.
      activateErrorTable()
      hookSwitched = true
    },
  })
  const first = ledger.transaction(async transaction => {
    firstCallbackRuns++
    await transaction.put('receipt/op-3', 'receipt-3')
    await transaction.put('wake/op-3', 'wake-3')
    signalStarted?.()
    await gate
    return { operation: 'op-3', receipt: 'receipt-3', wake: 'wake-3' }
  })
  const firstOutcome = first.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
  await started
  const queued = ledger.transaction(async transaction => {
    queuedRan = true
    await transaction.put('queued', 'must-not-exist')
    return null
  })
  const queuedOutcome = queued.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
  releaseGate?.()
  const firstDone = await firstOutcome
  if (firstDone.error === undefined && firstDone.value !== undefined) report('ACK', firstDone.value)
  const queuedDone = await queuedOutcome
  const later = ledger.transaction(async transaction => {
    laterRan = true
    await transaction.put('later', 'must-not-exist')
    return null
  })
  const laterDone = await later.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
  setStandaloneLedgerBarrierHooksForTests(undefined)
  const firstError = firstDone.error
  const queuedError = queuedDone.error
  const laterError = laterDone.error
  report('POISON', {
    operation: 'op-3',
    acknowledged: false,
    typedError: firstError instanceof StandaloneLedgerCommitUncertainError,
    errorName: firstError instanceof Error ? firstError.name : null,
    errorCode: errorCode(firstError),
    errorMessage: errorMessage(firstError),
    causeCode: causeCode(firstError),
    causeMessage: causeMessage(firstError),
    queuedTypedError: queuedError instanceof StandaloneLedgerCommitUncertainError,
    queuedCode: errorCode(queuedError),
    queuedMessage: errorMessage(queuedError),
    queuedCauseCode: causeCode(queuedError),
    queuedRan,
    laterTypedError: laterError instanceof StandaloneLedgerCommitUncertainError,
    laterCode: errorCode(laterError),
    laterMessage: errorMessage(laterError),
    laterCauseCode: causeCode(laterError),
    laterRan,
    firstCallbackRuns,
    hookSwitched,
  })
}

async function readBarrier() {
  prepareMachine()
  const ledger = await openStandaloneWorkspaceLedger(root)
  const state = await snapshot(ledger)
  const pairs = { ...completeGroup(state, baseline), ...completeGroup(state, barrierPair) }
  const replay = await replayPairs(ledger, pairs)
  const stateAfter = await snapshot(ledger)
  report('READ', { operation: 'read-barrier', state, replay, stateAfter })
}

// A fresh operation after reopening must survive its own reset. Preserve
// whichever complete state the outside observer saw for the uncertain pair.
async function fresh() {
  prepareMachine()
  const ledger = await openStandaloneWorkspaceLedger(root)
  if (phase === 'read-fresh') report('READ', { operation: phase, state: await snapshot(ledger) })
  const before = await snapshot(ledger)
  if (!isDeepStrictEqual(before, baseline) && !isDeepStrictEqual(before, { ...baseline, ...barrierPair })) {
    throw new Error('Unexpected ledger contents before fresh write')
  }
  const pair = { 'receipt/op-4': 'receipt-4', 'wake/op-4': 'wake-4' }
  await ledger.transaction(async transaction => {
    for (const [key, value] of Object.entries(pair)) await transaction.put(key, value)
  })
  report('ACK', { operation: 'op-4', before, pair })
}

if (phase === 'seed') await seed()
else if (phase === 'precommit') await precommit()
else if (phase === 'read-precommit') await readPrecommit()
else if (phase === 'barrier') await barrier()
else if (phase === 'read-barrier') await readBarrier()
else if (phase === 'fresh' || phase === 'read-fresh') await fresh()
else throw new Error('Unknown ledger EIO phase')
