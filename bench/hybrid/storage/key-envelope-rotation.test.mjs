import { afterAll, expect, test } from "bun:test"
import { readFile, readdir, rename, stat, symlink, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  custodyDigest, decryptStoredArchiveRecord, verifyKeyLineage,
} from "./key-envelope.mjs"
import {
  KEY_FIXTURE_IDS, KEY_FIXTURE_SCOPE, KEY_FIXTURE_TIMES, FIXTURE_TRUST_ANCHORS,
} from "./key-envelope-fixture.mjs"
import {
  FixtureInterruptionError, initializeKeyLineageStore, openArchiveStore, openKeyLineageStore,
  resumeArchiveRewrap, retireKeyLineage, revokeKeyLineage, rotateKeyLineage,
} from "./key-envelope-store.mjs"
import {
  cleanupRoots, clone, createEnvelopeStack, createSealedArchiveRecord, tamperSignature,
} from "./key-envelope-test-helpers.mjs"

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
  await archiveStore.putActive(sealed.record, {
    lineageStore, trustAnchors: stack.trustAnchors, expected: scope, now,
  })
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
    expect(resumed.resumed).toBe(windowName !== "before-stage-write")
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

async function rotateToB(scenario) {
  await rotateKeyLineage({
    store: scenario.lineageStore, authority: scenario.stack.authority,
    expectedDigest: scenario.initial.digest, newKeyID: KEY_FIXTURE_IDS.keyB,
    issuedAt: KEY_FIXTURE_TIMES.rotationAt, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now,
  })
}

async function stageRewrapWithCrash(prefix, options = {}) {
  const scenario = await setupStoredStack(prefix, { plaintext: enc.encode(`staged journal ${prefix}`) })
  await rotateToB(scenario)
  const expiresAt = options.envelopeExpiresAt ?? scenario.stack.times.expiresAt
  const crash = await resumeArchiveRewrap({
    archiveStore: scenario.archiveStore, lineageStore: scenario.lineageStore,
    authority: scenario.stack.authority, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: scenario.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: expiresAt,
    crashHook: async window => { if (window === "after-stage-write") throw new FixtureInterruptionError(window) },
  }).catch(error => error)
  expect(crash).toBeInstanceOf(FixtureInterruptionError)
  return { ...scenario, expiresAt }
}

