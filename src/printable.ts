/** One predicate for text that may be stored, hashed, or sent: tab and newline are allowed. */
export function printable(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0)
    if (code === 127 || (code < 32 && code !== 9 && code !== 10)) return false
  }
  return true
}
