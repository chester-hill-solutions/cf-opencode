import { bool, callOut, wasm } from "./runtime.js"
import type { AuthEnv } from "../auth"

type Rule<Max extends number> = { readonly window: 60; readonly max: Max }
type Defaults = {
  appName: string
  provider: "sqlite"
  ipHeader: string
  cookie: "aboiteau_session"
  secureCookie: "__Secure-aboiteau_session"
  absolute: number
  session: { expiresIn: number; updateAge: number; freshAge: number; cookieCache: { enabled: false } }
  password: {
    enabled: true
    minPasswordLength: 12
    requireEmailVerification: true
    autoSignIn: false
    revokeSessionsOnPasswordReset: true
    resetPasswordTokenExpiresIn: number
  }
  verification: { sendOnSignUp: true; autoSignInAfterVerification: true; expiresIn: number }
  limiter: {
    window: 60
    max: 100
    storage: "memory"
    customRules: {
      readonly "/sign-up/email": Rule<10>
      readonly "/sign-in/email": Rule<10>
      readonly "/request-password-reset": Rule<5>
      readonly "/reset-password": Rule<5>
      readonly "/send-verification-email": Rule<5>
    }
  }
  production: { mode: "production"; allowInsecureLocalhostDevFallback: false }
  development: { mode: "development"; allowInsecureLocalhostDevFallback: true }
}

export const defaults = JSON.parse(callOut(wasm.auth_factory_defaults)) as Defaults

export const authFactory = {
  required(env: AuthEnv) {
    // Preserve short-circuit reads, including throwing binding getters.
    const tenancy = Boolean(env.TENANCY)
    const origin = tenancy && Boolean(env.APP_ORIGIN)
    const secret = origin && Boolean(env.BETTER_AUTH_SECRET)
    return callOut((out, n) => wasm.auth_factory_required(Number(tenancy), Number(origin), Number(secret), out, n))
  },
  cookie(name: string | undefined) {
    return bool(wasm.auth_factory_cookie(Number(name === defaults.secureCookie), Number(name === defaults.cookie)))
  },
  disableSignup(enabled: boolean) {
    return bool(wasm.auth_factory_disable_signup(Number(enabled)))
  },
  limiter(setting: string | undefined) {
    return bool(wasm.auth_factory_limiter(Number(setting === "false")))
  },
}
