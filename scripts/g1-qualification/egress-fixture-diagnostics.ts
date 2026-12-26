export const FIXTURE_ERROR_CODES = [
  "fixture_not_found",
  "fixture_unauthorized",
  "fixture_operation_failed",
  "fixture_prepare_one_shot",
  "fixture_prepare_config_invalid",
  "fixture_prepare_container_unavailable",
  "fixture_prepare_not_ready",
  "fixture_prepare_browser_setup_failed",
  "fixture_prepare_configure_failed",
  "fixture_prepare_provider_config_failed",
  "fixture_prepare_start_failed",
  "fixture_prepare_trusted_setup_failed",
  "fixture_prepare_failed",
  "fixture_verify_one_shot",
  "fixture_verify_prepare_required",
  "fixture_verify_runtime_unavailable",
  "fixture_verify_probe_exec_failed",
  "fixture_verify_probe_timeout",
  "fixture_verify_probe_output_too_large",
  "fixture_verify_probe_exit_nonzero",
  "fixture_verify_probe_invalid_json",
  "fixture_verify_probe_invalid_shape",
  "fixture_verify_trusted_failed",
  "fixture_verify_failed",
  "fixture_cleanup_failed",
  "fixture_response_missing",
  "fixture_response_invalid",
] as const

export const FIXTURE_ERROR_CODE_SET: ReadonlySet<string> = new Set(FIXTURE_ERROR_CODES)

export interface FixtureErrorDetail {
  code: string
  reason: string
}

const REASON_PATTERN = /^[a-z0-9_.-]{1,120}$/
const MAX_PROBE_OUTPUT = 64 * 1024

function allowedCode(record: Record<string, unknown>): string | undefined {
  const candidate = typeof record.code === "string" ? record.code : typeof record.error === "string" ? record.error : ""
  return FIXTURE_ERROR_CODE_SET.has(candidate) ? candidate : undefined
}

function allowedReason(record: Record<string, unknown>): string | undefined {
  const rawReason = typeof record.reason === "string" ? record.reason : undefined
  return rawReason && REASON_PATTERN.test(rawReason) ? rawReason : undefined
}

/** Only worker-generated allowlisted codes and bounded reason tokens cross into receipts. */
export function safeFixtureErrorDetail(value: unknown): FixtureErrorDetail | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const code = allowedCode(record)
  const reason = allowedReason(record)
  if (!code && !reason) return undefined
  return { code: code ?? "fixture_error_unknown", reason: reason ?? "unspecified" }
}

function sanitizeReasonPart(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40)
  return cleaned.length > 0 ? cleaned : "unknown"
}

function taggedStderr(stderr: string): string | undefined {
  const match = /G1Q_PROBE_ERROR:([A-Za-z0-9_]{1,40})/.exec(stderr)
  return match?.[1] ? sanitizeReasonPart(match[1]) : undefined
}

const STDERR_PATTERNS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["runtime_helper_missing", ["__name is not defined"]],
  ["module_missing", ["ERR_MODULE_NOT_FOUND", "Cannot find module"]],
  ["file_not_found", ["ENOENT"]],
  ["permission_denied", ["EACCES", "EPERM"]],
  ["syntax_error", ["SyntaxError"]],
  ["provider_evidence_invalid", ["provider_evidence_invalid"]],
  ["timeout", ["Timeout", "timeout"]],
]

export function probeStderrKind(stderr: string): string {
  const tagged = taggedStderr(stderr)
  if (tagged) return tagged
  if (stderr.trim().length === 0) return "empty"
  const found = STDERR_PATTERNS.find(([, needles]) => needles.some(needle => stderr.includes(needle)))
  return found?.[0] ?? "unclassified"
}

export function probeFailure(variant: string, exitCode: number | null, stdoutBytes: number, stderr: string): FixtureErrorDetail {
  if (stdoutBytes > MAX_PROBE_OUTPUT) {
    return {
      code: "fixture_verify_probe_output_too_large",
      reason: `verify_${variant}_stdout_over_limit`,
    }
  }
  const code = exitCode === null ? "signal" : String(Math.max(-1, Math.min(255, Math.trunc(exitCode))))
  return {
    code: "fixture_verify_probe_exit_nonzero",
    reason: `verify_${variant}_exit_${code}_${probeStderrKind(stderr)}`,
  }
}

export function probeOutputFailure(variant: string, issue: "invalid_json" | "invalid_shape"): FixtureErrorDetail {
  return {
    code: issue === "invalid_json" ? "fixture_verify_probe_invalid_json" : "fixture_verify_probe_invalid_shape",
    reason: `verify_${variant}_${issue}`,
  }
}

export function probeExecFailure(variant: string, error: unknown): FixtureErrorDetail {
  const name = typeof error === "object" && error !== null && "name" in error
    ? String((error as { name?: unknown }).name) : "Error"
  const kind = sanitizeReasonPart(name)
  const timeout = name === "TimeoutError" || name === "AbortError"
  return {
    code: timeout ? "fixture_verify_probe_timeout" : "fixture_verify_probe_exec_failed",
    reason: `verify_${variant}_exec_${timeout ? "timeout" : kind}`,
  }
}

export function thrownFailureReason(prefix: string, error: unknown): string {
  const name = typeof error === "object" && error !== null && "name" in error
    ? String((error as { name?: unknown }).name) : "Error"
  return `${prefix}_${sanitizeReasonPart(name)}`
}