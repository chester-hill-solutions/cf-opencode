---
name: aboiteau-work
description: Submit work to Aboiteau, inspect or stop a Work turn, read its retained reply, or preview GitHub review conditions. Use with an authorized Aboiteau MCP server.
---

Use the configured Aboiteau MCP server. Ask for the conversation key if the
user or current Work context hasn't supplied one. Use the tool discovery schema
for input and output fields. For calls about an existing turn, include its
exact turn ID.

- To preview a GitHub review request, call `preview_github_review` with the
  conversation, PR number, reviewer type and numeric GitHub ID, target branch,
  and required labels. Use the Work conversation's selected repository. Report
  the match reason and exact PR head. Treat the result as a preview only.
- For an explicit request to start work, call `submit` with queue delivery.
  Keep the same idempotency key when retrying an uncertain acknowledgement.
  Record the turn ID from the result.
- To follow a turn, use `status` or a bounded `wait`. Report questions or
  approvals to the user and use `answer` only with their decision.
- Once the target turn finishes, use `read` with that turn ID. Report whether
  the reply is available and keep the turn ID with the result.
- Keep a feedback outcome with each delegated turn. Record what worked or what
  got in the way. When authorized to file feedback, file observed friction using
  a sanitized reproduction, attach repeat cases to the existing issue, and keep
  the report link with the private turn receipt.
- Use `cancel` for an explicit stop request. Report confirmed interruption
  and settlement from the response.

Schedule rules are managed in Aboiteau Workspace. To read a scheduled result
in Codex, use the Work turn ID from its run receipt.
