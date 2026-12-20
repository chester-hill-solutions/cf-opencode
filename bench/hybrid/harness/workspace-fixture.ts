import { fixtureFiles } from "../../comparison/fixtures.ts"

const sourcePath = "src/index.ts"
const testPath = "test/ledger-bom-crlf.test.ts"
const source = fixtureFiles.ledger[sourcePath]
const oldBody = source.slice(0, source.indexOf("export function parseAmount"))
const newBody = String.raw`export function parseLines(text: string): unknown[] {
  const rows: unknown[] = []
  for (const [index, line] of text.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    try { rows.push(JSON.parse(line)) }
    catch { throw new Error("Invalid JSON on line " + (index + 1)) }
  }
  return rows
}
`
const regression = String.raw`import { expect, test } from "bun:test"
import { parseLines } from "../src/index"

test("preserves physical line numbers across a BOM, blank lines and CRLF", () => {
  expect(parseLines('\uFEFF{"a":1}\r\n \r\n{"b":2}')).toEqual([{ a: 1 }, { b: 2 }])
  expect(() => parseLines('\uFEFF{}\r\n \r\n{')).toThrow(/line 3/)
})
`

export function ledgerWorkspaceFiles() {
  return Object.entries(fixtureFiles.ledger).map(([path, data]) => ({ path, data }))
}

export function expectedLedgerFiles(): Record<string, string> {
  return { ...fixtureFiles.ledger, [sourcePath]: source.replace(oldBody, newBody), [testPath]: regression }
}

// The program reads its input revision and verifies the files it actually published.
export const requestWorkspaceEdit = `
  const head = JSON.parse(await tools.workspace_head({}));
  const original = JSON.parse(await tools.workspace_read_file({revisionID:head.revisionID, path:${JSON.stringify(sourcePath)}}));
  if (!original.text.startsWith(${JSON.stringify(oldBody)})) throw new Error("unexpected source revision");
  const updated = ${JSON.stringify(newBody)} + original.text.slice(${oldBody.length});
  const test = ${JSON.stringify(regression)};
  const receipt = JSON.parse(await tools.workspace_edit_files({expectedRevision:head.revisionID, edits:[
    {path:${JSON.stringify(sourcePath)}, text:updated},
    {path:${JSON.stringify(testPath)}, text:test}
  ]}));
`
export const editWorkspaceCode = `${requestWorkspaceEdit}
  if (receipt.status !== "committed") throw new Error("workspace edit requires reconciliation");
  const revisionID = receipt.revisionID;
`
export const workspaceCode = `${editWorkspaceCode}
  const first = JSON.parse(await tools.workspace_read_file({revisionID, path:${JSON.stringify(sourcePath)}}));
  const second = JSON.parse(await tools.workspace_read_file({revisionID, path:${JSON.stringify(testPath)}}));
  return JSON.stringify({revisionID, sourceVerified:first.text === updated, testVerified:second.text === test});
`
