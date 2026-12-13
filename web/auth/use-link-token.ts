import { useEffect, useState } from "react"

/** Keep one email link in this page only, including while the user types a new password. */
export function useLinkToken() {
  const [token] = useState(() => new URLSearchParams(window.location.search).get("token") ?? "")
  /**
   * @effect Strip the sensitive URL on mount without navigating.
   * @effect-deps none
   * @effect-side-effects Replace the current browser history entry.
   * @effect-why-not-loader These static pages have no server loader.
   */
  useEffect(() => {
    if (window.location.search) window.history.replaceState(null, "", window.location.pathname)
  }, [])
  return token
}
