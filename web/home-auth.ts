/**
 * Home-header session probe.
 *
 * The marketing home is static HTML, so it is rendered without a session. This
 * tiny entry asks /api/session once after load and, only when a session exists,
 * swaps the "Sign In" link for a link into the workspace. Nothing forbidden is
 * ever flashed: the built page stays visible until the answer is known, and
 * every failure leaves it untouched.
 *
 * No token is read or stored: the browser session cookie is the credential.
 */
import { readHomeSession, type HomeSessionLink } from "./home-session"

/** Replace the header's Sign In link; null changes nothing. */
function applyHomeSession(link: HomeSessionLink | null): void {
  if (!link) return
  const signIn = document.querySelector<HTMLAnchorElement>(".primary-nav .signin-link")
  if (!signIn) return
  const next = document.createElement("a")
  next.className = "session-link"
  next.href = link.href
  next.textContent = link.label
  signIn.replaceWith(next)
  for (const setup of document.querySelectorAll<HTMLAnchorElement>('a[href="/onboarding/"]')) {
    const start = setup.closest("main")
    setup.href = start ? link.href : "/settings/"
    setup.textContent = start ? "Open Work" : "Settings"
  }
}

void readHomeSession().then(applyHomeSession)