test("T9 tampered, expired, revoked or rotated staged journals refuse with byte-identical files", async () => {
  // Tampered staged signature.
  const tampered = await stageRewrapWithCrash("ke-t9-journal-tampered-")
  const originalJournal = tampered.archiveStore.readJournal()
  expect(originalJournal.phase).toBe("staged")
  const badJournal = clone(originalJournal)
  badJournal.stagedRecord.envelope = tamperSignature(badJournal.stagedRecord.envelope)
  await tampered.archiveStore.writeJournal(badJournal)
  const tamperedStoreBefore = await readFile(tampered.archiveStore.file)
  const tamperedJournalBefore = await readFile(tampered.archiveStore.journalFile)
  await expect(resumeArchiveRewrap({
    archiveStore: tampered.archiveStore, lineageStore: tampered.lineageStore,
    authority: tampered.stack.authority, trustAnchors: tampered.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: tampered.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: tampered.expiresAt,
  })).rejects.toThrow(/signature is invalid|signature does not cover/)
  expect(await readFile(tampered.archiveStore.file)).toEqual(tamperedStoreBefore)
  expect(await readFile(tampered.archiveStore.journalFile)).toEqual(tamperedJournalBefore)
  expect(tampered.archiveStore.getActive(KEY_FIXTURE_IDS.archiveID).revisionNumber).toBe(1)

  // Expired staged envelope.
  const expired = await stageRewrapWithCrash("ke-t9-journal-expired-", {
    envelopeExpiresAt: now + 1_000,
  })
  const expiredStoreBefore = await readFile(expired.archiveStore.file)
  const expiredJournalBefore = await readFile(expired.archiveStore.journalFile)
  await expect(resumeArchiveRewrap({
    archiveStore: expired.archiveStore, lineageStore: expired.lineageStore,
    authority: expired.stack.authority, trustAnchors: expired.stack.trustAnchors,
    expected: scope, now: now + 2_000, unwrapDataKey: expired.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: expired.expiresAt,
  })).rejects.toThrow(/key envelope is expired/)
  expect(await readFile(expired.archiveStore.file)).toEqual(expiredStoreBefore)
  expect(await readFile(expired.archiveStore.journalFile)).toEqual(expiredJournalBefore)

  // Revoked staged lineage key.
  const revoked = await stageRewrapWithCrash("ke-t9-journal-revoked-")
  const revokedDigest = revoked.lineageStore.read().digest
  await revokeKeyLineage({
    store: revoked.lineageStore, authority: revoked.stack.authority, expectedDigest: revokedDigest,
    keyID: KEY_FIXTURE_IDS.keyB, issuedAt: now, revokedAt: now,
    trustAnchors: revoked.stack.trustAnchors, expected: scope, now,
  })
  const revokedStoreBefore = await readFile(revoked.archiveStore.file)
  const revokedJournalBefore = await readFile(revoked.archiveStore.journalFile)
  await expect(resumeArchiveRewrap({
    archiveStore: revoked.archiveStore, lineageStore: revoked.lineageStore,
    authority: revoked.stack.authority, trustAnchors: revoked.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: revoked.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: revoked.expiresAt,
  })).rejects.toThrow(/revoked/)
  expect(await readFile(revoked.archiveStore.file)).toEqual(revokedStoreBefore)
  expect(await readFile(revoked.archiveStore.journalFile)).toEqual(revokedJournalBefore)

  // Lineage rotated from B to C between staging and resume: stale unpublished journal is discarded
  // only after confirming the retained active revision is still readable.
  const rotated = await stageRewrapWithCrash("ke-t9-journal-rotated-")
  const rotatedDigest = rotated.lineageStore.read().digest
  await rotateKeyLineage({
    store: rotated.lineageStore, authority: rotated.stack.authority, expectedDigest: rotatedDigest,
    newKeyID: KEY_FIXTURE_IDS.keyC, issuedAt: KEY_FIXTURE_TIMES.secondRotationAt,
    trustAnchors: rotated.stack.trustAnchors, expected: scope, now,
  })
  const rotatedStoreBefore = await readFile(rotated.archiveStore.file)
  const rotatedResult = await resumeArchiveRewrap({
    archiveStore: rotated.archiveStore, lineageStore: rotated.lineageStore,
    authority: rotated.stack.authority, trustAnchors: rotated.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: rotated.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: rotated.expiresAt,
  })
  expect(rotatedResult.status).toBe("already-complete")
  expect(rotatedResult.revisionNumber).toBe(1)
  expect(rotatedResult.keyID).toBe(KEY_FIXTURE_IDS.keyA)
  expect(rotatedResult.staleJournalDiscarded).toBe(true)
  expect(rotated.archiveStore.readJournal()).toBeNull()
  expect(await readFile(rotated.archiveStore.file)).toEqual(rotatedStoreBefore)
  const rotatedOldActive = rotated.archiveStore.getActive(KEY_FIXTURE_IDS.archiveID)
  expect(rotatedOldActive.revisionNumber).toBe(1)
  expect((await decryptRecord(rotated.stack, rotated.lineageStore.read().log, rotatedOldActive)).plaintext)
    .toEqual(rotated.plaintext)
})

