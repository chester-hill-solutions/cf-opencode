import { it } from "vitest"
import { runObjectiveLifecycle } from "./helpers/objective-execution-lifecycle"

it("recovers both pinned receipts with split grants after eviction and one dropped acknowledgement", async ({ task }) => {
  const { witness } = await runObjectiveLifecycle()
  Object.assign(task.meta, { pilotEvidence: witness })
}, 30_000)
