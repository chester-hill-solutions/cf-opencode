import { expect, test } from "bun:test"
import { runCountTransform } from "./count-transform"

test("the count transform stays in scoped tools and repeats in one isolated job", async () => {
  const evidence = await runCountTransform()

  expect(evidence.status).toBe("passed")
  expect(evidence.issue).toBe(479)
  expect(evidence.relatedIssues).toEqual([468])
})
