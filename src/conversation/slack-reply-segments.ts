/**
 * Prepare bounded Slack-native Markdown segments without changing Work's
 * retained reply. The segmentation runs in
 * blood/backend/slack_reply_segments.blood over UTF-16 code units, so
 * JavaScript string lengths, slicing, surrogate boundaries and CRLF handling
 * are preserved exactly.
 */
import { policyBackend as backend } from "../blood/api-policy"

export const MAX_SLACK_REPLY_BYTES = backend.slackMaxReplyBytes()
export const MAX_SLACK_REPLY_SEGMENT_CHARS = backend.slackMaxSegmentChars() as 3900
export const MAX_SLACK_REPLY_SEGMENTS = backend.slackMaxSegments() as 96
export const MAX_SLACK_REPLY_SEGMENT_BYTES = backend.slackMaxSegmentBytes()
export const SLACK_REPLY_TOO_LARGE_FALLBACK = backend.slackFallbackText() as "The full reply is too large for Slack. Open this turn in Work to read the retained reply."

export function prepareSlackReplySegments(text: string): { segments: string[]; text: string } {
  return backend.prepareSlackReplySegments(text)
}
