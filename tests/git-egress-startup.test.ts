import { expect, test } from "bun:test"
import { installGitEgress } from "../src/git-egress-startup"

test("installs the fixed git host and returns a scoped grant", async () => {
  let host = ""
  let binding: { fetch(request: Request): Promise<Response> } | undefined
  const ctx = { exports: { GitEgress: ({ props }: { props: unknown }) => ({ props }) } }
  const token = await installGitEgress(ctx, {
    async interceptOutboundHttp(nextHost: string, next: { fetch(request: Request): Promise<Response> }) { host = nextHost; binding = next },
  } as never, "tenant:t:agent:a:C1:1")
  expect(host).toBe("git.aboiteau")
  expect(token).toMatch(/^gpx_[0-9a-f]{64}$/)
  expect((binding as unknown as { props: { scope: { conversationID: string; operation: string } } }).props.scope)
    .toMatchObject({ conversationID: "tenant:t:agent:a:C1:1", operation: "fetch" })
})

test("is inert when the runtime or entrypoint is unavailable", async () => {
  expect(await installGitEgress({ exports: {} }, { interceptOutboundHttp: async () => {} } as never, "k")).toBeUndefined()
  expect(await installGitEgress({ exports: { GitEgress: () => ({}) } }, {} as never, "k")).toBeUndefined()
})
