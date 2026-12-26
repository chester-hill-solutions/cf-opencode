import { workflowLine, validateWorkflows } from "../bench/hybrid/conformance/workflow-report"
import { expect, test } from "bun:test"
import { inventory } from "../bench/hybrid/workflows/check"
import { read } from "../bench/hybrid/workflows/discover"
import { evidenceMatrix } from "../bench/hybrid/workflows/matrix"
import { coverage, workflowCoverage } from "../bench/hybrid/conformance/run"
import { challenge, corpus, expected, fresh, marker, validate } from "../bench/hybrid/conformance/contract"

test("the smoke consumes the registered #482 scoped edit pair and rejects gaps or disabled paths", () => {
  const matrix = inventory()
  expect(coverage(matrix).registrations).toEqual([corpus.edit, corpus.inspect])
  expect(() => coverage({ ...matrix, workflows: [] })).toThrow("files workflow")
  for (const id of [corpus.edit, corpus.inspect]) {
    const registrations = matrix.registrations.filter(row => row.id !== id)
    expect(() => coverage({ ...matrix, registrations })).toThrow("registration")
    const entry = matrix.registrations.find(row => row.id === id)
    if (!entry) throw Error("Missing #482 registration")
    expect(() => coverage({ ...matrix, registrations: [...registrations, { ...entry, status: "disabled" }] })).toThrow("registration")
  }
})

test("the private Fetch profile requires current submission, replay, approval, cancellation, events, turn list and reply registrations", () => {
  const matrix = inventory()
  const { registrations } = workflowCoverage(matrix)
  expect(registrations).toHaveLength(8)
  for (const id of registrations) {
    const remaining = matrix.registrations.filter(row => row.id !== id)
    expect(() => workflowCoverage({ ...matrix, registrations: remaining })).toThrow("registration")
    const workflows = matrix.workflows.filter(row => !row.entries.includes(id))
    expect(() => workflowCoverage({ ...matrix, workflows })).toThrow("binding")
  }
})

test("a host cannot substitute stale, malformed, missing, duplicate or wrong-transport evidence", async () => {
  const run = fresh()
  const worker = await expected(run, "worker")
  const evidence = marker + JSON.stringify(worker)
  expect(await validate(run, "worker", evidence)).toEqual(worker)
  await expect(validate(run, "bun", evidence)).rejects.toThrow("host receipt")
  await expect(validate(fresh(), "worker", evidence)).rejects.toThrow("host receipt")
  for (const output of ["", marker + "{", evidence + "\n" + evidence, "prefix" + evidence]) {
    await expect(validate(run, "worker", output)).rejects.toThrow("host receipt")
  }
  expect(() => challenge(JSON.stringify({ ...run, base: run.operation }))).toThrow("identity")
})

test("correct input still fails when the effect, durable bytes or access checks differ", async () => {
  const run = fresh()
  const receipt = await expected(run, "bun")
  for (const mutation of [
    { edits: 2 }, { headPublications: 0 }, { receipts: 2 }, { recoveryWrites: 1 },
    { content: "wrong" }, { terminal: "unknown" }, { replay: false }, { changedRejected: false },
    { foreignSessionRejected: false }, { foreignOperationRejected: false }, { extra: true },
  ]) {
    await expect(validate(run, "bun", marker + JSON.stringify({ ...receipt, ...mutation }))).rejects.toThrow("host receipt")
  }
})

test("a host receipt cannot omit or alter the paired fault trace", async () => {
  const run = fresh()
  const receipt = await expected(run, "worker")
  for (const faults of [
    undefined,
    { ...receipt.faults, callbackReleasedAfterRestart: false },
    { ...receipt.faults, duplicateRequestReplayed: false },
  ]) {
    await expect(validate(run, "worker", marker + JSON.stringify({ ...receipt, faults })))
      .rejects.toThrow("host receipt")
  }
  await expect(validate(run, "worker", marker + JSON.stringify({ ...receipt, trace: receipt.trace.slice(1) })))
    .rejects.toThrow("host receipt")
})

test("qualification stays blocked and unsupported CLI modes never run the default profile", () => {
  const invoke = (arg: string) => Bun.spawnSync({
    cmd: [process.execPath, "--no-env-file", "--no-install", "bench/hybrid/conformance/run.ts", arg],
    stdout: "pipe", stderr: "pipe", timeout: 10_000,
  })
  const full = invoke("--qualify")
  expect(full.exitCode).toBe(1)
  expect(JSON.parse(full.stdout.toString())).toMatchObject({
    profile: "full", status: "blocked", fullQualification: false, prerequisites: [475, 469],
    command: "bun --no-env-file --no-install bench/hybrid/conformance/run.ts --qualify",
  })
  const typo = invoke("--qualfy")
  expect(typo.exitCode).toBe(2)
  expect(typo.stderr.toString()).toContain("Usage:")
})