test("fresh first-run rewrap reports resumed false while persisted journal paths report resumed true", async () => {
  const fresh = await setupStoredStack("ke-t9-resumed-fresh-", { plaintext: enc.encode("fresh resumed flag") })
  await rotateToB(fresh)
  const result = await resumeArchiveRewrap({
    archiveStore: fresh.archiveStore, lineageStore: fresh.lineageStore,
    authority: fresh.stack.authority, trustAnchors: fresh.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: fresh.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: fresh.stack.times.expiresAt,
  })
  expect(result.status).toBe("verified")
  expect(result.resumed).toBe(false)
  const staged = await stageRewrapWithCrash("ke-t9-resumed-staged-")
  const resumed = await resumeArchiveRewrap({
    archiveStore: staged.archiveStore, lineageStore: staged.lineageStore,
    authority: staged.stack.authority, trustAnchors: staged.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: staged.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: staged.expiresAt,
  })
  expect(resumed.status).toBe("verified")
  expect(resumed.resumed).toBe(true)
})

test("concurrent staged-journal resumes serialize without stale journal wedge or duplicate backup", async () => {
  const scenario = await stageRewrapWithCrash("ke-t9-concurrent-resume-")
  const run = () => resumeArchiveRewrap({
    archiveStore: scenario.archiveStore, lineageStore: scenario.lineageStore,
    authority: scenario.stack.authority, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: scenario.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: scenario.expiresAt,
  })
  const [first, second] = await Promise.allSettled([run(), run()])
  expect(first.status).toBe("fulfilled")
  expect(second.status).toBe("fulfilled")
  const results = [first.value, second.value]
  expect(results.filter(item => item.status === "verified" && item.resumed === true)).toHaveLength(1)
  expect(results.filter(item => item.status === "already-complete" && item.changed === false)).toHaveLength(1)
  expect(scenario.archiveStore.readJournal()).toBeNull()
  const active = scenario.archiveStore.getActive(KEY_FIXTURE_IDS.archiveID)
  expect(active.revisionNumber).toBe(2)
  expect(active.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyB)
  expect(scenario.archiveStore.listBackups(KEY_FIXTURE_IDS.archiveID)).toHaveLength(1)
})

test("staged journal whose staged record already matches active state reconciles without wedge", async () => {
  const scenario = await stageRewrapWithCrash("ke-t9-reconcile-active-")
  const journal = scenario.archiveStore.readJournal()
  await scenario.archiveStore.commit({
    update: store => {
      const oldActive = store.active.find(record => record.archiveID === journal.archiveID)
      if (!store.backups.some(record => record.archiveID === journal.archiveID && record.revisionNumber === oldActive.revisionNumber)) {
        store.backups.push(clone(oldActive))
      }
      store.active = store.active.filter(record => record.archiveID !== journal.archiveID)
      store.active.push(clone(journal.stagedRecord))
      store.head = store.head.filter(entry => entry.archiveID !== journal.archiveID)
      store.head.push({
        archiveID: journal.archiveID, revisionNumber: journal.toRevision,
        archiveDigest: journal.stagedRecord.envelope.archive.sha256,
        envelopeDigest: custodyDigest(journal.stagedRecord.envelope),
      })
      return store
    },
  })
  const result = await resumeArchiveRewrap({
    archiveStore: scenario.archiveStore, lineageStore: scenario.lineageStore,
    authority: scenario.stack.authority, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: scenario.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: scenario.expiresAt,
  })
  expect(result.status).toBe("verified")
  expect(result.resumed).toBe(true)
  expect(result.toRevision).toBe(2)
  expect(scenario.archiveStore.readJournal()).toBeNull()
  expect(scenario.archiveStore.getActive(KEY_FIXTURE_IDS.archiveID).revisionNumber).toBe(2)
  expect(scenario.archiveStore.listBackups(KEY_FIXTURE_IDS.archiveID)).toHaveLength(1)
})

