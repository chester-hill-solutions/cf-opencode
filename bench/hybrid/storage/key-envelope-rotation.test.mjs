import { afterAll, expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import {
  decryptStoredArchiveRecord, verifyKeyLineage,
} from "./key-envelope.mjs"
import {
  KEY_FIXTURE_IDS, KEY_FIXTURE_SCOPE, KEY_FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS,
} from "./key-envelope-fixture.mjs"
import {
  FixtureInterruptionError, initializeKeyLineageStore, openArchiveStore, openKeyLineageStore,
  resumeArchiveRewrap, retireKeyLineage, rotateKeyLineage,
} from "./key-envelope-store.mjs"
import { cleanupRoots, createEnvelopeStack, createSealedArchiveRecord } from "./key-envelope-test-helpers.mjs"

const enc = new TextEncoder()
const dec = new TextDecoder()
const roots = []
const scope = KEY_FIXTURE_SCOPE
const now = KEY_FIXTURE_TIMES.now

afterAll(async () => { await cleanupRoots(roots) })

async function setupStoredStack(prefix, options = {}) {
  const stack = await createEnvelopeStack(roots, { prefix })
  const lineageStore = await openKeyLineageStore(stack.lineageRoot)
  await initializeKeyLineageStore({
    store: lineageStore, records: stack.lineage.records, trustAnchors: stack.trustAnchors,
    expected: scope, now,
  })
  const archiveStore = await openArchiveStore(stack.archiveRoot)
  const plaintext = options.plaintext ?? enc.encode("stored synthetic archive payload")
  const sealed = await createSealedArchiveRecord(stack, { plaintext })
  await archiveStore.putActive(sealed.record)
  return { stack, lineageStore, archiveStore, sealed, plaintext, initial: lineageStore.read() }
}

async function decryptRecord(stack, lineageLog, record) {
  return decryptStoredArchiveRecord({
    record, lineage: lineageLog, trustAnchors: stack.trustAnchors, expected: scope, now,
    unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
  })
}

test("T4 concurrent readers and competing rotators serialize one revision with no torn reads or lost updates", async () => {
  const { stack, lineageStore, sealed, plaintext, initial } = await setupStoredStack("ke-t4-")
  const snapshots = []
  const plaintexts = []
  let rotating = true
  const reader = (async () => {
    while (rotating) {
      const snapshot = lineageStore.read()
      if (snapshot) {
        const verified = await verifyKeyLineage(snapshot.log, {
          trustAnchors: stack.trustAnchors, expected: scope, now,
        })
        snapshots.push(verified)
        const result = await decryptRecord(stack, snapshot.log, sealed.record)
        plaintexts.push(result.plaintext)
      }
      await new Promise(resolve => setTimeout(resolve, 1))
    }
  })()
  const rotated = await rotateKeyLineage({
    store: lineageStore, authority: stack.authority, expectedDigest: initial.digest,
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: stack.trustAnchors, expected: scope, now,
  })
  rotating = false
  await reader
  expect(rotated.changed).toBe(true)
  expect(rotated.alreadyApplied).toBe(false)
  expect(snapshots.length).toBeGreaterThan(0)
  expect(plaintexts.length).toBe(snapshots.length)
  for (const snapshot of snapshots) {
    expect(["archive-key-synthetic-a", "archive-key-synthetic-b"]).toContain(snapshot.activeKeyID)
    expect(snapshot.chain.length).toBeGreaterThanOrEqual(1)
    expect(snapshot.chain.every(entry => entry.revision === snapshot.chain.indexOf(entry) + 1)).toBe(true)
  }
  for (const bytes of plaintexts) expect(bytes).toEqual(plaintext)
  const afterRotation = await lineageStore.readVerified({
    trustAnchors: stack.trustAnchors, expected: scope, now,
  })
  expect(afterRotation.activeKeyID).toBe(KEY_FIXTURE_IDS.keyB)
  expect(afterRotation.chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyA)?.state).toBe("rotated")
  expect((await decryptRecord(stack, afterRotation.log, sealed.record)).plaintext).toEqual(plaintext)

  const { stack: raceStack, lineageStore: raceStore, initial: raceInitial } = await setupStoredStack("ke-t4-race-")
  const raceSnapshots = []
  let reading = true
  const raceReader = (async () => {
    while (reading) {
      const snapshot = raceStore.read()
      if (snapshot) {
        const verified = await verifyKeyLineage(snapshot.log, {
          trustAnchors: raceStack.trustAnchors, expected: scope, now,
        })
        raceSnapshots.push(verified)
      }
      await new Promise(resolve => setTimeout(resolve, 1))
    }
  })()
  const [first, second] = await Promise.allSettled([
    rotateKeyLineage({
      store: raceStore, authority: raceStack.authority, expectedDigest: raceInitial.digest,
      newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
      trustAnchors: raceStack.trustAnchors, expected: scope, now,
    }),
    rotateKeyLineage({
      store: raceStore, authority: raceStack.authority, expectedDigest: raceInitial.digest,
      newKeyID: KEY_FIXTURE_IDS.keyC, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
      trustAnchors: raceStack.trustAnchors, expected: scope, now,
    }),
  ])
  reading = false
  await raceReader
  const outcomes = [first, second]
  expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(1)
  const rejected = outcomes.find(item => item.status === "rejected")
  expect(rejected.reason.message).toMatch(/stale key lineage revision/)
  const winner = outcomes.find(item => item.status === "fulfilled").value
  const winnerKeyID = (await raceStore.readVerified({
    trustAnchors: raceStack.trustAnchors, expected: scope, now,
  })).activeKeyID
  expect([KEY_FIXTURE_IDS.keyB, KEY_FIXTURE_IDS.keyC]).toContain(winnerKeyID)
  const finalState = raceStore.read()
  expect(finalState.digest).toBe(winner.digest)
  expect(finalState.log.records).toHaveLength(3)
  const finalVerified = await raceStore.readVerified({
    trustAnchors: raceStack.trustAnchors, expected: scope, now,
  })
  expect(finalVerified.chain.filter(entry => entry.state === "active")).toHaveLength(1)
  expect(finalVerified.chain.filter(entry => entry.state === "rotated")).toHaveLength(1)
  expect(finalState.log.records.some(record => record.keyID === (winnerKeyID === KEY_FIXTURE_IDS.keyB
    ? KEY_FIXTURE_IDS.keyC : KEY_FIXTURE_IDS.keyB))).toBe(false)
  expect(raceSnapshots.length).toBeGreaterThan(0)
  expect(raceSnapshots.every(snapshot => snapshot.chain.length >= 1)).toBe(true)

  const staleOther = await rotateKeyLineage({
    store: raceStore, authority: raceStack.authority, expectedDigest: raceInitial.digest,
    newKeyID: "archive-key-synthetic-d", issuedAt: KEY_FIXTURE_TIMES.secondRotationAt,
    trustAnchors: raceStack.trustAnchors, expected: scope, now,
  }).catch(error => error)
  expect(staleOther.message).toMatch(/stale key lineage revision/)
  expect(raceStore.read().digest).toBe(winner.digest)
  const idempotentRetry = await rotateKeyLineage({
    store: raceStore, authority: raceStack.authority, expectedDigest: raceInitial.digest,
    newKeyID: winnerKeyID, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: raceStack.trustAnchors, expected: scope, now,
  })
  expect(idempotentRetry.alreadyApplied).toBe(true)
  expect(idempotentRetry.changed).toBe(false)
  expect(raceStore.read().digest).toBe(winner.digest)
})

