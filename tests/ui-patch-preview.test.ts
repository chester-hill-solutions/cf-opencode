import { expect, test } from "bun:test"
import { workspacePatchHeader } from "../src/workspace-patch"
import { patchPreview } from "../web/workspace/patch-preview"

const repository = "https://github.com/example/preview"
const revision = { base: "a".repeat(40), commit: "b".repeat(40), tree: "c".repeat(40) }
const header = workspacePatchHeader(repository, revision)
const git = "diff --git a/app.ts b/app.ts\n"
const patch = git + "--- a/app.ts\n+++ b/app.ts\n@@ -1 +1 @@\n-\tBefore  \r\n+\tAfter <img src=x>  \r\n\\ No newline at end of file\n"
const preview = (body: string) => patchPreview(new Blob([header, body]), repository, revision)

test("renders only the exact reviewed Git bytes as inert UTF-8, including whitespace and EOF notation", async () => {
  expect(await preview(patch)).toEqual({ kind: "text", code: patch })
  const modeChange = git + "old mode 100644\nnew mode 100755\n"
  expect(await preview(modeChange)).toEqual({ kind: "text", code: modeChange })
  const textMarker = patch + "+GIT binary patch\n"
  expect(await preview(textMarker)).toEqual({ kind: "text", code: textMarker })
  expect(await preview("")).toEqual({ kind: "empty" })
})

test("wrong repositories, revisions and incomplete responses are never shown as a patch", async () => {
  const blob = new Blob([header, patch])
  expect(await patchPreview(blob, repository + "-other", revision)).toEqual({ kind: "invalid" })
  for (const field of Object.keys(revision)) {
    expect(await patchPreview(blob, repository, { ...revision, [field]: "e".repeat(40) })).toEqual({ kind: "invalid" })
  }
  for (const data of [patch, header.slice(0, -1), header + patch.trimEnd(), header + "<html>\n"]) {
    expect(await patchPreview(new Blob([data]), repository, revision)).toEqual({ kind: "invalid" })
  }
})

test("binary, hidden controls, non-UTF-8 and large patches fall back without rendering a partial change", async () => {
  expect(await preview(git + "GIT binary patch\nliteral 20\n")).toEqual({ kind: "binary" })
  expect(await preview(git + "Binary files a/data and b/data differ\n")).toEqual({ kind: "binary" })
  const bytes = new Blob([header, git, new Uint8Array([43, 0xff, 10])])
  expect(await patchPreview(bytes, repository, revision)).toEqual({ kind: "unsafe" })
  for (const control of ["\u0000", "\u001b", "\u202e", "\u200f", "\u2067", "\r"]) {
    expect(await preview(git + "+text" + control + "other\n")).toEqual({ kind: "unsafe" })
  }
  for (const content of ["+\n".repeat(1500), "+".repeat(130 * 1024) + "\n"]) {
    expect(await preview(git + content)).toEqual({ kind: "large" })
  }
})
