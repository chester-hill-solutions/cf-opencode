import { useEffect } from "react"
import type { SettingsState } from "../settings/use-settings"

const newConversation = "/workspace/?new=1"

/** Use the same settings editor, with a one-time handoff to a new conversation. */
export function useOnboarding(state: SettingsState) {
  const setup = new URLSearchParams(window.location.search).get("setup") === "1"
  /**
   * @effect Open an empty conversation after a successful setup save.
   * @effect-deps setup, state.status, state.dirty
   * @effect-side-effects Navigate once after the unsaved changes guard is removed.
   * @effect-why-not-loader Navigation depends on the response to the submitted form.
   */
  useEffect(() => {
    if (setup && state.status === "saved" && !state.dirty) window.location.assign(newConversation)
  }, [setup, state.status, state.dirty])

  function submit() {
    if (!state.loaded || state.pending || state.error?.conflict) return
    if (state.dirty) void state.save()
    else if (setup) window.location.assign(newConversation)
  }
  return { setup, submit }
}
