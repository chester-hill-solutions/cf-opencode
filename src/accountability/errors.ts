export type AccountabilityExportErrorCode =
  | "invalid_scope"
  | "invalid_time_range"
  | "range_too_wide"
  | "missing_part"
  | "inventory_unavailable"
  | "bounds_exceeded"
  | "internal_invalid_bundle"

/** Typed refusal; never includes source content or record values. */
export class AccountabilityExportError extends Error {
  constructor(readonly code: AccountabilityExportErrorCode) {
    super("Accountability export refused")
    this.name = "AccountabilityExportError"
  }
}
