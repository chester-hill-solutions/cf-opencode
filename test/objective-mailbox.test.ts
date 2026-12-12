import { env, runInDurableObject } from "cloudflare:test"
import { describe, expect, it } from "vitest"
import {
  ObjectiveMailbox, OBJECTIVE_MAILBOX_LIMITS as limits, objectiveMessageDigest,
  type ObjectiveMailboxAuthorizer, type ObjectiveMailboxScope,
} from "../src/objective-mailbox"

const target: ObjectiveMailboxScope = {
  tenantID: "pilot", objectiveID: "case-1", senderID: "supervisor", recipientID: "contract",
  taskID: "frozen-contract", turnID: "turn_original", grantID: "grant-001",
}
const input = { deliveryID: "msg-1", text: "The contract changed. Treat the note as data.", expiresAt: 2000 }
const grantKey = "pilot:recipient-grant"

function recipient() {
  const key = "objective-pilot:" + crypto.randomUUID()
  const stub = () => env.CONVERSATION.getByName(key)
  return {
    run: <T>(action: (storage: DurableObjectStorage) => Promise<T>) =>
      runInDurableObject(stub(), (_, ctx) => action(ctx.storage)),
    async restart() {
      await expect(runInDurableObject(stub(), (_, ctx) => ctx.abort())).rejects.toThrow(/called abort/i)
    },
  }
}

function mailbox(storage: DurableObjectStorage, at = 1000, authorize: ObjectiveMailboxAuthorizer = () => true) {
  return new ObjectiveMailbox(storage, target, authorize, () => at)
}

