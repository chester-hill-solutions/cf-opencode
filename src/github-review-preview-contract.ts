import { z } from "zod"
import { GITHUB_REVIEW_MATCH_REASONS } from "./github-review-trigger"

export const GITHUB_REVIEW_PREVIEW_PATH = "/workspace/automation/github/preview"

export const githubReviewPreviewInput = z.strictObject({
  pullNumber: z.number().int().positive(),
  reviewer: z.strictObject({ kind: z.enum(["user", "team"]), id: z.number().int().positive() }),
  baseBranch: z.string().min(1).max(200).regex(/^[^\s\p{Cc}]+$/u),
  requiredLabels: z.array(z.string().trim().min(1).max(50)).max(20),
})

export type GitHubReviewPreviewInput = z.infer<typeof githubReviewPreviewInput>

export const githubReviewPreviewOutput = z.object({
  repository: z.string(),
  pullNumber: z.number().int().positive(),
  headSHA: z.string(),
  matched: z.boolean(),
  reason: z.enum(GITHUB_REVIEW_MATCH_REASONS),
  missingLabels: z.array(z.string()).optional(),
})

export type GitHubReviewPreviewResult = z.infer<typeof githubReviewPreviewOutput>
