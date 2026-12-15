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

  test("does not retry the partial container settings deploy failure", () => {
    const deployAt = workflow.indexOf("- name: Deploy disposable fixture")
    const waitAt = workflow.indexOf("- name: Wait for disposable worker route")
    expect(deployAt).toBeGreaterThan(-1)
    expect(waitAt).toBeGreaterThan(deployAt)
    const deployStep = workflow.slice(deployAt, waitAt)
    expect(deployStep.match(/cf deploy --secrets-file \.native-secrets\.json/g)?.length).toBe(1)
    expect(deployStep).not.toContain("application settings were not fully applied")
    expect(deployStep).not.toContain("retrying")
  })

  test("rejects stale disposable Worker and container application before deploy", () => {
    const preflightAt = workflow.indexOf("- name: Preflight disposable resources are absent")
    const deployAt = workflow.indexOf("- name: Deploy disposable fixture")
    expect(preflightAt).toBeGreaterThan(-1)
    expect(deployAt).toBeGreaterThan(preflightAt)
    const preflight = workflow.slice(preflightAt, deployAt)
    expect(preflight).toContain("PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME")
    expect(preflight).toContain("PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME")
    expect(preflight).toContain('cf workers get "$WORKER_NAME"')
    expect(preflight).toContain('cf containers applications list --name "$CONTAINER_NAME"')
    expect(preflight).toContain("exit 1")
  })

  test("force-deletes container applications, Worker and secrets during cleanup on all paths", () => {
    const deployAt = workflow.indexOf("- name: Deploy disposable fixture")
    const cleanupAt = workflow.indexOf("- name: Delete disposable fixture")
    expect(cleanupAt).toBeGreaterThan(deployAt)
    const cleanup = workflow.slice(cleanupAt)
    expect(cleanup).toContain("if: ${{ always() && !(inputs.keep_on_failure && failure()) }}")
    expect(cleanup).toContain("PROVIDER_EGRESS_QUALIFICATION_WORKER_NAME")
    expect(cleanup).toContain("PROVIDER_EGRESS_QUALIFICATION_CONTAINER_NAME")
    expect(cleanup).toContain('cf workers delete "$WORKER_NAME" --force || true')
    expect(cleanup).toContain('cf containers applications list --name "$CONTAINER_NAME"')
    expect(cleanup).toContain('cf containers applications delete "$APP_ID" --force || true')
    expect(cleanup).toContain("rm -f scripts/provider-egress-qualification/.native-secrets.json")
    expect(workflow).not.toContain("continue-on-error: true")
  })
})
