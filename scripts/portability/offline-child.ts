// Compiled only for the disposable cold-start check. Each invocation gets a new HOME.
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../standalone-conversation-storage"

const [, , phase, state, nonce] = process.argv
if (!state || !nonce || (phase !== "write" && phase !== "reopen")) process.exit(2)

if (phase === "write") await provisionStandaloneConversationStorage(state)
const db = await openStandaloneConversationStorage(state, "offline-probe")
try {
  if (phase === "write") {
    await db.transaction(async tx => {
      await tx.put("receipt", nonce)
      await tx.put("wake", nonce)
    })
  }
  const result = await db.transaction(async tx => [
    await tx.get<string>("receipt"), await tx.get<string>("wake"),
  ])
  console.log(JSON.stringify(result))
} finally {
  await db.close()
}
