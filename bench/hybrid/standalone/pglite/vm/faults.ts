import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statfsSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import {
  openStandaloneWorkspaceLedger,
  provisionStandaloneWorkspaceLedger,
  setStandaloneLedgerBarrierHooksForTests,
  StandaloneLedgerCommitUncertainError,
} from '../../../../../scripts/standalone-workspace-ledger'

type Pair = Record<string, string>
type Ledger = Awaited<ReturnType<typeof openStandaloneWorkspaceLedger>>

const engine = 'ledger-faults'
if (process.pid !== 1 || process.cwd() !== '/work' || Bun.version !== '1.4.5') throw new Error('Guest only')
const match = /\boracle=(ledger-faults),(seed|enospc|read-enospc|kill|read-kill|poison|read-poison),([a-f0-9]{32})\b/.exec(readFileSync('/proc/cmdline', 'utf8'))
if (!match) throw new Error('Missing ledger fault oracle')
const [, profile, phase, token] = match
if (profile !== engine) throw new Error('Wrong ledger fault profile')

const root = '/data/state'
const pad = '/data/pad'
const baseline: Pair = { 'receipt/op-1': 'receipt-1', 'wake/op-1': 'wake-1' }
const killPair: Pair = { 'receipt/op-3': 'receipt-3', 'wake/op-3': 'wake-3' }
const poisonPair: Pair = { 'receipt/op-4': 'receipt-4', 'wake/op-4': 'wake-4' }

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

