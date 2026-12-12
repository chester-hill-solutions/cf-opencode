import { Button } from "@aboiteau/ui"
import type { SettingsState } from "../settings/use-settings"

export function SetupAction({ state, editing, reviewModel }: { state: SettingsState; editing: boolean; reviewModel: boolean }) {
  if (reviewModel) return (
    <Button type="button" isDisabled={editing || state.pending}
      onPress={() => document.getElementById("model-runtime")?.focus()}>
      Review unavailable model
    </Button>
  )
  return (
    <Button type="submit" form="settings" pending={state.status === "saving"}
      pendingLabel="Saving…" isDisabled={state.pending || editing}>
      {state.dirty ? "Save and open conversation" : "Open new conversation"}
    </Button>
  )
}
