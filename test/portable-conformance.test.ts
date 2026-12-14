import { env, evictDurableObject, runInDurableObject } from "cloudflare:test"
import { expect, inject, it } from "vitest"
import { challenge, expected, fresh, marker } from "../bench/hybrid/conformance/contract"
import { exercise, type Intent } from "../bench/hybrid/conformance/scenario"
import { workspaceObjects } from "./helpers/hybrid-object-store"

declare module "vitest" {
  interface ProvidedContext { editRun?: string }
}

it("recovers one exact scoped edit after a lost acknowledgement in workerd", async () => {
  const paired = inject("editRun")
  const run = paired ? challenge(paired) : fresh()
  const stub = env.CONVERSATION.getByName(run.operation)
  const evidence = await exercise({
    host: "worker", objects: workspaceObjects("scoped-edit/" + run.operation + "/"),
    ledger: { transaction: callback => runInDurableObject(stub, (_, ctx) => ctx.storage.transaction(callback)) },
    restart: () => evictDurableObject(stub),
    receipts: () => runInDurableObject(stub, async (_, ctx) =>
      [...(await ctx.storage.list<Intent>({ prefix: "workspace-tool:v1:" })).values()]),
  }, run)
  expect(evidence).toEqual(await expected(run, "worker"))
  if (paired) console.log(marker + JSON.stringify(evidence))
})
