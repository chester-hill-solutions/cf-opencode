import type { ComponentProps } from "react"
import { Input } from "./ui/input"

export type SecretInputProps = Omit<ComponentProps<typeof Input>,
  "type" | "autoComplete" | "autoCorrect" | "autoCapitalize" | "spellCheck" | "defaultValue">

/** Mask a non-login secret and request that the browser leave its text untouched.
 * The enclosing form owns validation, submission and clearing the value. */
export function SecretInput(props: SecretInputProps) {
  return (
    <Input {...props} type="password" autoComplete="off" autoCorrect="off"
      autoCapitalize="none" spellCheck={false} />
  )
}
