import { describe, expect, test } from "bun:test"
import { handleTicketIntake, isTicketIntakePath, type TicketIntakePorts } from "../src/conversation/ticket-intake-work"
import { TICKET_INTAKE_ADMISSION_PATH, parseTicketIntake } from "../src/ticket-intake"

const REPOSITORY = "https://github.com/chester-hill-solutions/callcaster"
const KEY = "ticket-intake"

const parsedIntake = parseTicketIntake({
  action: "opened",
  repository: { id: 7, full_name: "chester-hill-solutions/callcaster" },
  issue: {
    number: 3811, title: "A reproducible defect", body: "Steps",
    html_url: `${REPOSITORY}/issues/3811`, user: { login: "reporter" }, labels: [],
  },
}, REPOSITORY)
if (!parsedIntake) throw new Error("fixture did not parse")
const intake = parsedIntake

function storage(seed: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(seed))
  const transaction = async <T>(task: (txn: { get<T>(key: string): Promise<T | undefined>; put(key: string, value: unknown): Promise<void> }) => Promise<T>) =>
    task({
      get: async <U>(key: string) => values.get(key) as U | undefined,
      put: async (key: string, value: unknown) => { values.set(key, value) },
    })
  return {
    values,
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { values.set(key, value) },
    transaction,
  }
}

function ports(options: { bound?: string; outcome?: "enqueued" | "full"; seed?: Record<string, unknown> } = {}) {
  const queue: Array<{ text: string }> = []
  const fake = storage(options.seed)
  return {
    queue,
    ports: {
      storage: fake as unknown as TicketIntakePorts["storage"],
      store: { get: async () => ({ workspaceRepository: options.bound === undefined ? undefined : { repository: options.bound, baseBranch: "main", workingBranch: "aboiteau/work" } }) } as never,
      admissions: {
        withLock: async <T>(task: () => Promise<T>) => task(),
        enqueueOwned: async (text: string) => {
          if ((options.outcome ?? "enqueued") === "full") return { kind: "full" }
          queue.push({ text })
          return { kind: "enqueued" }
        },
      } as never,
      key: KEY,
    },
  }
}

function request(body?: unknown, method = "POST") {
  return new Request(`https://conversation${TICKET_INTAKE_ADMISSION_PATH}`, {
    method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  })
}

describe("ticket intake admission", () => {
  test("routes only its own path", () => {
    expect(isTicketIntakePath(TICKET_INTAKE_ADMISSION_PATH)).toBe(true)
    expect(isTicketIntakePath("/workspace/publish")).toBe(false)
  })

  test("enqueues one turn for a bound repository and replays the same receipt", async () => {
    const { ports: fake, queue } = ports({ bound: REPOSITORY })
    const first = await handleTicketIntake(request(intake), fake)
    expect(first.status).toBe(202)
    expect(queue).toHaveLength(1)
    const receipt = await first.json() as { turnID: string; conversationKey: string }
    expect(receipt.conversationKey).toBe(KEY)

    const replay = await handleTicketIntake(request(intake), fake)
    expect(replay.status).toBe(202)
    expect(await replay.json()).toMatchObject({ turnID: receipt.turnID, replayed: true })
    expect(queue).toHaveLength(1)
  })

  test("refuses an unbound or different workspace without queueing", async () => {
    for (const bound of [undefined, "https://github.com/acme/other"]) {
      const { ports: fake, queue } = ports({ bound })
      expect((await handleTicketIntake(request(intake), fake)).status).toBe(409)
      expect(queue).toHaveLength(0)
    }
  })

  test("returns 503 when the queue refuses the turn", async () => {
    const { ports: fake, queue } = ports({ bound: REPOSITORY, outcome: "full" })
    expect((await handleTicketIntake(request(intake), fake)).status).toBe(503)
    expect(queue).toHaveLength(0)
  })

  test("rejects an invalid record and a wrong method", async () => {
    const { ports: fake } = ports({ bound: REPOSITORY })
    expect((await handleTicketIntake(request({ repository: REPOSITORY }), fake)).status).toBe(400)
    expect((await handleTicketIntake(request(undefined, "DELETE"), fake)).status).toBe(405)
  })

  test("reports an existing receipt by issue number", async () => {
    const { ports: fake } = ports({ bound: REPOSITORY, seed: { "ticketIntakeTurn:ticket-intake:3811": "turn-1" } })
    const response = await handleTicketIntake(new Request(`https://conversation${TICKET_INTAKE_ADMISSION_PATH}?issue=3811`), fake)
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({ turnID: "turn-1" })
    expect((await handleTicketIntake(new Request(`https://conversation${TICKET_INTAKE_ADMISSION_PATH}?issue=9`), fake)).status).toBe(404)
  })
})
