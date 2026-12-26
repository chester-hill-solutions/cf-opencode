import { bool, callOut, wasm, writePair, writeText } from "./runtime.js"

function textGate(check: (pointer: number, length: number) => number, value: string): boolean {
  const { pointer, length } = writeText(value)
  return bool(check(pointer, length))
}

export const feedbackConfig = {
  slug: (slug: string) => textGate(wasm.feedback_slug, slug),
  agent: (key: string) => textGate(wasm.feedback_agent, key),
  reporter: (key: string) => textGate(wasm.feedback_reporter, key),
  listed(key: string, csv: string) {
    const pair = writePair(key, csv)
    return bool(wasm.feedback_listed(pair.firstPointer, pair.firstLength, pair.secondPointer, pair.secondLength))
  },
  token(length: number, alphabet: boolean, collision: boolean) {
    return bool(wasm.feedback_token(length, Number(alphabet), Number(collision)))
  },
  verification(authenticated: boolean, publicRead: boolean) {
    return bool(wasm.feedback_verification(Number(authenticated), Number(publicRead)))
  },
  origin(https: boolean, root: boolean) {
    return bool(wasm.feedback_origin(Number(https), Number(root)))
  },
  ready(repository: boolean, github: boolean, report: boolean, origin?: boolean) {
    return bool(wasm.feedback_ready(Number(repository), Number(github), Number(report), Number(origin !== undefined), Number(Boolean(origin))))
  },
  missing(repository: boolean, github: boolean, report: boolean, origin: boolean): string[] {
    return JSON.parse(callOut((out, capacity) => wasm.feedback_missing(
      Number(repository), Number(github), Number(report), Number(origin), out, capacity,
    )))
  },
  notOptedIn(optedIn: boolean, complete: boolean) {
    return bool(wasm.feedback_not_opted_in(Number(optedIn), Number(complete)))
  },
}