test("stale staged journal after archive store advancement reconciles without wedging", async () => {
  const scenario = await stageRewrapWithCrash("ke-t9-stale-journal-")
  const digest = scenario.lineageStore.read().digest
  await rotateKeyLineage({
    store: scenario.lineageStore, authority: scenario.stack.authority, expectedDigest: digest,
    newKeyID: KEY_FIXTURE_IDS.keyC, issuedAt: KEY_FIXTURE_TIMES.secondRotationAt,
    trustAnchors: scenario.stack.trustAnchors, expected: scope, now,
  })
  const latestLineage = scenario.lineageStore.read()
  const next = await createSealedArchiveRecord(scenario.stack, {
    plaintext: scenario.plaintext, lineageLog: latestLineage.log,
    issuedAt: now, archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 3,
  })
  await scenario.archiveStore.commit({
    update: store => {
      store.active = store.active.filter(record => record.archiveID !== KEY_FIXTURE_IDS.archiveID)
      store.active.push(next.record)
      store.head = store.head.filter(entry => entry.archiveID !== KEY_FIXTURE_IDS.archiveID)
      store.head.push({
        archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 3,
        archiveDigest: next.envelope.archive.sha256, envelopeDigest: custodyDigest(next.envelope),
      })
      return store
    },
  })
  const storeBefore = await readFile(scenario.archiveStore.file)
  const result = await resumeArchiveRewrap({
    archiveStore: scenario.archiveStore, lineageStore: scenario.lineageStore,
    authority: scenario.stack.authority, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: scenario.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: scenario.expiresAt,
  })
  expect(result.status).toBe("already-complete")
  expect(result.revisionNumber).toBe(3)
  expect(scenario.archiveStore.readJournal()).toBeNull()
  expect(await readFile(scenario.archiveStore.file)).toEqual(storeBefore)
})

