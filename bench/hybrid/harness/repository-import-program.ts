import { scriptedFixturePlugin } from "./provider"

const expectedInput = "private base\n"
export const expectedImportedText = expectedInput
export const expectedEditedText = `${expectedInput}Verified through the selected Stow revision.\n`

export const repositoryImportProgram = `
  const head = JSON.parse(await tools.workspace_head({}));
  const original = JSON.parse(await tools.workspace_read_file({revisionID:head.revisionID,path:"README.md"}));
  if (original.text !== ${JSON.stringify(expectedInput)}) throw new Error("unexpected imported README revision");
  const updated = ${JSON.stringify(expectedEditedText)};
  const receipt = JSON.parse(await tools.workspace_edit_files({expectedRevision:head.revisionID,edits:[{path:"README.md",text:updated}]}));
  if (receipt.status !== "committed") throw new Error("native Stow edit did not commit");
  const verified = JSON.parse(await tools.workspace_read_file({revisionID:receipt.revisionID,path:"README.md"}));
  if (verified.text !== updated) throw new Error("selected Stow revision readback differs");
  return JSON.stringify({importedRevision:head.revisionID,revisionID:receipt.revisionID,parentRevision:receipt.parentRevision,sourceVerified:original.text === ${JSON.stringify(expectedInput)},editVerified:verified.text === updated});
`

export function repositoryImportFixturePlugin(countCall: () => Promise<void>) {
  return scriptedFixturePlugin(countCall, repositoryImportProgram)
}
