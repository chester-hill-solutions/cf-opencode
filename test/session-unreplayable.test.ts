import { describe, expect, it } from "vitest"
import { ConversationSessions } from "../src/conversation/sessions"
import type { ConversationSessionsOptions } from "../src/conversation/sessions"
import type { ConversationState } from "../src/state"

type WithClient = ConversationSessionsOptions["withClient"]
type Client = Parameters<Parameters<WithClient>[0]>[0]

/**
 * A session that still exists (lookup succeeds) but whose durable log can no
 * longer replay -- its sync marker fell behind the acknowledged cursor --
 * must not wedge every later turn. ensure() treats it as stale and creates
 * a replacement, the same path taken when OpenCode has lost the session.
 */
describe("ConversationSessions.ensure with an unreplayable session", () => {
  it("creates a replacement session when usage replay rejects the stored log", async () => {
    const patches: Array<Record<string, unknown>> = []
    const state = {
      sessionID: "ses_old",
      usageCursor: { sessionID: "ses_old", seq: 1732 },
      seen: [],
      pending: {},
    } as unknown as ConversationState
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
      usage: {
        refresh: async () => { throw new Error("durable session log sync marker is invalid") },
      },
      settings: async () => ({} as never),
      withClient: async <T,>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
    })

    const sessionID = await sessions.ensure("daily run", "http")

    expect(sessionID).toBe("ses_new")
    expect(created).toEqual(["ses_new"])
    expect(patches).toContainEqual(expect.objectContaining({
      sessionID: "ses_new",
      usageCursor: undefined,
      usageError: undefined,
    }))
  })

  it("reuses the stored session when replay succeeds", async () => {
    const state = {
      sessionID: "ses_old",
      seen: [],
      pending: {},
    } as unknown as ConversationState
    const client = {
      session: {
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID }),
        create: async () => { throw new Error("must not create") },
        switchModel: async () => undefined,
        context: async () => [],
      },
      model: { list: async () => ({ data: [] }) },
    } as unknown as Client
    const sessions = new ConversationSessions({
      store: {
        get: async () => state,
        patch: async () => undefined,
      } as never,
      upgrades: { hasPending: async () => false },
      prepare: async () => undefined,
      usage: { refresh: async () => undefined },
      settings: async () => ({} as never),
      withClient: async <T,>(fn: (value: Client) => Promise<T>): Promise<T> => fn(client),
    })

    expect(await sessions.ensure("daily run", "http")).toBe("ses_old")
  })
})
