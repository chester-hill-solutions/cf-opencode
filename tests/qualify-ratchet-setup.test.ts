import { expect, test } from "bun:test"
import { RATCHET_SETUP_EXPECTED_PACKAGE_COUNT, RATCHET_SETUP_REGISTRY, RATCHET_SETUP_SOURCE } from "../scripts/prepare-ratchet-project-cache"
import { verifyRatchetSetupEvidence, verifyRatchetSetupInspection } from "../scripts/qualify-ratchet-setup"
import type { ProjectSetupEvidence } from "../scripts/workspace-project-setup-docker"
import type { WorkspaceProjectSetupProfile } from "../src/workspace-project-setup"

const profile: WorkspaceProjectSetupProfile = {
  schemaVersion: 1, source: RATCHET_SETUP_SOURCE,
  checker: { imageID: "sha256:" + "a".repeat(64), platform: "linux/amd64", bunVersion: "1.4.5" },
  registry: RATCHET_SETUP_REGISTRY, cache: { bytes: 1024, sha256: "b".repeat(64) },
}
const packages = Array.from({ length: RATCHET_SETUP_EXPECTED_PACKAGE_COUNT }, (_, index) => ({ name: `dependency-${index}`, version: "1.0.0" }))
const evidence: ProjectSetupEvidence = {
  schemaVersion: 1, provenance: "local_operator", profile, packages, outcome: "passed", exitCode: 0,
  startedAt: 1, finishedAt: 2, cleanupConfirmed: true, lifecycleHooks: "disabled", network: "disabled",
}

test("Ratchet qualification requires exact setup inputs and all 44 reachable package identities", () => {
  const inspected = { status: "inputs_verified", profile, packages, setup: "not_run" }
  expect(() => verifyRatchetSetupInspection(inspected, profile, packages)).not.toThrow()
  expect(() => verifyRatchetSetupInspection({ ...inspected, setup: "passed" }, profile, packages)).toThrow("inspection")
  expect(() => verifyRatchetSetupInspection(inspected, profile, packages.slice(1))).toThrow("inventory")
  expect(() => verifyRatchetSetupInspection(inspected, { ...profile, cache: { ...profile.cache, bytes: 2048 } }, packages)).toThrow("inspection")
})

test("Ratchet qualification requires the exact sealed checker receipt and confirmed cleanup", () => {
  expect(() => verifyRatchetSetupEvidence(evidence, profile, packages)).not.toThrow()
  expect(() => verifyRatchetSetupEvidence({ ...evidence, cleanupConfirmed: false }, profile, packages)).toThrow("cleanup")
  expect(() => verifyRatchetSetupEvidence({ ...evidence, exitCode: 1 }, profile, packages)).toThrow("cleanup")
  expect(() => verifyRatchetSetupEvidence({ ...evidence, packages: packages.slice(1) }, profile, packages)).toThrow("installed packages")
  expect(() => verifyRatchetSetupEvidence({ ...evidence, profile: { ...profile, registry: "http://127.0.0.1:4873" } }, profile, packages)).toThrow("pinned source")
})