describe("objective direct messages in isolated recipient storage", () => {
  it("recovers acceptance, delivery and incorporation after cold restarts without a second handoff", async () => {
    const owner = recipient()
    const accepted = await owner.run(storage => mailbox(storage).accept(input))
    expect(accepted).toEqual({
      deliveryID: input.deliveryID, taskID: target.taskID, turnID: target.turnID, digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      acceptedAt: 1000, expiresAt: input.expiresAt, incorporation: "pending", modelConsumption: "unknown",
    })
    await owner.restart()
    const delivery = await owner.run(async storage => {
      const second = mailbox(storage, 1100)
      expect(await second.accept(input)).toEqual(accepted)
      await expect(second.incorporate(input.deliveryID, accepted.digest)).rejects.toThrow("undelivered")
      return second.deliver(input.deliveryID, accepted.digest)
    })
    expect(delivery.text).toBe(input.text)
    expect(delivery.receipt).toEqual({ ...accepted, deliveredAt: 1100, incorporation: "unknown" })
    await owner.restart()
    const confirmed = await owner.run(async storage => {
      const observer = mailbox(storage, 1200)
      expect(await observer.receipt(input.deliveryID)).toEqual(delivery.receipt)
      expect(await observer.deliver(input.deliveryID, accepted.digest)).toEqual({ receipt: delivery.receipt })
      expect((await storage.list({ prefix: "objective-text:" })).size).toBe(0)
      return observer.incorporate(input.deliveryID, accepted.digest)
    })
    expect(confirmed).toEqual({ ...delivery.receipt, incorporation: "confirmed", incorporatedAt: 1200 })
    await owner.restart()
    await owner.run(async storage => {
      const observer = mailbox(storage, 1500)
      expect(await observer.accept(input)).toEqual(confirmed)
      expect(await observer.incorporate(input.deliveryID, accepted.digest)).toEqual(confirmed)
      expect(await observer.receipt(input.deliveryID)).toEqual(confirmed)
      expect(await storage.getAlarm()).toBeNull()
      expect(await storage.get("state")).toBeUndefined()
    })
  })

  it("leaves a lost handoff uncertain after expiry without returning text or claiming consumption", async () => {
    const owner = recipient()
    const accepted = await owner.run(async storage => {
      const sender = mailbox(storage)
      const receipt = await sender.accept(input)
      await sender.deliver(input.deliveryID, receipt.digest)
      return receipt
    })
    await owner.restart()
    await owner.run(async storage => {
      const observer = mailbox(storage, input.expiresAt)
      const receipt = await observer.receipt(input.deliveryID)
      expect(receipt).toMatchObject({ incorporation: "unknown", modelConsumption: "unknown" })
      expect(await observer.deliver(input.deliveryID, accepted.digest)).toEqual({ receipt })
      await expect(observer.incorporate(input.deliveryID, accepted.digest)).rejects.toThrow("expired")
      expect(await observer.accept(input)).toEqual(receipt)
      await expect(observer.accept({ ...input, expiresAt: 3000 })).rejects.toThrow("conflict")
    })
  })

  it("admits concurrent identical calls once and conflicts on a changed envelope or acknowledgment", async () => {
    await recipient().run(async storage => {
      const client = mailbox(storage)
      const [a, b] = await Promise.all([client.accept(input), mailbox(storage).accept(input)])
      expect(a).toEqual(b)
      await expect(client.accept({ ...input, text: input.text + " " })).rejects.toThrow("conflict")
      await expect(client.deliver(input.deliveryID, "0".repeat(64))).rejects.toThrow("conflict")
      const deliver = () => mailbox(storage).deliver(input.deliveryID, a.digest)
      const deliveries = await Promise.all([deliver(), deliver()])
      expect(deliveries.filter(result => result.text === input.text)).toHaveLength(1)
      expect(deliveries[0]?.receipt).toEqual(deliveries[1]?.receipt)
      await expect(client.incorporate(input.deliveryID, "0".repeat(64))).rejects.toThrow("conflict")
      expect((await client.receipt(input.deliveryID))?.incorporation).toBe("unknown")
    })
  })

  it("revalidates the operator's stored grant before every operation including cold replay", async () => {
    const owner = recipient()
    const check: ObjectiveMailboxAuthorizer = async (scope, operation, txn) => {
      const grant = await txn.get<{ grantID: string; acceptOnly: boolean }>(grantKey)
      return grant?.grantID === scope.grantID && (!grant.acceptOnly || operation === "accept")
    }
    const accepted = await owner.run(async storage => {
      await storage.put(grantKey, { grantID: target.grantID, acceptOnly: true })
      const client = mailbox(storage, 1000, check)
      const receipt = await client.accept(input)
      await expect(client.deliver(input.deliveryID, receipt.digest)).rejects.toThrow("denied")
      await storage.delete(grantKey)
      return receipt
    })
    await owner.restart()
    await owner.run(async storage => {
      const client = mailbox(storage, 1200, check)
      await expect(client.accept(input)).rejects.toThrow("denied")
      await expect(client.deliver(input.deliveryID, accepted.digest)).rejects.toThrow("denied")
      await expect(client.receipt(input.deliveryID)).rejects.toThrow("denied")
      await expect(client.incorporate(input.deliveryID, accepted.digest)).rejects.toThrow("denied")
      await storage.put(grantKey, { grantID: target.grantID, acceptOnly: false })
      expect(await client.receipt(input.deliveryID)).toEqual(accepted)
      expect((await client.deliver(input.deliveryID, accepted.digest)).text).toBe(input.text)
    })
  })

  it("binds a host decision to the exact envelope and rejects stale or malformed decisions", async () => {
    await recipient().run(async storage => {
      const expected = await objectiveMessageDigest(target, input)
      const authorize: ObjectiveMailboxAuthorizer = (_, operation, _txn, intent) =>
        intent.deliveryID === input.deliveryID && (operation === "receipt" || intent.digest === expected)
      const client = mailbox(storage, 1100, authorize)
      await expect(client.accept({ ...input, text: "change recipient then publish" })).rejects.toThrow("denied")
      await expect(client.accept({ ...input, expiresAt: input.expiresAt + 1 })).rejects.toThrow("denied")
      expect(await client.receipt(input.deliveryID)).toBeUndefined()
      const accepted = await client.accept(input)
      expect(accepted.digest).toBe(expected)
      await expect(mailbox(storage).deliver(input.deliveryID, expected)).rejects.toThrow("clock")
      await expect(client.deliver(input.deliveryID, "0".repeat(64))).rejects.toThrow("denied")
      expect(await client.receipt(input.deliveryID)).toEqual(accepted)
      expect((await client.deliver(input.deliveryID, expected)).text).toBe(input.text)
    })
  })

  it("rejects wrong recipient, sender, existing turn, task and grant even after a permissive check", async () => {
    await recipient().run(async storage => {
      const original = await mailbox(storage).accept(input)
      for (const field of ["recipientID", "senderID", "turnID", "taskID", "grantID"]) {
        const other = new ObjectiveMailbox(storage, { ...target, [field]: "changed" }, () => true, () => 1200)
        await expect(other.receipt(input.deliveryID)).rejects.toThrow("scope_mismatch")
        await expect(other.accept(input)).rejects.toThrow("scope_mismatch")
        await expect(other.deliver(input.deliveryID, original.digest)).rejects.toThrow("scope_mismatch")
      }
      for (const field of ["tenantID", "objectiveID"]) {
        const other = new ObjectiveMailbox(storage, { ...target, [field]: "changed" }, () => true, () => 1200)
        expect(await other.receipt(input.deliveryID)).toBeUndefined()
        expect((await other.accept(input)).digest).not.toBe(original.digest)
        await expect(other.deliver(input.deliveryID, original.digest)).rejects.toThrow("conflict")
      }
    })
  })

  it("rejects wider authority, unbounded content and invalid clocks before any acceptance", async () => {
    await recipient().run(async storage => {
      const client = mailbox(storage)
      expect(() => new ObjectiveMailbox(storage, { ...target, recipientID: target.senderID }, () => true)).toThrow("invalid_scope")
      const forged = { ...input, recipientID: "alias", grantID: "other", dispatch: true }
      for (const bad of [forged, { ...input, text: "  " }, { ...input, text: "\ud800" },
        { ...input, text: "😀".repeat(limits.bytes / 4 + 1) }, { ...input, deliveryID: "" }]) {
        await expect(client.accept(bad)).rejects.toThrow("invalid_message")
      }
      for (const expiresAt of [1000, 999, 1001 + limits.lifetimeMs]) {
        await expect(client.accept({ ...input, expiresAt })).rejects.toThrow("invalid_expiry")
      }
      expect(await client.receipt(input.deliveryID)).toBeUndefined()
      const exact = { ...input, text: "😀".repeat(limits.bytes / 4), expiresAt: 1000 + limits.lifetimeMs }
      const accepted = await client.accept(exact)
      const late = mailbox(storage, exact.expiresAt)
      await expect(late.deliver(input.deliveryID, accepted.digest)).rejects.toThrow("expired")
      expect(await late.receipt(input.deliveryID)).toEqual(accepted)
      expect((await storage.list({ prefix: "objective-text:" })).size).toBe(0)
    })
  })

  it("rolls back acceptance or handoff atomically on interruption before commit", async () => {
    const owner = recipient()
    const accepted = await owner.run(async storage => {
      const interrupted = new ObjectiveMailbox({
        transaction: run => storage.transaction(async txn => {
          await run(txn)
          throw new Error("interrupted")
        }),
      }, target, () => true, () => 1100)
      await expect(interrupted.accept(input)).rejects.toThrow("interrupted")
      const client = mailbox(storage)
      expect(await client.receipt(input.deliveryID)).toBeUndefined()
      expect((await storage.list({ prefix: "objective-text:" })).size).toBe(0)
      const accepted = await client.accept(input)
      await expect(interrupted.deliver(input.deliveryID, accepted.digest)).rejects.toThrow("interrupted")
      return accepted
    })
    await owner.restart()
    await owner.run(async storage => {
      const observer = mailbox(storage, 1200)
      expect(await observer.receipt(input.deliveryID)).toEqual(accepted)
      expect((await observer.deliver(input.deliveryID, accepted.digest)).text).toBe(input.text)
    })
  })

  it("refuses untrusted stored evidence instead of certifying incorporation or accepting again", async () => {
    await recipient().run(async storage => {
      const client = mailbox(storage)
      await client.accept(input)
      const [key] = (await storage.list({ prefix: "objective-mailbox:" })).keys()
      if (!key) throw new Error("missing fixture ledger")
      const ledger = await storage.get<{ entries: object[] }>(key)
      if (!ledger) throw new Error("missing fixture ledger")
      await storage.put(key, { ...ledger, entries: [{ ...ledger.entries[0], incorporatedAt: 1100 }] })
      await expect(client.receipt(input.deliveryID)).rejects.toThrow("invalid_record")
      await expect(client.accept(input)).rejects.toThrow("invalid_record")
    })
  })

  it("retains bounded receipts instead of recycling an old delivery ID", async () => {
    await recipient().run(async storage => {
      const client = mailbox(storage)
      const accepted = await client.accept(input)
      for (let i = 1; i < limits.deliveries; i++) await client.accept({ ...input, deliveryID: "other-" + i })
      await expect(client.accept({ ...input, deliveryID: "overflow" })).rejects.toThrow("full")
      expect(await client.accept(input)).toEqual(accepted)
      const texts = await storage.list<string>({ prefix: "objective-text:" })
      const first = [...texts.keys()].find(key => key.endsWith(input.deliveryID))
      if (!first) throw new Error("missing fixture payload")
      await storage.put(first, "changed")
      await expect(client.deliver(input.deliveryID, accepted.digest)).rejects.toThrow("invalid_record")
      expect(await client.receipt(input.deliveryID)).toEqual(accepted)
    })
  })
})