test("the actual frozen #468 protocol and digest keep local conformance out of matched evidence", async () => {
  const matrix = await evidenceMatrix(inventory())
  expect(matrix.protocol).toMatchObject({ status: "not-measured", executionEligible: false })
  expect(matrix.matched).toMatchObject({
    status: "blocked",
    allNative: "blocked",
    hybrid: "blocked",
    independentNativeQualification: "not-assessed",
  })
  expect(matrix.matched.schedule.every(row => row.matchedRows === 0 && row.status === "blocked")).toBe(true)
  await expect(evidenceMatrix(inventory(), path =>
    path === "bench/hybrid/acceptance.json" ? "{}" : read(path),
  )).rejects.toThrow("Review changed #468 acceptance protocol")
})

test("the Fetch pair requires all current receipts from the expected transport", () => {
  const run = fresh()
  const identity = { host: "worker", tenant: "default", conversationID: "a".repeat(64) } as const
  const cancel = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "queued-cancel-before-claim-v1", status: 202,
    turnState: "cancelled", queueCount: 0, admissionWake: false, accountingRows: 0, providerPrompts: 0,
  })
  const approval = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "public-permission-once-v2", retainedReply: true, foreignReplyDenied: true,
    turnState: "completed", usageRows: 1, settledReservations: 1, decisionReceipts: 1, providerPrompts: 1, replies: 1, liveGets: 1,
  })
  const expired = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "public-permission-expired-v1",
    firstStatus: 409, firstError: "not_pending", pendingCleared: true, decisionReceipts: 1,
    blockedNotPendingReceipts: 1, providerPrompts: 1, providerReplies: 0, usageRows: 0,
    settledReservations: 0, turnSettled: false, retryStatus: 404, retryError: "unknown request",
    restartRetryStatus: 404, restartRetryError: "unknown request", missingStatus: 404,
    missingError: "unknown request", authRefused: true, bodyRefused: true, foreignRefused: true,
  })
  const lostAck = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "public-permission-lost-ack-v1",
    firstStatus: 503, firstError: "permission_dispatch_unknown", pendingRetainedAfterLost: true,
    unknownDispatchReceipts: 1, duplicateStatus: 409, duplicateError: "not_pending", pendingCleared: true,
    decisionReceipts: 1, blockedNotPendingReceipts: 0, providerPrompts: 1, providerReplies: 1,
    usageRows: 0, settledReservations: 0, turnSettled: false, retryStatus: 404, retryError: "unknown request",
    restartRetryStatus: 404, restartRetryError: "unknown request", missingStatus: 404,
    missingError: "unknown request", authRefused: true, bodyRefused: true, foreignRefused: true,
  })
  const turnList = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "authenticated-turn-list-v1", originalTurnVisible: true,
    stableAfterRestart: true, denied: true, foreignRejected: true, missingRejected: true, providerPrompts: 1,
  })
  const eventReconnect = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "sse-reconnect-parity-v1", replayExact: true,
    liveExactlyOnce: true, monotonicSeq: true, turnIDPreserved: true, expiredCursorReset: true,
    retainedReplayCount: 200, invalidRejected: true, foreignRejected: true, noPromptOrAccountingEffect: true,
  })
  const queueRestart = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "queue-restart-drain-v1",
    initialStatus: 202, initialQueuedTurns: 2, initialAdmissionWakes: 2, initialPrompts: 0,
    initialAccountingRows: 0, drainedPrompts: 2, settledUsageRows: 2, settledReservations: 2,
    unknownHolds: 0, replayExact: true, readParity: true, foreignDenied: true,
    promptsAfterReplay: 2, promptsAfterRestart: 2, accountingUnchangedAfterRestart: true,
  })
  const budget = workflowLine(JSON.stringify(run), {
    version: 1, identity, scenario: "last-budget-race-v1",
    acceptedStatus: 200, deniedStatus: 429, heldUSD: 0.1, winnerPrompts: 1, deniedPrompts: 0,
  })
  const withoutReconnect = cancel + "\n" + approval + "\n" + expired + "\n" + lostAck + "\n" + turnList
  const output = withoutReconnect + "\n" + eventReconnect + "\n" + queueRestart + "\n" + budget
  const withoutQueue = output.replace("\n" + queueRestart, "")
  expect(validateWorkflows(run, "worker", output).transport).toBe("workerd-self-fetch")
  expect(output).not.toContain(identity.conversationID)
  for (const invalid of ["", cancel, approval, expired, lostAck, turnList, eventReconnect, cancel + "\n" + approval,
    cancel + "\n" + approval + "\n" + turnList,
    cancel + "\n" + approval + "\n" + expired + "\n" + turnList, withoutReconnect,
    output + "\n" + cancel, output + "\n" + expired, output + "\n" + lostAck, output + "\n" + eventReconnect,
    output + "\n" + queueRestart, withoutQueue,
    output.replace(budget, ""), output + "\n" + budget,
    output.replace('"deniedStatus":429', '"deniedStatus":503'),
    output.replace('"deniedPrompts":0', '"deniedPrompts":1'),
    output.replace('"winnerPrompts":1', '"winnerPrompts":2'),
    output.replace('"heldUSD":0.1', '"heldUSD":0.2'),
    output.replace('"retainedReply":true', '"retainedReply":false'),
    output.replace('"foreignReplyDenied":true', '"foreignReplyDenied":false'),
    output.replace("public-permission-once-v2", "public-permission-once-v1"),
    output.replace("public-permission-expired-v1", "public-permission-expired-v2"),
    output.replace("public-permission-lost-ack-v1", "public-permission-lost-ack-v2"),
    output.replace('"firstStatus":409', '"firstStatus":404'),
    output.replace('"firstStatus":503', '"firstStatus":409'),
    output.replace('"pendingRetainedAfterLost":true', '"pendingRetainedAfterLost":false'),
    output.replace('"unknownDispatchReceipts":1', '"unknownDispatchReceipts":0'),
    output.replace('"duplicateStatus":409', '"duplicateStatus":503'),
    output.replace('"duplicateError":"not_pending"', '"duplicateError":"permission_dispatch_unknown"'),
    output.replace('"retryStatus":404', '"retryStatus":409'),
    output.replace('"providerReplies":0', '"providerReplies":1'),
    output.replace('"providerReplies":1', '"providerReplies":2'),
    output.replace('"blockedNotPendingReceipts":1', '"blockedNotPendingReceipts":0'),
    output.replace('"blockedNotPendingReceipts":0', '"blockedNotPendingReceipts":1'),
    output.replace('"bodyRefused":true', '"bodyRefused":false'),
    output.replace('"stableAfterRestart":true', '"stableAfterRestart":false'),
    output.replace('"foreignRejected":true', '"foreignRejected":false'),
    output.replace("sse-reconnect-parity-v1", "sse-reconnect-parity-v2"),
    output.replace('"replayExact":true', '"replayExact":false'),
    output.replace('"liveExactlyOnce":true', '"liveExactlyOnce":false'),
    output.replace('"monotonicSeq":true', '"monotonicSeq":false'),
    output.replace('"turnIDPreserved":true', '"turnIDPreserved":false'),
    output.replace('"expiredCursorReset":true', '"expiredCursorReset":false'),
    output.replace('"retainedReplayCount":200', '"retainedReplayCount":199'),
    output.replace('"invalidRejected":true', '"invalidRejected":false'),
    output.replace(eventReconnect, eventReconnect.replace('"foreignRejected":true', '"foreignRejected":false')),
    output.replace('"noPromptOrAccountingEffect":true', '"noPromptOrAccountingEffect":false'),
    output.replace('"replies":1', '"replies":2'), output.replace('"admissionWake":false', '"admissionWake":true'),
    output.replace("queue-restart-drain-v1", "queue-restart-drain-v2"),
    output.replace('"initialStatus":202', '"initialStatus":503'),
    output.replace('"initialQueuedTurns":2', '"initialQueuedTurns":1'),
    output.replace('"initialAdmissionWakes":2', '"initialAdmissionWakes":1'),
    output.replace('"initialPrompts":0', '"initialPrompts":1'),
    output.replace('"initialAccountingRows":0', '"initialAccountingRows":1'),
    output.replace('"drainedPrompts":2', '"drainedPrompts":1'),
    output.replace('"settledUsageRows":2', '"settledUsageRows":1'),
    output.replace('"settledReservations":2', '"settledReservations":1'),
    output.replace('"unknownHolds":0', '"unknownHolds":1'),
    output.replace(queueRestart, queueRestart.replace('"replayExact":true', '"replayExact":false')),
    output.replace('"readParity":true', '"readParity":false'),
    output.replace('"foreignDenied":true', '"foreignDenied":false'),
    output.replace('"promptsAfterReplay":2', '"promptsAfterReplay":1'),
    output.replace('"promptsAfterRestart":2', '"promptsAfterRestart":3'),
    output.replace('"accountingUnchangedAfterRestart":true', '"accountingUnchangedAfterRestart":false')]) {
    expect(() => validateWorkflows(run, "worker", invalid)).toThrow()
  }
  expect(() => validateWorkflows(fresh(), "worker", output)).toThrow()
  expect(() => validateWorkflows(run, "bun", output)).toThrow()
})
