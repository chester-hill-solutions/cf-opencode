import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { QUALIFICATION_ARTIFACT } from "../native-storage-qualification/artifact"
import {
  PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME,
  PROVIDER_EGRESS_QUALIFICATION_IMAGE,
  PROVIDER_EGRESS_QUALIFICATION_PROFILE,
  PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME,
} from "./fixture-identity"

const read = (path: string) => readFileSync(`${import.meta.dir}/../../${path}`, "utf8")

describe("provider egress qualification identity", () => {
  test("uses the frozen qualification artifact image and profile", () => {
    expect(PROVIDER_EGRESS_QUALIFICATION_IMAGE).toBe(QUALIFICATION_ARTIFACT.image)
    expect(PROVIDER_EGRESS_QUALIFICATION_PROFILE).toBe(QUALIFICATION_ARTIFACT.profile)
  })

  test("cloudflare config derives image, profile, worker name and container name from the shared identity", () => {
    expect(PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME).toBe("provider-egress-qualification")
    const config = read("scripts/provider-egress-qualification/cloudflare.config.ts")
    expect(config).toContain("PROVIDER_EGRESS_QUALIFICATION_IMAGE")
    expect(config).toContain("PROVIDER_EGRESS_QUALIFICATION_PROFILE")
    expect(config).toContain("PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME")
    expect(config).toContain("PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME")
    expect(config).not.toMatch(/sha256:[0-9a-f]{64}/)
    expect(config).not.toContain("aboiteau-provider-egress-r1-7a-qualification")
    expect(config).not.toContain('"provider-egress-qualification"')
  })

  test("native proof workflow uses the shared identity instead of an independent image input", () => {
    const workflow = read(".github/workflows/r1-7a-native-outbound-proof.yml")
    expect(workflow).not.toContain("inputs.image")
    expect(workflow).not.toContain("Render disposable qualification config")
    expect(workflow).not.toContain("wrangler.jsonc")
    expect(workflow).toContain("PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME")
    expect(workflow).toContain("PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME")
    expect(workflow).not.toMatch(/sha256:[0-9a-f]{64}/)
  })

  test("worker and wrangler preflight template keep the same frozen pins and worker name", () => {
    const worker = read("scripts/provider-egress-qualification/worker.ts")
    expect(worker).toContain("QUALIFICATION_ARTIFACT.image")
    expect(worker).toContain("QUALIFICATION_ARTIFACT.profile")
    expect(worker).not.toMatch(/sha256:[0-9a-f]{64}/)
    const template = read("scripts/provider-egress-qualification/wrangler.template.jsonc")
    expect(template).toContain(`"name": "${PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME}"`)
    expect(template).toContain("__SET_PARENT_VERIFIED_PINNED_EVENTED_IMAGE_DIGEST__")
    expect(template).not.toMatch(/sha256:[0-9a-f]{64}/)
    const preflight = read("scripts/provider-egress-qualification/preflight.ts")
    expect(preflight).toContain("QUALIFICATION_ARTIFACT.image")
  })
})