function causeMessage(value: unknown): string | null {
  if (!(value instanceof Error) || !('cause' in value)) return null
  const cause = (value as Error & { cause?: unknown }).cause
  return cause instanceof Error ? cause.message : null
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

function writeUntilFull(fd: number, block: Buffer, limit: number): NodeJS.ErrnoException | undefined {
  for (let index = 0; index < limit; index++) {
    try {
      writeSync(fd, block)
      fsyncSync(fd)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOSPC') throw error
      return error as NodeJS.ErrnoException
    }
  }
  return undefined
}

function fill(): { code: string; freeBlocks: number } {
  const fd = openSync(pad, 'wx', 0o600)
  try {
    writeUntilFull(fd, Buffer.alloc(256 * 1024, 1), 1024)
    const failure = writeUntilFull(fd, Buffer.alloc(4096, 2), 8192)
    if (!failure) throw new Error('Did not reach filesystem capacity')
    return { code: failure.code ?? 'ENOSPC', freeBlocks: Number(statfsSync('/data').bavail) }
  } finally {
    closeSync(fd)
  }
}

async function seed() {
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

async function enospc() {
  const ledger = await openStandaloneWorkspaceLedger(root)
  const before = await snapshot(ledger)
  if (!isDeepStrictEqual(before, baseline)) throw new Error('Seed baseline missing before capacity fault')
  const fillResult = fill()
  const attempt = () => ledger.transaction(async transaction => {
    await transaction.put('receipt/op-2', 'receipt-2')
    await transaction.put('wake/op-2', 'wake-2')
    return { operation: 'op-2', receipt: 'receipt-2', wake: 'wake-2' }
  })
  let firstError: unknown
  try {
    const committed = await attempt()
    report('ACK', committed)
  } catch (error) {
    firstError = error
  }
  let repeatError: unknown
  try {
    const committed = await attempt()
    report('ACK', committed)
  } catch (error) {
    repeatError = error
  }
  report('FAULT', {
    operation: 'op-2',
    acknowledged: false,
    fillError: fillResult.code,
    freeBlocks: fillResult.freeBlocks,
    errorCode: errorCode(firstError),
    errorMessage: errorMessage(firstError),
    repeatErrorCode: errorCode(repeatError),
  })
}

async function readEnospc() {
  unlinkSync(pad)
  const ledger = await openStandaloneWorkspaceLedger(root)
  const state = await snapshot(ledger)
  const replay = await replayPairs(ledger, completeGroup(state, baseline))
  const stateAfter = await snapshot(ledger)
  report('READ', { operation: 'read-enospc', state, replay, stateAfter })
}

async function kill() {
  const ledger = await openStandaloneWorkspaceLedger(root)
  let triggered = false
  setStandaloneLedgerBarrierHooksForTests({
    beforeDirectorySync(context) {
      if (context.phase !== 'transaction' || triggered) return
      triggered = true
      report('PENDING', { operation: 'op-3', acknowledged: false })
    },
  })
  const committed = await ledger.transaction(async transaction => {
    await transaction.put('receipt/op-3', 'receipt-3')
    await transaction.put('wake/op-3', 'wake-3')
    return { operation: 'op-3', receipt: 'receipt-3', wake: 'wake-3' }
  })
  setStandaloneLedgerBarrierHooksForTests(undefined)
  report('ACK', committed)
}

async function readKill() {
  const ledger = await openStandaloneWorkspaceLedger(root)
  const state = await snapshot(ledger)
  const pairs = { ...completeGroup(state, baseline), ...completeGroup(state, killPair) }
  const replay = await replayPairs(ledger, pairs)
  const stateAfter = await snapshot(ledger)
  report('READ', { operation: 'read-kill', state, replay, stateAfter })
}

async function poison() {
  const probe = await openStandaloneWorkspaceLedger(root)
  await probe.close()
  let closedReuseRan = false
  let closedReuseError: unknown
  try {
    await probe.transaction(async transaction => {
      closedReuseRan = true
      await transaction.put('closed-reuse', true)
    })
  } catch (error) {
    closedReuseError = error
  }

  const ledger = await openStandaloneWorkspaceLedger(root)
  let signalStarted: (() => void) | undefined
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  let releaseGate: (() => void) | undefined
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  let triggered = false
  let queuedRan = false
  let laterRan = false
  setStandaloneLedgerBarrierHooksForTests({
    beforeDirectoryOpen(context) {
      if (context.phase !== 'transaction' || triggered) return
      triggered = true
      chmodSync(root, 0o701)
    },
  })
  const first = ledger.transaction(async transaction => {
    await transaction.put('receipt/op-4', 'receipt-4')
    await transaction.put('wake/op-4', 'wake-4')
    signalStarted?.()
    await gate
    return { operation: 'op-4', receipt: 'receipt-4', wake: 'wake-4' }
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
  const queuedDone = await queuedOutcome
  const later = ledger.transaction(async transaction => {
    laterRan = true
    await transaction.put('later', 'must-not-exist')
    return null
  })
  const laterDone = await later.then(value => ({ value, error: undefined }), error => ({ value: undefined, error }))
  setStandaloneLedgerBarrierHooksForTests(undefined)
  chmodSync(root, 0o700)
  await ledger.close()
  const firstError = firstDone.error
  const queuedError = queuedDone.error
  const laterError = laterDone.error
  report('POISON', {
    operation: 'op-4',
    acknowledged: false,
    typedError: firstError instanceof StandaloneLedgerCommitUncertainError,
    errorName: firstError instanceof Error ? firstError.name : null,
    errorCode: errorCode(firstError),
    errorMessage: errorMessage(firstError),
    causeMessage: causeMessage(firstError),
    queuedTypedError: queuedError instanceof StandaloneLedgerCommitUncertainError,
    queuedCode: errorCode(queuedError),
    queuedMessage: errorMessage(queuedError),
    queuedRan,
    laterTypedError: laterError instanceof StandaloneLedgerCommitUncertainError,
    laterCode: errorCode(laterError),
    laterMessage: errorMessage(laterError),
    laterRan,
    closedReuseRejected: !closedReuseRan && closedReuseError instanceof Error,
    closedReuseRan,
    closedReuseMessage: errorMessage(closedReuseError),
  })
}

async function readPoison() {
  const ledger = await openStandaloneWorkspaceLedger(root)
  const state = await snapshot(ledger)
  const pairs = {
    ...completeGroup(state, baseline),
    ...completeGroup(state, killPair),
    ...completeGroup(state, poisonPair),
  }
  const replay = await replayPairs(ledger, pairs)
  const stateAfter = await snapshot(ledger)
  report('READ', { operation: 'read-poison', state, replay, stateAfter })
}

if (phase === 'seed') await seed()
else if (phase === 'enospc') await enospc()
else if (phase === 'read-enospc') await readEnospc()
else if (phase === 'kill') await kill()
else if (phase === 'read-kill') await readKill()
else if (phase === 'poison') await poison()
else if (phase === 'read-poison') await readPoison()
else throw new Error('Unknown ledger fault phase')
