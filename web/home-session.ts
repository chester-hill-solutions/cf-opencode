/**
 * Home-header session decision.
 *
 * Kept free of DOM types so the test project (no DOM lib) can cover it: the
 * tiny entry in home-auth.ts performs the header swap.
 */

export type HomeSessionLink = { href: string; label: string }

/** A link into the app for a valid session answer, or null for anything else. */
export function homeSessionLink(value: unknown): HomeSessionLink | null {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  const user = record.user && typeof record.user === "object" ? (record.user as Record<string, unknown>) : {}
  return typeof user.email === "string" && user.email.length > 0
    ? { href: "/workspace/", label: "Work" }
    : null
}

/** Probe the session; a 401, unreadable answer or network failure is the signed-out page. */
export async function readHomeSession(signal?: AbortSignal): Promise<HomeSessionLink | null> {
  try {
    const response = await fetch("/api/session", {
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "include",
      cache: "no-store",
      ...(signal ? { signal } : {}),
    })
    if (!response.ok) return null
    return homeSessionLink(await response.json())
  } catch {
    return null
  }
}