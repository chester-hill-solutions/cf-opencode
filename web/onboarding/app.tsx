import { Button } from "@aboiteau/ui"
import type { SettingsState } from "../settings/use-settings"

export function SetupAction({ state, editing }: { state: SettingsState; editing: boolean }) {
  return (
    <Button type="submit" form="settings" pending={state.status === "saving"}
      pendingLabel="Saving…" isDisabled={state.pending || editing}>
      {state.dirty ? "Save and open conversation" : "Open new conversation"}
    </Button>
  )
}
