import { describe, expect, test } from "bun:test";
import {
  githubReviewOccurrenceIdentity,
  matchGitHubReview,
  matchGitHubReviewState,
  parseGitHubReviewEvent,
  revalidateGitHubReview,
  verifyGitHubReviewSignature,
  type GitHubReviewEvent,
  type GitHubReviewRule,
} from "../src/github-review-trigger";

const sha = "0123456789abcdef0123456789abcdef01234567";

function payload(overrides: Record<string, unknown> = {}) {
  const result = {
    action: "review_requested",
    repository: { id: 123, full_name: "acme/widget", private: true },
    number: 42,
    pull_request: {
      base: { ref: "main", repo: { id: 123 } },
      head: { sha },
      draft: false,
      labels: [{ name: "ready" }],
      state: "open",
      title: "untrusted prose",
      body: "unbounded pull request prose that must not enter the normalized event",
    },
    requested_reviewer: { id: 77, login: "reviewer" },
    ...overrides,
  };
  for (const key of Object.keys(overrides)) {
    if (overrides[key] === undefined) delete (result as Record<string, unknown>)[key];
  }
  return result;
}

const rule: GitHubReviewRule = {
  repositoryID: 123,
  repository: "acme/widget",
  reviewer: { kind: "user", id: 77 },
  baseBranch: "main",
  labels: ["ready"],
};

function eventFrom(input = payload()): GitHubReviewEvent {
  const parsed = parseGitHubReviewEvent(input);
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed.event;
}

describe("GitHub review trigger foundation", () => {
  test("verifies GitHub's published HMAC test vector", async () => {
    expect(await verifyGitHubReviewSignature(
      new TextEncoder().encode("Hello, World!"),
      "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
      "It's a Secret to Everybody",
    )).toBe(true);
  });

  test("rejects missing, malformed, and byte-tampered signatures including Unicode bodies", async () => {
    const body = new TextEncoder().encode("review 🧪");
    const signature = "sha256=" + [...new Uint8Array(await crypto.subtle.sign(
      "HMAC",
      await crypto.subtle.importKey("raw", new TextEncoder().encode("secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
      body,
    ))].map((n) => n.toString(16).padStart(2, "0")).join("");
    expect(await verifyGitHubReviewSignature(body, signature, "secret")).toBe(true);
    const tampered = body.slice();
    tampered.set([(tampered.at(-1) ?? 0) ^ 1], tampered.length - 1);
    expect(await verifyGitHubReviewSignature(tampered, signature, "secret")).toBe(false);
    expect(await verifyGitHubReviewSignature(body, null, "secret")).toBe(false);
    expect(await verifyGitHubReviewSignature(body, "sha1=bad", "secret")).toBe(false);
  });

  test("normalizes bounded fields and excludes pull request prose and unknown fields", () => {
    const parsed = parseGitHubReviewEvent(payload({ delivery_id: "ignored" }));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.event).toEqual({
      repositoryID: 123,
      repository: "acme/widget",
      pullNumber: 42,
      baseBranch: "main",
      baseRepositoryID: 123,
      headSHA: sha,
      draft: false,
      labels: ["ready"],
      state: "open",
      reviewer: { kind: "user", id: 77 },
    });
    expect(JSON.stringify(parsed.event)).not.toContain("untrusted prose");
    expect(matchGitHubReview(rule, parsed.event)).toEqual({ matched: true, reason: "matched" });
  });

  test("rejects invalid SHA and mismatched base repository", () => {
    expect(parseGitHubReviewEvent({ ...payload(), pull_request: { ...payload().pull_request, head: { sha: "bad" } } }))
      .toEqual({ ok: false, reason: "invalid-sha" });
    expect(parseGitHubReviewEvent({ ...payload(), pull_request: { ...payload().pull_request, base: { ref: "main", repo: { id: 999 } } } }))
      .toEqual({ ok: false, reason: "repository-mismatch" });
  });

  test("reports each deterministic filter reason", () => {
    const event = eventFrom();
    expect(matchGitHubReview({ ...rule, repositoryID: 999 }, event).reason).toBe("wrong-repository");
    expect(matchGitHubReview({ ...rule, reviewer: { kind: "team", id: 77 } }, event).reason).toBe("wrong-reviewer");
    expect(matchGitHubReview({ ...rule, baseBranch: "release" }, event).reason).toBe("wrong-base-branch");
    expect(matchGitHubReview(rule, { ...event, draft: true }).reason).toBe("draft");
    expect(matchGitHubReview(rule, { ...event, state: "closed" }).reason).toBe("closed");
    expect(matchGitHubReview({ ...rule, labels: ["ready", "security"] }, event))
      .toEqual({ matched: false, reason: "missing-labels", missingLabels: ["security"] });
  });

  test("recognizes a requested team and uses head SHA in occurrence identity", () => {
    const input = payload({ requested_reviewer: undefined, requested_team: { id: 456, slug: "reviewers" } });
    const parsed = parseGitHubReviewEvent(input);
    expect(parsed.ok && parsed.event.reviewer).toEqual({ kind: "team", id: 456 });
    const first = githubReviewOccurrenceIdentity("rule-1", 123, 42, sha);
    expect(githubReviewOccurrenceIdentity("rule-1", 123, 42, sha.toUpperCase())).toBe(first);
    expect(githubReviewOccurrenceIdentity("rule-1", 123, 42, "1123456789abcdef0123456789abcdef01234567")).not.toBe(first);
    expect(githubReviewOccurrenceIdentity("rule-2", 123, 42, sha)).not.toBe(first);
  });

  test("rejects contradictory requester fields and bounded or invalid state", () => {
    expect(parseGitHubReviewEvent(payload({ requested_team: { id: 456 } })).ok).toBe(false);
    expect(parseGitHubReviewEvent(payload({ requested_reviewer: null })).ok).toBe(false);
    expect(parseGitHubReviewEvent(payload({ repository: { id: "123", full_name: "acme/widget" } })).ok).toBe(false);
    expect(parseGitHubReviewEvent(payload({ pull_request: { ...payload().pull_request, state: "merged" } })).ok).toBe(false);
    expect(parseGitHubReviewEvent(payload({ pull_request: { ...payload().pull_request, base: { ref: "x".repeat(256), repo: { id: 123 } } } })).ok).toBe(false);
    expect(parseGitHubReviewEvent(payload({ pull_request: { ...payload().pull_request, labels: Array.from({ length: 101 }, () => ({ name: "x" })) } })).ok).toBe(false);
    expect(parseGitHubReviewEvent(payload({ pull_request: { ...payload().pull_request, head: { sha: "a".repeat(64) } } })).ok).toBe(true);
  });

  test("revalidates current PR identity and head before matching", () => {
    const event = eventFrom();
    expect(revalidateGitHubReview(rule, event, { ...event, headSHA: "f".repeat(40) }, true))
      .toEqual({ matched: false, reason: "superseded" });
    expect(revalidateGitHubReview(rule, event, { ...event, pullNumber: 43 }, true))
      .toEqual({ matched: false, reason: "wrong-pull-request" });
    expect(revalidateGitHubReview(rule, event, { ...event, repositoryID: 999 }, true))
      .toEqual({ matched: false, reason: "wrong-repository" });
    expect(matchGitHubReviewState(rule, event, true)).toEqual({ matched: true, reason: "matched" });
  });
});
