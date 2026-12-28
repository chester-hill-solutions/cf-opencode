/**
 * Archive member validation. The checks run in blood/backend/tar.blood.
 *
 * Restore archives come from R2 and are therefore attacker-controlled if the
 * bucket is ever compromised. `tar` will happily write `../../etc/passwd` or an
 * absolute path, so every archive is listed and checked before extraction.
 */
import { baseBackend as backend } from "./blood/api-base"

/** True when no member can escape the extraction root. */
export function safeArchiveMembers(list: string): boolean {
  return backend.safeArchiveMembers(list)
}

export function assertSafeArchiveMembers(list: string): void {
  if (!safeArchiveMembers(list)) {
    throw new Error("archive contains a member that escapes the extraction root")
  }
}

/**
 * True when a link target is relative and cannot climb out of the extraction
 * root. Hard-link targets are stored separately from member names, so the
 * member-name check alone does not cover them.
 */
export function safeRelativeLink(target: string): boolean {
  return backend.safeRelativeLink(target)
}

/**
 * True when a resolved link target stays inside the extraction root. Used for
 * workspace symlinks: a link to harness state would let the agent read provider
 * credentials through a path that never names the state root.
 */
export function linkStaysInside(root: string, target: string): boolean {
  return backend.linkStaysInside(root, target)
}