test("T9 lineage rotation crash before or after commit leaves old archive readable and resumes once", async () => {
  const before = await setupStoredStack("ke-t9-lineage-before-", { plaintext: enc.encode("lineage crash before") })
  const lineageFileBefore = await readFile(before.lineageStore.file)
  const crashBefore = await rotateKeyLineage({
    store: before.lineageStore, authority: before.stack.authority, expectedDigest: before.initial.digest,
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: before.stack.trustAnchors, expected: scope, now,
    crashHook: async window => { if (window === "before-lineage-commit") throw new FixtureInterruptionError(window) },
  }).catch(error => error)
  expect(crashBefore).toBeInstanceOf(FixtureInterruptionError)
  expect(await readFile(before.lineageStore.file)).toEqual(lineageFileBefore)
  const unchanged = await before.lineageStore.readVerified({
    trustAnchors: before.stack.trustAnchors, expected: scope, now,
  })
  expect(unchanged.activeKeyID).toBe(KEY_FIXTURE_IDS.keyA)
  expect((await decryptRecord(before.stack, unchanged.log, before.sealed.record)).plaintext).toEqual(before.plaintext)
  const resumedBefore = await rotateKeyLineage({
    store: before.lineageStore, authority: before.stack.authority, expectedDigest: before.initial.digest,
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: before.stack.trustAnchors, expected: scope, now,
  })
  expect(resumedBefore.changed).toBe(true)
  expect(resumedBefore.log.records).toHaveLength(3)
  expect((await decryptRecord(before.stack, resumedBefore.log, before.sealed.record)).plaintext).toEqual(before.plaintext)

  const after = await setupStoredStack("ke-t9-lineage-after-", { plaintext: enc.encode("lineage crash after") })
  const crashAfter = await rotateKeyLineage({
    store: after.lineageStore, authority: after.stack.authority, expectedDigest: after.initial.digest,
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: after.stack.trustAnchors, expected: scope, now,
    crashHook: async window => { if (window === "after-lineage-commit") throw new FixtureInterruptionError(window) },
  }).catch(error => error)
  expect(crashAfter).toBeInstanceOf(FixtureInterruptionError)
  const committed = await after.lineageStore.readVerified({
    trustAnchors: after.stack.trustAnchors, expected: scope, now,
  })
  expect(committed.activeKeyID).toBe(KEY_FIXTURE_IDS.keyB)
  expect(committed.chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyA)?.state).toBe("rotated")
  expect(committed.log.records).toHaveLength(3)
  const resumedAfter = await rotateKeyLineage({
    store: after.lineageStore, authority: after.stack.authority, expectedDigest: after.initial.digest,
    newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
    trustAnchors: after.stack.trustAnchors, expected: scope, now,
  })
  expect(resumedAfter.alreadyApplied).toBe(true)
  expect(resumedAfter.changed).toBe(false)
  expect(resumedAfter.log.records).toHaveLength(3)
  expect(after.lineageStore.read().digest).toBe(committed.digest)
  expect((await decryptRecord(after.stack, committed.log, after.sealed.record)).plaintext).toEqual(after.plaintext)
  const newSealed = await after.stack.authority.sealNewArchive({
    plaintext: enc.encode("new write after resumed lineage"), scope, lineage: committed.log,
    trustAnchors: after.stack.trustAnchors, now: KEY_FIXTURE_TIMES.secondEnvelopeIssuedAt,
    expiresAt: KEY_FIXTURE_TIMES.expiresAt,
  })
  expect(newSealed.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyB)
})

