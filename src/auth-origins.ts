import { authTrustedOrigins } from "@chester-hill-solutions/auth/origin"

import { localAuthOrigin } from "./blood/api-auth-config"

/** True for the plaintext localhost origins a developer machine uses. */
export function localDevelopmentOrigin(origin: string | undefined): boolean {
  if (!origin) return false
  try {
    return localAuthOrigin(new URL(origin))
  } catch {
    return false
  }
}

/**
 * Trusted origins for auth and CSRF: APP_ORIGIN first, then
 * APP_TRUSTED_ORIGINS. The CHS strict resolver refuses an empty list and
 * plaintext non-localhost origins; localhost http is allowed only behind the
 * explicit development flag.
 */
export function trustedAuthOrigins(
  env: { APP_ORIGIN?: string; APP_TRUSTED_ORIGINS?: string },
): string[] {
  const explicit = [env.APP_ORIGIN, ...(env.APP_TRUSTED_ORIGINS ?? "").split(/[,;\s]+/)]
    .map((origin) => origin?.trim())
    .filter((origin): origin is string => Boolean(origin))
  return authTrustedOrigins({
    explicit,
    allowInsecureLocalhostDevFallback: localDevelopmentOrigin(env.APP_ORIGIN),
  })
}
