import { createRoot } from "react-dom/client"
import { SettingsApp } from "./settings/app"
import { InvitationPage } from "./settings/invitation-page"
import { parseInvitation } from "./settings/workspace-invite"

const entry = document.getElementById("root")
if (!entry) throw new Error("Settings root missing")
const root = createRoot(entry)
const fragment = window.location.hash
if (fragment.startsWith("#invite=")) {
  window.history.replaceState(null, "", window.location.pathname)
  root.render(<InvitationPage invitation={parseInvitation(fragment)} />)
} else {
  root.render(<SettingsApp />)
}
// Pasting a link into an open Settings tab otherwise changes only the fragment.
// A normal reload also honours the draft guard before replacing the current view.
window.addEventListener("hashchange", () => {
  if (window.location.hash.startsWith("#invite=")) window.location.reload()
})