for (const windowName of ["before-stage-write", "after-stage-write", "before-publish", "after-publish"]) {
  test(`T9 rewrap crash window ${windowName}: old backup stays readable, resume completes once and retirement waits`, async () => {
    const scenario = await setupStoredStack(`ke-t9-rewrap-${windowName}-`, {
      plaintext: enc.encode(`rewrap payload ${windowName}`),
    })
    const { stack, lineageStore, archiveStore, sealed, plaintext, initial } = scenario
    await rotateKeyLineage({
      store: lineageStore, authority: stack.authority, expectedDigest: initial.digest,
      newKeyID: KEY_FIXTURE_IDS.keyB, issuedAt: KEY_FIXTURE_TIMES.rotationAt,
      trustAnchors: stack.trustAnchors, expected: scope, now,
    })
    const rotatedState = lineageStore.read()
    await expect(retireKeyLineage({
      lineageStore, archiveStore, authority: stack.authority, expectedDigest: rotatedState.digest,
      keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
      trustAnchors: stack.trustAnchors, expected: scope, now,
    })).rejects.toThrow(/retained archive or backup references it/)
    expect(lineageStore.read().digest).toBe(rotatedState.digest)

    const storeBeforeRewrap = await readFile(archiveStore.file)
    const crash = await resumeArchiveRewrap({
      archiveStore, lineageStore, authority: stack.authority, trustAnchors: stack.trustAnchors,
      expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
      archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: stack.times.expiresAt,
      crashHook: async window => {
        if (window === windowName) throw new FixtureInterruptionError(window)
      },
    }).catch(error => error)
    expect(crash).toBeInstanceOf(FixtureInterruptionError)
    expect(crash.window).toBe(windowName)

    const rotatedLineage = await lineageStore.readVerified({
      trustAnchors: stack.trustAnchors, expected: scope, now,
    })
    const activeAfterCrash = archiveStore.getActive(KEY_FIXTURE_IDS.archiveID)
    const journalAfterCrash = archiveStore.readJournal()
    if (windowName === "after-publish") {
      expect(activeAfterCrash.revisionNumber).toBe(2)
      expect(activeAfterCrash.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyB)
      expect(archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1).envelope.keyID).toBe(KEY_FIXTURE_IDS.keyA)
      expect(journalAfterCrash.phase).toBe("published")
      expect((await decryptRecord(stack, rotatedLineage.log, activeAfterCrash)).plaintext).toEqual(plaintext)
      expect((await decryptRecord(stack, rotatedLineage.log, archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1))).plaintext).toEqual(plaintext)
      await expect(archiveStore.releaseBackup({
        archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 1,
      })).rejects.toThrow(/before the active archive is verified/)
    } else {
      expect(activeAfterCrash.revisionNumber).toBe(1)
      expect(activeAfterCrash.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyA)
      expect(await readFile(archiveStore.file)).toEqual(storeBeforeRewrap)
      expect((await decryptRecord(stack, rotatedLineage.log, activeAfterCrash)).plaintext).toEqual(plaintext)
      expect(archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1)).toBeNull()
      if (windowName === "before-stage-write") expect(journalAfterCrash).toBeNull()
      else expect(journalAfterCrash.phase).toBe("staged")
    }

    const resumed = await resumeArchiveRewrap({
      archiveStore, lineageStore, authority: stack.authority, trustAnchors: stack.trustAnchors,
      expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
      archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: stack.times.expiresAt,
    })
    expect(resumed.status).toBe("verified")
    expect(resumed.fromRevision).toBe(1)
    expect(resumed.toRevision).toBe(2)
    expect(resumed.toKeyID).toBe(KEY_FIXTURE_IDS.keyB)
    const active = archiveStore.getActive(KEY_FIXTURE_IDS.archiveID)
    const backup = archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1)
    expect(active.revisionNumber).toBe(2)
    expect(active.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyB)
    expect(backup.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyA)
    expect(archiveStore.listBackups(KEY_FIXTURE_IDS.archiveID)).toHaveLength(1)
    expect(archiveStore.readJournal()).toBeNull()
    expect((await decryptRecord(stack, rotatedLineage.log, active)).plaintext).toEqual(plaintext)
    expect((await decryptRecord(stack, rotatedLineage.log, backup)).plaintext).toEqual(plaintext)
    const completedBytes = await readFile(archiveStore.file)
    const repeated = await resumeArchiveRewrap({
      archiveStore, lineageStore, authority: stack.authority, trustAnchors: stack.trustAnchors,
      expected: scope, now, unwrapDataKey: stack.recoveryCustody.unwrapDataKey,
      archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: stack.times.expiresAt,
    })
    expect(repeated.status).toBe("already-complete")
    expect(repeated.changed).toBe(false)
    expect(await readFile(archiveStore.file)).toEqual(completedBytes)

    const lineageBeforeRetire = lineageStore.read()
    await expect(retireKeyLineage({
      lineageStore, archiveStore, authority: stack.authority, expectedDigest: lineageBeforeRetire.digest,
      keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
      trustAnchors: stack.trustAnchors, expected: scope, now,
    })).rejects.toThrow(/retained archive or backup references it/)
    const released = await archiveStore.releaseBackup({
      archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 1,
    })
    expect(released.changed).toBe(true)
    expect(archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1)).toBeNull()
    const retired = await retireKeyLineage({
      lineageStore, archiveStore, authority: stack.authority, expectedDigest: lineageStore.read().digest,
      keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
      trustAnchors: stack.trustAnchors, expected: scope, now,
    })
    expect(retired.changed).toBe(true)
    const finalLineage = await lineageStore.readVerified({
      trustAnchors: stack.trustAnchors, expected: scope, now,
    })
    expect(finalLineage.activeKeyID).toBe(KEY_FIXTURE_IDS.keyB)
    expect(finalLineage.chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyA)?.state).toBe("revoked")
    expect(dec.decode((await decryptRecord(stack, finalLineage.log, active)).plaintext)).toBe(`rewrap payload ${windowName}`)
    expect(KEY_FIXTURE_TIMES.now).toBe(now)
    expect(FIXTURE_TRUST_ANCHORS.keyAuthoritySPKI).toBeTypeOf("string")
    expect(sealed.record.archiveID).toBe(KEY_FIXTURE_IDS.archiveID)
  })
}
