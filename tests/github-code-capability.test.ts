import { describe, expect, test } from "bun:test"
import { parseGithubCodeConnection } from "../src/agent-github-contract"
import { readGitHubReviewEvidenceCapability } from "../src/credential-read"
import type { SettingsHandle } from "../src/vault"

const repository = "https://github.com/owner/repo"
const legacy = {
  revision: "initial",
  connection: { login: "fixture", resource: "owner/repo", verifiedAt: 1_700_000_000_000 },
}

function settings(handler: (url: string) => Promise<Response> | Response, calls: string[] = []): SettingsHandle {
  return {
    fetch: async (input) => {
      const url = input instanceof Request ? input.url : String(input)
      calls.push(url)
      return handler(url)
    },
  }
}

describe("code connection review-evidence capability", () => {
  test("loads legacy metadata without the opt-in field as disabled", async () => {
    expect(parseGithubCodeConnection(legacy)).toEqual({ ...legacy, reviewEvidence: false })
    const calls: string[] = []
    const capability = await readGitHubReviewEvidenceCapability(
      settings(() => Response.json(legacy), calls), repository,
    )
    expect(capability).toEqual({ enabled: false, login: "fixture" })
    expect(calls).toEqual(["https://settings/github/code"])
    expect(parseGithubCodeConnection({ ...legacy, reviewEvidence: true }))
      .toEqual({ ...legacy, reviewEvidence: true })
  })

  test("returns undefined for missing, mismatched, malformed or unreadable metadata", async () => {
    const cases: Array<() => Promise<Response> | Response> = [
      () => Response.json({ revision: "initial", connection: null, reviewEvidence: true }),
      () => Response.json({ ...legacy, connection: { ...legacy.connection, resource: "owner/other" }, reviewEvidence: true }),
      () => Response.json({ ...legacy, reviewEvidence: "yes" }),
      () => Response.json({ ...legacy, connection: { ...legacy.connection, verifiedAt: 0 }, reviewEvidence: true }),
      () => Response.json({ error: "unavailable" }, { status: 503 }),
      () => new Response("not-json"),
      () => { throw new Error("settings unavailable") },
    ]
    for (const handler of cases) {
      expect(await readGitHubReviewEvidenceCapability(settings(handler), repository)).toBeUndefined()
    }
    expect(await readGitHubReviewEvidenceCapability(settings(() => Response.json(legacy)), "https://gitlab.com/owner/repo"))
      .toBeUndefined()
    expect(parseGithubCodeConnection({ ...legacy, extra: true })).toBeUndefined()
    expect(parseGithubCodeConnection({ ...legacy, reviewEvidence: "yes" })).toBeUndefined()
  })

  test("reads an explicitly enabled same-repository capability", async () => {
    const enabled = { ...legacy, reviewEvidence: true }
    expect(await readGitHubReviewEvidenceCapability(settings(() => Response.json(enabled)), repository))
      .toEqual({ enabled: true, login: "fixture" })
  })
})