test("retireKeyLineage serializes with concurrent putActive and releaseBackup", async () => {
  const retireArchiveID = "archive-synthetic-retire-b"
  const putFirst = await setupStoredStack("ke-t9-retire-put-first-")
  await rotateToB(putFirst)
  const recordB = await createSealedArchiveRecord(putFirst.stack, {
    plaintext: putFirst.plaintext, lineageLog: putFirst.lineageStore.read().log,
    issuedAt: KEY_FIXTURE_TIMES.secondEnvelopeIssuedAt, archiveID: retireArchiveID,
  })
  const putResult = await Promise.allSettled([
    putFirst.archiveStore.putActive(recordB.record, {
      lineageStore: putFirst.lineageStore, trustAnchors: putFirst.stack.trustAnchors,
      expected: scope, now,
    }),
    retireKeyLineage({
      lineageStore: putFirst.lineageStore, archiveStore: putFirst.archiveStore,
      authority: putFirst.stack.authority, expectedDigest: putFirst.lineageStore.read().digest,
      keyID: KEY_FIXTURE_IDS.keyB, issuedAt: now, revokedAt: now,
      trustAnchors: putFirst.stack.trustAnchors, expected: scope, now,
    }),
  ])
  expect(putResult[0].status).toBe("fulfilled")
  expect(putResult[1].status).toBe("rejected")
  expect(putResult[1].reason.message).toMatch(/retained archive or backup references it/)
  expect(putFirst.archiveStore.getActive(retireArchiveID).envelope.keyID).toBe(KEY_FIXTURE_IDS.keyB)

  const retireFirst = await setupStoredStack("ke-t9-retire-put-second-")
  await rotateToB(retireFirst)
  const recordB2 = await createSealedArchiveRecord(retireFirst.stack, {
    plaintext: retireFirst.plaintext, lineageLog: retireFirst.lineageStore.read().log,
    issuedAt: KEY_FIXTURE_TIMES.secondEnvelopeIssuedAt, archiveID: retireArchiveID,
  })
  const retirePutResult = await Promise.allSettled([
    retireKeyLineage({
      lineageStore: retireFirst.lineageStore, archiveStore: retireFirst.archiveStore,
      authority: retireFirst.stack.authority, expectedDigest: retireFirst.lineageStore.read().digest,
      keyID: KEY_FIXTURE_IDS.keyB, issuedAt: now, revokedAt: now,
      trustAnchors: retireFirst.stack.trustAnchors, expected: scope, now,
    }),
    retireFirst.archiveStore.putActive(recordB2.record, {
      lineageStore: retireFirst.lineageStore, trustAnchors: retireFirst.stack.trustAnchors,
      expected: scope, now,
    }),
  ])
  expect(retirePutResult[0].status).toBe("fulfilled")
  expect(retirePutResult[1].status).toBe("rejected")
  expect(retirePutResult[1].reason.message).toMatch(/revoked/)
  expect(retireFirst.archiveStore.getActive(retireArchiveID)).toBeNull()
  const retiredState = await retireFirst.lineageStore.readVerified({
    trustAnchors: retireFirst.stack.trustAnchors, expected: scope, now,
  })
  expect(retiredState.chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyB)?.state).toBe("revoked")

  const releaseFirst = await setupStoredStack("ke-t9-retire-release-first-")
  await rotateToB(releaseFirst)
  await resumeArchiveRewrap({
    archiveStore: releaseFirst.archiveStore, lineageStore: releaseFirst.lineageStore,
    authority: releaseFirst.stack.authority, trustAnchors: releaseFirst.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: releaseFirst.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: releaseFirst.stack.times.expiresAt,
  })
  const releaseRetire = await Promise.allSettled([
    releaseFirst.archiveStore.releaseBackup({ archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 1 }),
    retireKeyLineage({
      lineageStore: releaseFirst.lineageStore, archiveStore: releaseFirst.archiveStore,
      authority: releaseFirst.stack.authority, expectedDigest: releaseFirst.lineageStore.read().digest,
      keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
      trustAnchors: releaseFirst.stack.trustAnchors, expected: scope, now,
    }),
  ])
  expect(releaseRetire[0].status).toBe("fulfilled")
  expect(releaseRetire[1].status).toBe("fulfilled")
  expect(releaseFirst.archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1)).toBeNull()
  expect((await releaseFirst.lineageStore.readVerified({
    trustAnchors: releaseFirst.stack.trustAnchors, expected: scope, now,
  })).chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyA)?.state).toBe("revoked")

  const retireReleaseFirst = await setupStoredStack("ke-t9-retire-release-second-")
  await rotateToB(retireReleaseFirst)
  await resumeArchiveRewrap({
    archiveStore: retireReleaseFirst.archiveStore, lineageStore: retireReleaseFirst.lineageStore,
    authority: retireReleaseFirst.stack.authority, trustAnchors: retireReleaseFirst.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: retireReleaseFirst.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: retireReleaseFirst.stack.times.expiresAt,
  })
  const retireRelease = await Promise.allSettled([
    retireKeyLineage({
      lineageStore: retireReleaseFirst.lineageStore, archiveStore: retireReleaseFirst.archiveStore,
      authority: retireReleaseFirst.stack.authority, expectedDigest: retireReleaseFirst.lineageStore.read().digest,
      keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
      trustAnchors: retireReleaseFirst.stack.trustAnchors, expected: scope, now,
    }),
    retireReleaseFirst.archiveStore.releaseBackup({ archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 1 }),
  ])
  expect(retireRelease[0].status).toBe("rejected")
  expect(retireRelease[0].reason.message).toMatch(/retained archive or backup references it/)
  expect(retireRelease[1].status).toBe("fulfilled")
  expect(retireReleaseFirst.archiveStore.getBackup(KEY_FIXTURE_IDS.archiveID, 1)).toBeNull()
  expect((await retireReleaseFirst.lineageStore.readVerified({
    trustAnchors: retireReleaseFirst.stack.trustAnchors, expected: scope, now,
  })).chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyA)?.state).toBe("rotated")
})

