import { env } from "cloudflare:test"
import { applyTenancySchema } from "./tenancy-schema"

// Every worker test env carries the TENANCY D1 binding (wrangler.test.jsonc);
// with the schema applied and no binding rows, resolution stays legacy
// (undefined) exactly as before the binding existed.
await applyTenancySchema(env.TENANCY)
