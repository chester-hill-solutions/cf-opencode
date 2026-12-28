export function hasAsciiControl(text: string) {
  for (const character of text) {
    const code = character.charCodeAt(0)
    if (code < 32 || code === 127) return true
  }
  return false
}