test("stale dead-pid locks recover and symlinked private store files are refused", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-t9-locks-" })
  const lineageStore = await openKeyLineageStore(stack.lineageRoot)
  const lockPath = join(stack.lineageRoot, ".key-lineage.lock")
  await writeFile(lockPath, JSON.stringify({
    version: 1, pid: 2147483647, token: "stale-token-synthetic", acquiredAt: now,
  }), { mode: 0o600 })
  await initializeKeyLineageStore({
    store: lineageStore, records: stack.lineage.records, trustAnchors: stack.trustAnchors,
    expected: scope, now,
  })
  await expect(stat(lockPath)).rejects.toThrow()
  expect(lineageStore.read().log.records).toHaveLength(1)

  const moved = join(stack.lineageRoot, "key-lineage-real.json")
  await rename(lineageStore.file, moved)
  await symlink(moved, lineageStore.file)
  expect(() => lineageStore.read()).toThrow(/file is unavailable or unsafe/)
})

test("after-publish crash remains resumable after B to C rotation and allows old key retirement", async () => {
  const scenario = await setupStoredStack("ke-t10-after-publish-rotate-", {
    plaintext: enc.encode("after publish rotated lineage payload"),
  })
  await rotateToB(scenario)
  const crash = await resumeArchiveRewrap({
    archiveStore: scenario.archiveStore, lineageStore: scenario.lineageStore,
    authority: scenario.stack.authority, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: scenario.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: scenario.stack.times.expiresAt,
    crashHook: async window => { if (window === "after-publish") throw new FixtureInterruptionError(window) },
  }).catch(error => error)
  expect(crash).toBeInstanceOf(FixtureInterruptionError)
  expect(scenario.archiveStore.readJournal().phase).toBe("published")
  const digestBeforeRotation = scenario.lineageStore.read().digest
  await rotateKeyLineage({
    store: scenario.lineageStore, authority: scenario.stack.authority,
    expectedDigest: digestBeforeRotation, newKeyID: KEY_FIXTURE_IDS.keyC,
    issuedAt: KEY_FIXTURE_TIMES.secondRotationAt, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now,
  })
  const resumed = await resumeArchiveRewrap({
    archiveStore: scenario.archiveStore, lineageStore: scenario.lineageStore,
    authority: scenario.stack.authority, trustAnchors: scenario.stack.trustAnchors,
    expected: scope, now, unwrapDataKey: scenario.stack.recoveryCustody.unwrapDataKey,
    archiveID: KEY_FIXTURE_IDS.archiveID, envelopeExpiresAt: scenario.stack.times.expiresAt,
  })
  expect(resumed.status).toBe("verified")
  expect(resumed.resumed).toBe(true)
  expect(resumed.toRevision).toBe(2)
  expect(resumed.toKeyID).toBe(KEY_FIXTURE_IDS.keyB)
  expect(scenario.archiveStore.readJournal()).toBeNull()
  const active = scenario.archiveStore.getActive(KEY_FIXTURE_IDS.archiveID)
  expect(active.revisionNumber).toBe(2)
  expect(active.envelope.keyID).toBe(KEY_FIXTURE_IDS.keyB)
  const released = await scenario.archiveStore.releaseBackup({
    archiveID: KEY_FIXTURE_IDS.archiveID, revisionNumber: 1,
  })
  expect(released.changed).toBe(true)
  const retired = await retireKeyLineage({
    lineageStore: scenario.lineageStore, archiveStore: scenario.archiveStore,
    authority: scenario.stack.authority, expectedDigest: scenario.lineageStore.read().digest,
    keyID: KEY_FIXTURE_IDS.keyA, issuedAt: now, revokedAt: now,
    trustAnchors: scenario.stack.trustAnchors, expected: scope, now,
  })
  expect(retired.changed).toBe(true)
  const finalLineage = await scenario.lineageStore.readVerified({
    trustAnchors: scenario.stack.trustAnchors, expected: scope, now,
  })
  expect(finalLineage.activeKeyID).toBe(KEY_FIXTURE_IDS.keyC)
  expect(finalLineage.chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyA)?.state).toBe("revoked")
  expect(finalLineage.chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyB)?.state).toBe("rotated")
  expect((await decryptRecord(scenario.stack, finalLineage.log, active)).plaintext).toEqual(scenario.plaintext)
})

