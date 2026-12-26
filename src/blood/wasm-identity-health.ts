export enum IdentityStep {
  Healthy = 0, Secret, SignupSet, RoutingBinding, AccountBinding, Strict,
  Auth, SignupDisabled, Signup, RoutingOnly, RoutingFirst, Account,
  Missing = -1, BadAuth = -2, BadSignup = -3, Unavailable = -4,
}

export interface IdentityHealthWasmExports {
  identity_step(step: IdentityStep, yes: number): IdentityStep
  identity_detail(code: IdentityStep, out: number, length: number): number
}
