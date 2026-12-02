import { randomBytes } from "node:crypto"
import { closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { validRepositoryCloneCredential } from "../workspace-repository"
import {
  ownedDirectory, parseImportScope, parseManagedImportScope, parseManagedStowConfig,
  privateJSON, privateText, stowReadiness, verifyManagedStowBinary,
} from "./importer-scope"

function flush(path: string) {
  const fd = openSync(path, "r")
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function writePrivate(directory: string, name: string, value: string) {
  const path = join(directory, name)
  writeFileSync(path, value + "\n", { flag: "wx", mode: 0o600 })
  flush(path)
}

function repositorySelection(path: string) {
  const envelope = privateJSON(path)
  if (!envelope || typeof envelope !== "object" || !("workspaceRepository" in envelope)) {
    throw new Error("Expected the repository selection returned by the workspace API")
  }
  return envelope.workspaceRepository
}

type Scope = ReturnType<typeof parseImportScope>
type Authority =
  | { kind: "external"; ready: unknown; validated: ReturnType<typeof stowReadiness> }
  | { kind: "managed"; stow: ReturnType<typeof parseManagedStowConfig> }
type InstallInput = { scope: Scope; token?: string; authority: Authority }
type ExternalArguments = [string, string, string, string, string, string, string, ...string[]]
type ManagedArguments = [string, string, string, string, string, string, string, string, ...string[]]

function validExternalArguments(args: string[]): args is ExternalArguments {
  return args.length === 7 || args.length === 8
}

function validManagedArguments(args: string[]): args is ManagedArguments {
  return args.length === 8 || args.length === 9
}

function externalInput(root: string, args: ExternalArguments): InstallInput {
  const [, tenantID, conversationID, workspaceID, bucket, selectionFile, readyFile, tokenFile] = args
  const scope = parseImportScope({ schemaVersion: 1, tenantID, conversationID, workspaceID, bucket,
    binding: repositorySelection(selectionFile) })
  const ready = privateJSON(readyFile)
  const validated = stowReadiness(root, scope, ready)
  return { scope, authority: { kind: "external", ready, validated }, token: repositoryToken(tokenFile) }
}

function managedInput(args: ManagedArguments): InstallInput {
  const [, tenantID, conversationID, workspaceID, bucket, selectionFile, binaryPath, binarySHA256, tokenFile] = args
  const scope = parseManagedImportScope({ schemaVersion: 1, tenantID, conversationID, workspaceID, bucket,
    binding: repositorySelection(selectionFile) })
  const stow = parseManagedStowConfig({ schemaVersion: 1, binaryPath, binarySHA256 })
  verifyManagedStowBinary(stow)
  return { scope, authority: { kind: "managed", stow }, token: repositoryToken(tokenFile) }
}

function repositoryToken(path: string | undefined): string | undefined {
  const token = path ? privateText(path) : undefined
  if (token !== undefined && !validRepositoryCloneCredential(token)) throw new Error("Invalid repository credential")
  return token
}

function hasFile(root: string, name: string): boolean {
  return lstatSync(join(root, name), { throwIfNoEntry: false }) !== undefined
}

function currentScope(root: string, input: InstallInput): Scope {
  if (input.authority.kind === "external") {
    if (hasFile(root, "managed-stow.json")) throw new Error("Existing scope uses managed Stow authority")
    return parseImportScope(privateJSON(join(root, "scope.json")))
  }
  if (hasFile(root, "stow-ready.json")) throw new Error("Existing scope uses external Stow authority")
  return parseManagedImportScope(privateJSON(join(root, "scope.json")))
}

function currentAuthority(root: string, input: InstallInput, scope: Scope): unknown {
  if (input.authority.kind === "external") {
    return stowReadiness(root, scope, privateJSON(join(root, "stow-ready.json")))
  }
  const actual = parseManagedStowConfig(privateJSON(join(root, "managed-stow.json")))
  verifyManagedStowBinary(actual)
  return actual
}

function verifyExisting(root: string, input: InstallInput): void {
  ownedDirectory(root, 0o077)
  const existingScope = currentScope(root, input)
  const actualAuthority = currentAuthority(root, input, existingScope)
  const expectedAuthority = input.authority.kind === "external" ? input.authority.validated : input.authority.stow
  if (JSON.stringify(existingScope) !== JSON.stringify(input.scope) || JSON.stringify(actualAuthority) !== JSON.stringify(expectedAuthority)) {
    throw new Error(input.authority.kind === "external"
      ? "Existing importer configuration differs from the requested installation"
      : "Existing managed importer configuration differs from the requested installation")
  }
  if (!privateText(join(root, "peer-token")) ||
    (input.token !== undefined && privateText(join(root, "github-token")) !== input.token)) {
    throw new Error(input.authority.kind === "external"
      ? "Existing importer configuration differs from the requested installation"
      : "Existing managed importer configuration differs from the requested installation")
  }
}

function installTarget(directory: string): { root: string; parent: string } {
  const target = resolve(directory), parent = realpathSync(dirname(target))
  ownedDirectory(parent, 0o022)
  return { root: join(parent, basename(target)), parent }
}

function existingTarget(root: string, parent: string, input: InstallInput): "existing" | undefined {
  const existing = lstatSync(root, { throwIfNoEntry: false })
  if (!existing) return undefined
  ownedDirectory(root, 0o077)
  if (!readdirSync(root).length) return undefined
  verifyExisting(root, input)
  flush(parent)
  return "existing"
}

function stageAuthority(stage: string, input: InstallInput): void {
  if (input.authority.kind === "external") {
    writePrivate(stage, "stow-ready.json", JSON.stringify(input.authority.ready))
  } else {
    writePrivate(stage, "managed-stow.json", JSON.stringify({ schemaVersion: 1, ...input.authority.stow }))
  }
}

function installAtomically(root: string, parent: string, input: InstallInput): "installed" | "existing" {
  const stage = mkdtempSync(join(parent, ".import-scope-"))
  try {
    writePrivate(stage, "scope.json", JSON.stringify({ schemaVersion: 1, ...input.scope }))
    stageAuthority(stage, input)
    writePrivate(stage, "peer-token", randomBytes(32).toString("base64url"))
    if (input.token !== undefined) writePrivate(stage, "github-token", input.token)
    flush(stage)
    try { renameSync(stage, root) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error
      verifyExisting(root, input)
      flush(parent)
      return "existing"
    }
    flush(parent)
    return "installed"
  } finally { rmSync(stage, { force: true, recursive: true }) }
}

function provision(root: string, parent: string, input: InstallInput): "installed" | "existing" {
  return existingTarget(root, parent, input) ?? installAtomically(root, parent, input)
}

export function provisionImportScope(args: string[]): "installed" | "existing" {
  if (!validExternalArguments(args)) {
    throw new Error("Usage: import-host init SCOPE_DIRECTORY TENANT_ID CONVERSATION_ID WORKSPACE_ID BUCKET SELECTION_JSON STOW_READY_JSON [GITHUB_TOKEN_FILE]")
  }
  const { root, parent } = installTarget(args[0])
  return provision(root, parent, externalInput(root, args))
}

export function provisionManagedImportScope(args: string[]): "installed" | "existing" {
  if (!validManagedArguments(args)) {
    throw new Error("Usage: import-host init-managed SCOPE_DIRECTORY TENANT_ID CONVERSATION_ID WORKSPACE_ID BUCKET SELECTION_JSON STOW_BINARY STOW_SHA256 [GITHUB_TOKEN_FILE]")
  }
  const { root, parent } = installTarget(args[0])
  return provision(root, parent, managedInput(args))
}
