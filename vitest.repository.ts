import { defineConfig } from "vitest/config"
import config from "./vitest.config.ts"

const address = process.env.REPOSITORY_LOOPBACK
if (!address || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/[0-9a-f-]{36}$/.test(address)) throw new Error("Missing local broker fixture")
export default defineConfig({
  ...config, define: { __REPOSITORY_LOOPBACK__: JSON.stringify(address) },
  test: { ...config.test, include: ["test/repository-runtime.spec.ts"] },
})
