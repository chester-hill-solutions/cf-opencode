const segment = "[A-Za-z0-9][A-Za-z0-9._:-]*"
const modelReference = new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]*/${segment}(?:/${segment})*(?:#[A-Za-z0-9][A-Za-z0-9._-]*)?$`)

export function isTurnModel(value: unknown): value is string {
  return typeof value === "string" && value.length <= 192 && value.trim() === value && modelReference.test(value)
}

export class TurnModelUnavailable extends Error {
  constructor() { super("The requested model is unavailable in this workspace.") }
}
