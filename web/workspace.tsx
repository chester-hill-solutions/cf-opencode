import { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { WorkspaceApp } from "./workspace/app"
import { WorkRunClaim } from "./workspace/work-run-claim"
import { workRunTarget } from "./workspace/work-run-claim-data"

function WorkspaceEntry() {
  const [target, setTarget] = useState(() => workRunTarget(window.location.hash))

  /**
   * @effect Keep the Work entry in sync with browser navigation between claim, result and workspace.
   * @effect-deps none
   * @effect-side-effects Listen to same-document fragment navigation.
   * @effect-why-not-loader The browser never sends the fragment to the Worker.
   */
  useEffect(() => {
    const readTarget = () => setTarget(workRunTarget(window.location.hash))
    window.addEventListener("hashchange", readTarget)
    return () => window.removeEventListener("hashchange", readTarget)
  }, [])

  if (/^\/chat\/?$/.test(window.location.pathname)) return <WorkspaceApp chat />
  return target ? <WorkRunClaim key={`${target.kind}:${target.id}`} target={target} /> : <WorkspaceApp />
}

createRoot(document.getElementById("root")!).render(<WorkspaceEntry />)
