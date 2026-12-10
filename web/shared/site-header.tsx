import { BrandLockup } from "@aboiteau/ui"
import { signOut, useSession, type SessionState } from "./session"

export type Page = "home" | "workspace" | "onboarding" | "settings" | "ui-kit"

const pages = [
  { id: "home", href: "/", label: "Overview", public: true },
  { id: "workspace", href: "/workspace/", label: "Work", public: false },
  { id: "onboarding", href: "/onboarding/", label: "Get started", public: true },
  { id: "settings", href: "/settings/", label: "Settings", public: false },
] as const

/** Two-letter avatar text from the address; the address itself stays the label. */
export function accountInitials(email: string): string {
  const local = email.split("@")[0] ?? email
  const parts = local.split(/[._-]+/).filter(Boolean)
  const initials = parts.length > 1 ? (parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "") : local.slice(0, 2)
  return initials.toUpperCase() || "?"
}

/** Signed-in account menu: identity, app links, and a server-backed sign-out. */
export function AccountMenu({ email, onSignOut }: { email: string; onSignOut(): void }) {
  return (
    <details className="account-menu">
      <summary aria-label={`Account menu for ${email}`}>
        <span className="account-avatar" aria-hidden="true">
          {accountInitials(email)}
        </span>
        <span className="account-email">{email}</span>
      </summary>
      <div className="account-menu-panel">
        <p className="account-menu-email">{email}</p>
        <a href="/workspace/">Work</a>
        <a href="/settings/">Settings</a>
        <a href="/onboarding/">Get started</a>
        <button type="button" onClick={onSignOut}>
          Sign out
        </button>
      </div>
    </details>
  )
}

/**
 * Header markup for one session answer. The header is cosmetic: it renders
 * what /api/session said and never decides access on its own.
 */
export function SiteHeaderView({
  page,
  session,
  onSignOut = () => {},
}: {
  page: Page
  session: SessionState
  onSignOut?(): void
}) {
  const signedIn = session.status === "signed-in"
  // Auth awareness belongs to the app pages; the marketing home is static HTML
  // with no session client, so it keeps its full navigation.
  const authAware = page !== "home"
  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="app-header">
        <div className="app-header-inner">
          <a className="brand-link" href="/" aria-label="Aboiteau home">
            <BrandLockup />
          </a>
          <nav className="primary-nav" aria-label="Primary">
            {pages
              .filter((item) => !authAware || signedIn || item.public)
              .map(({ id, href, label }) => (
                <a key={id} href={href} aria-current={page === id ? "page" : undefined}>
                  {label}
                </a>
              ))}
            {authAware &&
              (signedIn ? (
                <AccountMenu email={session.session.user.email} onSignOut={onSignOut} />
              ) : session.status === "loading" ? (
                <span className="auth-slot" aria-hidden="true" />
              ) : (
                <a className="signin-link" href="/workspace/">
                  Sign In
                </a>
              ))}
          </nav>
        </div>
      </header>
    </>
  )
}

export function SiteHeader({ page }: { page: Page }) {
  const { refresh, ...session } = useSession()
  return (
    <SiteHeaderView
      page={page}
      session={session}
      onSignOut={() => {
        void signOut().catch(() => refresh(true))
      }}
    />
  )
}

export function SiteFooter() {
  return (
    <footer className="site-footer">
      <a href="/" className="brand-link">
        <BrandLockup />
      </a>
      <p>Coding work that outlasts the session.</p>
      <nav aria-label="Resources">
        <a href="/onboarding/">Get started</a>
        <a href="/ui-kit/">Design system</a>
        <a href="https://github.com/chester-hill-solutions/cf-opencode">Source & documentation ↗</a>
      </nav>
    </footer>
  )
}