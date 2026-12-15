import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const workflow = readFileSync(`${import.meta.dir}/../../.github/workflows/r1-7a-native-outbound-proof.yml`, "utf8")

describe("native outbound proof workflow", () => {
  test("waits for the workers.dev route to serve the worker before prepare", () => {
    const waitAt = workflow.indexOf("Wait for disposable worker route")
    const prepareAt = workflow.indexOf("Run prepare, verify and cleanup")
    expect(waitAt).toBeGreaterThan(-1)
    expect(prepareAt).toBeGreaterThan(waitAt)
    expect(workflow).toContain("error code: 1042")
    expect(workflow).toContain('"error":"unauthorized"')
  })

  test("posts empty bodies to the qualification handler", () => {
    expect(workflow).not.toContain("-d '{}'")
    expect(workflow).not.toContain('content-type: application/json')
    expect(workflow.match(/--data ''/g)?.length).toBe(2)
  })

  test("retries deploy once only for the incomplete container application settings condition", () => {
    const deployAt = workflow.indexOf("- name: Deploy disposable fixture")
    const waitAt = workflow.indexOf("- name: Wait for disposable worker route")
    expect(deployAt).toBeGreaterThan(-1)
    expect(waitAt).toBeGreaterThan(deployAt)
    const deployStep = workflow.slice(deployAt, waitAt)
    const command = "cd scripts/provider-egress-qualification && cf deploy --secrets-file .native-secrets.json 2>&1"
    const firstDeployAt = deployStep.indexOf(command)
    const conditionAt = deployStep.indexOf("application settings were not fully applied")
    const retryDeployAt = deployStep.indexOf(command, firstDeployAt + command.length)
    expect(firstDeployAt).toBeGreaterThan(-1)
    expect(conditionAt).toBeGreaterThan(firstDeployAt)
    expect(retryDeployAt).toBeGreaterThan(conditionAt)
    expect(deployStep.indexOf(command, retryDeployAt + command.length)).toBe(-1)
    expect(deployStep).toContain("if ! printf '%s\\n' \"$OUT\" | grep -Fq 'application settings were not fully applied'; then")
    expect(deployStep).toContain("exit 1")
  })

  test("force-deletes the disposable worker during cleanup on all paths", () => {
    const deployAt = workflow.indexOf("- name: Deploy disposable fixture")
    const cleanupAt = workflow.indexOf("- name: Delete disposable fixture")
    expect(cleanupAt).toBeGreaterThan(deployAt)
    const cleanup = workflow.slice(cleanupAt)
    expect(cleanup).toContain("if: ${{ always() && !(inputs.keep_on_failure && failure()) }}")
    expect(cleanup).toContain("PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME")
    expect(cleanup).toContain('cf workers delete "$NAME" --force || true')
    expect(workflow).not.toContain("continue-on-error: true")
  })
})
