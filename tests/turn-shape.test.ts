import { describe, expect, test } from "bun:test"
import { classifyTurn } from "../src/turn-shape"

const shape = (text: string, hasAttachments = false) => classifyTurn({ text, source: "slack", hasAttachments })

describe("shadow turn shape", () => {
  test("plain questions and prose requests are harness candidates", () => {
    for (const text of [
      "what's our spend today?",
      "summarize this thread",
      "how do I connect CallCaster?",
      "Draft a note to the team",
    ]) {
      expect(shape(text)).toMatchObject({ kind: "harness", reason: "plain-question-or-prose" })
    }
  })

  test("files, shell, checks and external calls are execution", () => {
    expect(shape("run the tests")).toMatchObject({ kind: "execution", reason: "execution-signal:shell" })
    expect(shape("fix the bug in src/foo.ts")).toMatchObject({ kind: "execution", reason: "execution-signal:filename" })
    expect(shape("give me a new export of all the replies")).toMatchObject({
      kind: "execution", reason: "execution-signal:external",
    })
    expect(shape("call the CallCaster API")).toMatchObject({ kind: "execution", signals: ["external"] })
    expect(shape("show me the branch diff")).toMatchObject({ kind: "execution", signals: ["files"] })
  })

  test("attachments and empty text never qualify", () => {
    expect(shape("what is this?", true)).toEqual({ kind: "execution", reason: "attachment", signals: [] })
    expect(shape("   ")).toEqual({ kind: "execution", reason: "empty", signals: [] })
  })

  test("an unclassified instruction stays execution", () => {
    expect(shape("Tell me a joke")).toEqual({ kind: "execution", reason: "default", signals: [] })
  })
})
