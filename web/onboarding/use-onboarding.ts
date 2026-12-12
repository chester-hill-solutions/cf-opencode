import { useEffect } from "react"
import { useSettings } from "../settings/use-settings"

const newConversation = "/workspace/?new=1"

/** Navigation happens only after the save is acknowledged and the dirty guard is released. */
export function useOnboarding() {
  const state = useSettings()
  /**
   * @effect Open an empty conversation after a successful settings save.
   * @effect-deps state.status, state.dirty
   * @effect-side-effects Navigate once after the unsaved changes guard is removed.
   * @effect-why-not-loader Navigation depends on the response to the submitted form.
   */
  useEffect(() => {
    if (state.status === "saved" && !state.dirty) window.location.assign(newConversation)
  }, [state.status, state.dirty])

  function continueSetup() {
    if (!state.loaded || state.pending || state.error?.conflict) return
    if (state.dirty) void state.save()
    else window.location.assign(newConversation)
  }
  return { state, continueSetup }
}
