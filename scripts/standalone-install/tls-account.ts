import type { ServiceAccountPlan } from "./account"
import {
  accountEntryText, provisionAccount, removeAccount, type AccountOps, type AccountState,
} from "./activation-host"

export interface TlsAccountNames { user: string; group: string }

export interface TlsAccountArtifacts {
  plan: ServiceAccountPlan
  account: AccountState
  identity?: { user: string; group: string; uid: number; gid: number }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export function prepareTlsAccount(names: TlsAccountNames, artifacts: TlsAccountArtifacts, ops: AccountOps) {
  const account = provisionAccount(artifacts.plan, artifacts.account, ops)
  artifacts.identity = { user: names.user, group: names.group, uid: account.uid, gid: account.gid }
  return account
}

/** Remove and verify from attempted flags and names so partial provisioning is not reported clean. */
export function cleanTlsAccount(
  names: TlsAccountNames, artifacts: TlsAccountArtifacts, ops: AccountOps, processes: (uid: number) => number[],
): string[] {
  const errors: string[] = []
  const identity = artifacts.identity
  if (identity && processes(identity.uid).length > 0) {
    errors.push("refusing account removal while processes remain for " + identity.user)
    return errors
  }
  errors.push(...removeAccount(artifacts.plan, artifacts.account, ops))
  try {
    if (accountEntryText(ops, "passwd", names.user) !== undefined) errors.push("service user remains: " + names.user)
    if (accountEntryText(ops, "group", names.group) !== undefined) errors.push("service group remains: " + names.group)
  } catch (error) { errors.push("verify account removal: " + errorMessage(error)) }
  return errors
}

export function tlsAccountChecks(names: TlsAccountNames, ops: AccountOps, errors: string[]) {
  function entryAbsent(database: "passwd" | "group", name: string) {
    try { return accountEntryText(ops, database, name) === undefined }
    catch (error) { errors.push("inspect " + database + " entry: " + errorMessage(error)); return false }
  }
  return { accountGone: entryAbsent("passwd", names.user), groupGone: entryAbsent("group", names.group) }
}
