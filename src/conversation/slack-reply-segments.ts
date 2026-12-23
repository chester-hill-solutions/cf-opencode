/**
 * Prepare bounded Slack-native Markdown segments without changing Work's
 * retained reply. The segmentation runs in
 * blood/backend/slack_reply_segments.blood over UTF-16 code units, so
 * JavaScript string lengths, slicing, surrogate boundaries and CRLF handling
 * are preserved exactly.
 */
import { backend } from "../blood/backend"

export const MAX_SLACK_REPLY_BYTES = backend.slackMaxReplyBytes()
export const MAX_SLACK_REPLY_SEGMENT_CHARS = backend.slackMaxSegmentChars()
export const MAX_SLACK_REPLY_SEGMENTS = backend.slackMaxSegments()
export const MAX_SLACK_REPLY_SEGMENT_BYTES = backend.slackMaxSegmentBytes()
export const SLACK_REPLY_TOO_LARGE_FALLBACK = backend.slackFallbackText()

export function prepareSlackReplySegments(text: string): { segments: string[]; text: string } {
  return backend.prepareSlackReplySegments(text)
}
