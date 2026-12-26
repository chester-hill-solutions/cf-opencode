import { describe, expect, test } from "bun:test"
import {
  probeExecFailure, probeFailure, probeOutputFailure, probeStderrKind, safeFixtureErrorDetail,
  thrownFailureReason,
} from "./egress-fixture-diagnostics"
import { containerProbeScript } from "./egress-fixture-probes"

describe("R1-7 fixture diagnostic classification", () => {
  test("allows only allowlisted error codes and bounded reason tokens", () => {
    expect(safeFixtureErrorDetail({
      code: "fixture_verify_probe_exit_nonzero", reason: "verify_base_exit_2_runtime_helper_missing",
    })).toEqual({ code: "fixture_verify_probe_exit_nonzero", reason: "verify_base_exit_2_runtime_helper_missing" })
    expect(safeFixtureErrorDetail({
      error: "fixture_prepare_not_ready", reason: "prepare_base_control_not_ready",
    })).toEqual({ code: "fixture_prepare_not_ready", reason: "prepare_base_control_not_ready" })
    expect(safeFixtureErrorDetail({
      code: "free-form message with secret", reason: "Bearer secret-token", token: "prx_secret",
    })).toBeUndefined()
    expect(safeFixtureErrorDetail({ code: "fixture_verify_failed", reason: "NOT_safe_reason" })).toEqual({
      code: "fixture_verify_failed", reason: "unspecified",
    })
    expect(safeFixtureErrorDetail("fixture_verify_failed")).toBeUndefined()
  })

  test("classifies probe failures without echoing stderr or secrets", () => {
    const leaked = "ReferenceError: __name is not defined WITH_SECRET_12345"
    const failure = probeFailure("base", 2, 0, "G1Q_PROBE_ERROR:runtime_helper_missing\n" + leaked)
    expect(failure).toEqual({
      code: "fixture_verify_probe_exit_nonzero",
      reason: "verify_base_exit_2_runtime_helper_missing",
    })
    expect(JSON.stringify(failure)).not.toContain("SECRET")
    expect(probeStderrKind(leaked)).toBe("runtime_helper_missing")
    expect(probeStderrKind("Error: Cannot find module 'file:///app/src/x.ts'")).toBe("module_missing")
    expect(probeStderrKind("EACCES: permission denied")).toBe("permission_denied")
    expect(probeStderrKind("")).toBe("empty")
    expect(probeFailure("evented", 1, 70_000, "")).toEqual({
      code: "fixture_verify_probe_output_too_large",
      reason: "verify_evented_stdout_over_limit",
    })
  })

  test("classifies timeout, invalid output and thrown failures safely", () => {
    expect(probeExecFailure("base", { name: "TimeoutError" })).toEqual({
      code: "fixture_verify_probe_timeout", reason: "verify_base_exec_timeout",
    })
    expect(probeExecFailure("evented", new TypeError("secret detail"))).toEqual({
      code: "fixture_verify_probe_exec_failed", reason: "verify_evented_exec_typeerror",
    })
    expect(probeOutputFailure("base", "invalid_json")).toEqual({
      code: "fixture_verify_probe_invalid_json", reason: "verify_base_invalid_json",
    })
    expect(probeOutputFailure("evented", "invalid_shape")).toEqual({
      code: "fixture_verify_probe_invalid_shape", reason: "verify_evented_invalid_shape",
    })
    expect(thrownFailureReason("verify_base", new RangeError("secret"))).toBe("verify_base_rangeerror")
  })

  test("serialized probe defines the esbuild keepNames helper used after Worker bundling", () => {
    const script = containerProbeScript()
    expect(script).toContain("const __name =")
    expect(script).toContain("G1Q_PROBE_ERROR:")
    expect(() => new Function("return (async()=>{" + script + "})()")).not.toThrow()
  })
})