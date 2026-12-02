import { scriptedFixturePlugin } from "./provider"
import { fixtureFiles } from "../../comparison/fixtures"
import { lightMarker, nativeMarker } from "./writer-fixture"

const startProgram = `
  const head = JSON.parse(await tools.workspace_head({}));
  const job = JSON.parse(await tools.native_writer_start({revisionID:head.revisionID}));
  if (job.status !== "queued" || !job.requestID) throw new Error("Native writer was not durably queued");
  return JSON.stringify({requestID:job.requestID,inputRevision:job.inputRevision});
`

function continuation(text: string, continueAfterRevoke: boolean) {
  const start = JSON.parse(text)
  if (start.publishedRevision || start.nativeOutcome) return undefined
  if (typeof start.requestID !== "string" || typeof start.inputRevision !== "string") {
    throw new Error("Native writer start receipt is incomplete")
  }
  const expected = fixtureFiles.ledger["src/index.ts"] + nativeMarker
  const revokedFollowup = continueAfterRevoke ? `
      const head = JSON.parse(await tools.workspace_head({}));
      if (head.revisionID !== ${JSON.stringify(start.inputRevision)}) throw new Error("Revoked native output changed the Stow head");
      const source = JSON.parse(await tools.workspace_read_file({revisionID:head.revisionID,path:"src/index.ts"}));
      const edit = JSON.parse(await tools.workspace_edit_files({expectedRevision:head.revisionID,edits:[
        {path:"src/index.ts",text:source.text + ${JSON.stringify(lightMarker)}}
      ]}));
      if (edit.status !== "committed") throw new Error("Light writer was blocked after native revocation");
      return JSON.stringify({requestID:job.requestID,inputRevision:job.inputRevision,nativeOutcome:job.nativeOutcome,finalRevision:edit.revisionID});
    ` : `return JSON.stringify({requestID:job.requestID,inputRevision:job.inputRevision,nativeOutcome:job.nativeOutcome});`
  return `
    const job = JSON.parse(await tools.native_writer_result({requestID:${JSON.stringify(start.requestID)}}));
    if (job.status === "finished" && (job.nativeOutcome === "revoked" || job.nativeOutcome === "stale")) {
      ${revokedFollowup}
    }
    if (job.status !== "published") throw new Error("Native writer result: " + JSON.stringify(job));
    const revisionID = job.publishedRevision;
    const source = JSON.parse(await tools.workspace_read_file({revisionID,path:"src/index.ts"}));
    const deleted = JSON.parse(await tools.workspace_read_file({revisionID,path:"src/cli.ts"}));
    if (!source.executable || source.text !== ${JSON.stringify(expected)}) throw new Error("Native writer source differs");
    if (deleted.missing !== true) throw new Error("Native deletion was not published");
    return JSON.stringify({requestID:job.requestID,inputRevision:job.inputRevision,publishedRevision:revisionID,nativeOutcome:job.nativeOutcome});
  `
}

export function publicWriterProgram(storage: DurableObjectStorage, continueAfterRevoke = false) {
  return scriptedFixturePlugin(async () => {
    const n = (await storage.get<number>("publicWriter:modelCalls") ?? 0) + 1
    if (n > 3) throw new Error("Public writer fixture exceeded its fixed model budget")
    await storage.put("publicWriter:modelCalls", n)
    return n
  }, startProgram, undefined, {
    continuation: text => continuation(text, continueAfterRevoke),
    async beforeResponse(_attempt, _prompt, signal) {
      const rows = await storage.list<{ job?: { requestID?: string; inputRevision?: string } }>({ prefix: "nativeWriterHost:v1:", limit: 2 })
      const job = [...rows.values()][0]?.job
      if (!job || typeof job.requestID !== "string" || typeof job.inputRevision !== "string") return
      await storage.put("publicWriter:started", { requestID: job.requestID, inputRevision: job.inputRevision })
      const deadline = Date.now() + 90_000
      while (!await storage.get("publicWriter:continue")) {
        signal?.throwIfAborted()
        if (Date.now() > deadline) throw new Error("Public writer execution was not observed in time")
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    },
  })
}
