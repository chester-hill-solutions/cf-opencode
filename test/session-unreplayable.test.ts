import { describe, expect, it } from "vitest"
import { ConversationSessions } from "../src/conversation/sessions"
import type { ConversationSessionsOptions } from "../src/conversation/sessions"
import type { ConversationState } from "../src/state"
import { DurableLogUnreplayable } from "../src/conversation/usage"

type WithClient = ConversationSessionsOptions["withClient"]
type Client = Parameters<Parameters<WithClient>[0]>[0]

function harness(refresh: () => Promise<void>, state: ConversationState) {
  const patches: Array<Record<string, unknown>> = []
  const created: string[] = []
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
      create: async () => { created.push("ses_new"); return { id: "ses_new" } },
      switchModel: async () => undefined,
      context: async () => [],
    },
    model: { list: async () => ({ data: [] }) },
  } as unknown as Client
  const sessions = new ConversationSessions({
    store: {
      get: async () => state,
      patch: async (next: Record<string, unknown>) => {
        patches.push(next)
        Object.assign(state, next)
      },
    } as never,
    upgrades: { hasPending: async () => false },
    prepare: async () => undefined,
    usage: { refresh },
    settings: async () => ({} as never),
    withClient: async <T,>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
  })
  return { sessions, patches, created, state }
}

function stored(): ConversationState {
  return {
    sessionID: "ses_old",
    usageCursor: { sessionID: "ses_old", seq: 1732 },
    seen: [],
    pending: {},
  } as unknown as ConversationState
}

/**
 * A session that still exists (lookup succeeds) but whose durable log can no
 * longer replay -- its sync marker fell behind the acknowledged cursor --
 * must not wedge every later turn. ensure() treats it as stale and creates
 * a replacement, the same path taken when OpenCode has lost the session.
 * A transient or unknown failure must never be mistaken for that proof.
 */
describe("ConversationSessions.ensure with an unreplayable session", () => {
  it("creates a replacement session when usage replay proves the durable log unreplayable", async () => {
    const state = stored()
    const { sessions, patches, created } = harness(async () => {
      throw new DurableLogUnreplayable("durable session log sync marker is invalid")
    }, state)

    const sessionID = await sessions.ensure("daily run", "http")

    expect(sessionID).toBe("ses_new")
    expect(created).toEqual(["ses_new"])
    expect(patches).toContainEqual(expect.objectContaining({
      sessionID: "ses_new",
      usageCursor: undefined,
      usageError: undefined,
    }))
  })

  it("keeps the stored session when replay fails transiently", async () => {
    const state = stored()
    const { sessions, patches, created } = harness(async () => {
      throw new Error("Network connection lost")
    }, state)

    await expect(sessions.ensure("daily run", "http")).rejects.toThrow("Network connection lost")

    expect(created).toEqual([])
    expect(patches).toEqual([])
    expect(state.sessionID).toBe("ses_old")
  })

  it("surfaces an unknown replay failure rather than replacing the session", async () => {
    const state = stored()
    const failure = new Error("usage report was rejected: 500")
    const { sessions, patches, created } = harness(async () => { throw failure }, state)

    await expect(sessions.ensure("daily run", "http")).rejects.toBe(failure)

    expect(created).toEqual([])
    expect(patches).toEqual([])
    expect(state.sessionID).toBe("ses_old")
  })

  it("reuses the stored session when replay succeeds", async () => {
    const state = stored()
    const { sessions, patches, created } = harness(async () => undefined, state)

    expect(await sessions.ensure("daily run", "http")).toBe("ses_old")
    expect(created).toEqual([])
    expect(patches).toEqual([])
  })
})
