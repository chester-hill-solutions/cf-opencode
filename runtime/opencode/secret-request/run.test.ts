import { describe, expect, test } from "bun:test";
import { runWithSecrets } from "./run.ts";

function reader(values: Record<string, string>) {
  return {
    async getSecret(_workspaceId: string, key: string) {
      return values[key] ?? null;
    },
  };
}

describe("run with secrets", () => {
  test("injects the value and redacts it from output", async () => {
    const result = await runWithSecrets(reader({ "api.token": "supersecretvalue" }), "local", process.cwd(), {
      command: "printf '%s' \"$API_TOKEN\"",
      environment: [{ name: "API_TOKEN", key: "api.token" }],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("[secret:API_TOKEN]");
    expect(result.redacted).toEqual(["API_TOKEN"]);
  });

  test("redacts a value printed by the environment", async () => {
    const result = await runWithSecrets(reader({ "api.token": "another-secret-value" }), "local", process.cwd(), {
      command: "env",
      environment: [{ name: "API_TOKEN", key: "api.token" }],
    });
    expect(result.stdout).toContain("API_TOKEN=[secret:API_TOKEN]");
    expect(result.stdout).not.toContain("another-secret-value");
  });

  test("reports a missing secret without running the command", async () => {
    await expect(runWithSecrets(reader({}), "local", process.cwd(), {
      command: "touch should-not-exist",
      environment: [{ name: "API_TOKEN", key: "api.token" }],
    })).rejects.toThrow("No stored secret for api.token");
  });

  test("validates the environment name", async () => {
    await expect(runWithSecrets(reader({ "api.token": "value" }), "local", process.cwd(), {
      command: "true",
      environment: [{ name: "api-token", key: "api.token" }],
    })).rejects.toThrow("must be upper-case");
  });

  test("kills background grandchildren after a normal exit", async () => {
    const started = Date.now();
    const result = await runWithSecrets(reader({ "api.token": "value" }), "local", process.cwd(), {
      command: "sleep 30 & echo started",
      environment: [{ name: "API_TOKEN", key: "api.token" }],
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("started");
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  test("kills background grandchildren at the timeout", async () => {
    const started = Date.now();
    const result = await runWithSecrets(reader({ "api.token": "value" }), "local", process.cwd(), {
      command: "sleep 30",
      environment: [{ name: "API_TOKEN", key: "api.token" }],
      timeoutSeconds: 1,
    });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  test("stops a command at its timeout", async () => {
    const result = await runWithSecrets(reader({ "api.token": "value" }), "local", process.cwd(), {
      command: "sleep 5",
      environment: [{ name: "API_TOKEN", key: "api.token" }],
      timeoutSeconds: 1,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });
});