test("putActive requires the lineage fence and refuses when rotation wins before its commit", async () => {
  const noFence = await setupStoredStack("ke-t9-put-no-fence-")
  const extraRecord = await createSealedArchiveRecord(noFence.stack, {
    plaintext: noFence.plaintext, lineageLog: noFence.lineageStore.read().log,
    issuedAt: KEY_FIXTURE_TIMES.secondEnvelopeIssuedAt, archiveID: "archive-synthetic-extra",
  })
  await expect(noFence.archiveStore.putActive(extraRecord.record))
    .rejects.toThrow(/archive write lineage fence is required/)
  expect(noFence.archiveStore.getActive("archive-synthetic-extra")).toBeNull()

  const race = await setupStoredStack("ke-t9-put-rotate-race-")
  await rotateToB(race)
  const raceRecord = await createSealedArchiveRecord(race.stack, {
    plaintext: race.plaintext, lineageLog: race.lineageStore.read().log,
    issuedAt: KEY_FIXTURE_TIMES.secondEnvelopeIssuedAt,
    archiveID: "archive-synthetic-rotate-fence",
  })
  const [rotateOutcome, putOutcome] = await Promise.allSettled([
    rotateKeyLineage({
      store: race.lineageStore, authority: race.stack.authority,
      expectedDigest: race.lineageStore.read().digest, newKeyID: KEY_FIXTURE_IDS.keyC,
      issuedAt: KEY_FIXTURE_TIMES.secondRotationAt, trustAnchors: race.stack.trustAnchors,
      expected: scope, now,
    }),
    race.archiveStore.putActive(raceRecord.record, {
      lineageStore: race.lineageStore, trustAnchors: race.stack.trustAnchors,
      expected: scope, now,
    }),
  ])
  expect(rotateOutcome.status).toBe("fulfilled")
  expect(putOutcome.status).toBe("rejected")
  expect(putOutcome.reason.message).toMatch(/not active for new writes|rotated|revoked/)
  expect(race.archiveStore.getActive("archive-synthetic-rotate-fence")).toBeNull()
  const rotatedLineage = await race.lineageStore.readVerified({
    trustAnchors: race.stack.trustAnchors, expected: scope, now,
  })
  expect(rotatedLineage.activeKeyID).toBe(KEY_FIXTURE_IDS.keyC)
  expect(rotatedLineage.chain.find(entry => entry.keyID === KEY_FIXTURE_IDS.keyB)?.state).toBe("rotated")
})

test("empty malformed lock fails closed, manual removal recovers and lock temps are cleaned", async () => {
  const stack = await createEnvelopeStack(roots, { prefix: "ke-t9-malformed-lock-" })
  const lineageStore = await openKeyLineageStore(stack.lineageRoot)
  const lockPath = join(stack.lineageRoot, ".key-lineage.lock")
  await writeFile(lockPath, "", { mode: 0o600 })
  await expect(initializeKeyLineageStore({
    store: lineageStore, records: stack.lineage.records, trustAnchors: stack.trustAnchors,
    expected: scope, now,
  })).rejects.toThrow(/lock is malformed/)
  expect(await readFile(lockPath, "utf8")).toBe("")
  await unlink(lockPath)
  await initializeKeyLineageStore({
    store: lineageStore, records: stack.lineage.records, trustAnchors: stack.trustAnchors,
    expected: scope, now,
  })
  expect(lineageStore.read().log.records).toHaveLength(1)
  const entries = await readdir(stack.lineageRoot)
  expect(entries.filter(name => name.startsWith(".lock-") && name.endsWith(".tmp"))).toEqual([])
  expect(entries).not.toContain(".key-lineage.lock")
})
