import { z } from "zod"
import { isEmbeddedSessionOwnerMetadata, SESSION_OWNER_KEY } from "../src/conversation/session-owner"
import { requireQuiet } from "./standalone-checkpoint"
import type { StandaloneConversationTransaction } from "./standalone-conversation-storage"
import { WORKSPACE_LIFECYCLE_OWNER_KEY, WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY } from "./standalone-workspace-lifecycle"
import { WORKSPACE_OWNERSHIP_BINDING_KEY } from "./standalone-workspace-ownership"

// Only a minimal embedded session with no local business history
// or external effects. Unknown rows (including future intent types) veto both observation and listener disposal.
const allowed = new Set([
  "state", SESSION_OWNER_KEY, WORKSPACE_LIFECYCLE_OWNER_KEY,
  WORKSPACE_OWNERSHIP_BINDING_KEY, WORKSPACE_LIFECYCLE_PENDING_INDEX_META_KEY,
])
const emptySession = z.strictObject({
  phase: z.literal("idle"), sessionID: z.string().min(1),
  pending: z.strictObject({}).optional(), seen: z.tuple([]).optional(), queue: z.tuple([]).optional(),
})

export async function requireIdleScope(tx: StandaloneConversationTransaction, sessionID: string) {
  emptySession.parse(await requireQuiet(tx, sessionID))
  const rows = await tx.list({ limit: allowed.size + 1 })
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, rows.get(SESSION_OWNER_KEY)) ||
    [...rows.keys()].some(key => !allowed.has(key))) throw new Error("Unverified disposable scope")
}
