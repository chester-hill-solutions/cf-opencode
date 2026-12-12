import { defineConfig } from "vitest/config"
import config from "./vitest.config.ts"

// Loaded only by the private local execution driver. Never add the bridge
// address to a Worker binding or the deployed API.
const address = process.env.OBJECTIVE_LOOPBACK
if (!address || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/[0-9a-f-]{36}$/.test(address)) throw new Error("Missing private bridge")
export default defineConfig({
  ...config, define: { __OBJECTIVE_LOOPBACK__: JSON.stringify(address) },
  test: { ...config.test, include: ["test/objective-execution.spec.ts"] },
})
