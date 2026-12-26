export interface AuthFactoryWasmExports {
  auth_factory_defaults(out: number, capacity: number): number
  auth_factory_required(tenancy: number, origin: number, secret: number, out: number, capacity: number): number
  auth_factory_cookie(secure: number, base: number): number
  auth_factory_disable_signup(enabled: number): number
  auth_factory_limiter(explicitFalse: number): number
}
