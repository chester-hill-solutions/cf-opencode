import { defineConfig, mergeConfig } from "vitest/config"
import base from "../../../vitest.config.ts"

export default mergeConfig(base, defineConfig({
  test: { provide: { editRun: process.env.CONFORMANCE_RUN } },
}))
