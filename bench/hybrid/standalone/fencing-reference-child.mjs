// Child-process harness for PORT-3-FENCING-REFERENCE synthetic tests.
// No production behavior; communicates only through private fixture files.
import { existsSync, renameSync, writeFileSync } from "node:fs"
import { readFileSync } from "node:fs"
import { HEAD_KEY } from "../../../runtime/stow/workspace.mjs"
import {
  openFencedAuthority, StaleFenceError,
} from "./fencing-reference.mjs"
import {
  createFencedWorkspaceApi, createFileWorkspaceApi, createPromptAdapter, createProviderAdapter,
  createStowAdapter, createUsageAdapter, runTurn,
} from "./fencing-reference-adapters.mjs"

function writeResult(path, value) {
  const temporary = path + "." + process.pid + ".tmp"
  writeFileSync(temporary, JSON.stringify(value) + "\n", { mode: 0o600 })
  renameSync(temporary, path)
}

async function waitForFile(path, timeoutMs = 30000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) {
    if (existsSync(path)) return
    await Bun.sleep(20)
  }
  throw new Error("child timed out waiting for " + path)
}

async function waitFileOnly(request) {
  try {
    await waitForFile(request.path, request.timeoutMs ?? 100)
    writeResult(request.resultPath, { ok: true })
  } catch (error) {
    writeResult(request.resultPath, { ok: false, error: error?.message ?? String(error) })
  }
}

async function claimContend(request) {
  const authority = await openFencedAuthority(request.directory, { scope: request.scope })
  try {
    if (request.openedPath) writeResult(request.openedPath, { opened: true })
    if (request.startPath) await waitForFile(request.startPath)
    const owner = await authority.claimOwner({
      expectedGeneration: request.expectedGeneration, ownerNonce: request.ownerNonce, now: request.now,
    })
    writeResult(request.resultPath, { ok: true, owner })
  } catch (error) {
    writeResult(request.resultPath, {
      ok: false, name: error?.name, code: error?.code, message: error?.message ?? String(error),
    })
  } finally {
    await authority.close()
  }
}

async function turnWindow(request) {
  const authority = await openFencedAuthority(request.directory, { scope: request.scope })
  const owner = await authority.claimOwner({
    expectedGeneration: 0, ownerNonce: "child-owner-" + request.window, now: request.turn.now,
  })
  const fence = { scope: request.scope, generation: owner.generation, ownerNonce: owner.ownerNonce }
  const adapters = {
    prompt: createPromptAdapter(authority, { directory: request.adapterRoot }),
    "workspace-edit": createStowAdapter(authority, createFileWorkspaceApi(request.workspaceRoot)),
    usage: createUsageAdapter(authority),
    "provider-charge": createProviderAdapter(authority, {
      directory: request.adapterRoot, idempotentReadback: false,
    }),
  }
  const crashWindow = request.window === "W5" ? "W1" : request.window
  const hang = async payload => {
    if (payload.window !== crashWindow) return
    writeResult(request.readyPath, { ...payload, clockNow: Date.now() })
    await new Promise(() => { setInterval(() => {}, 60000) })
  }
  try {
    await runTurn(authority, fence, adapters, request.turn, {
      w0: hang, w1: hang, w2: hang, w3: hang, w4: hang,
    })
    writeResult(request.readyPath, { error: "window-not-reached" })
  } catch (error) {
    writeResult(request.readyPath, {
      error: error?.message ?? String(error), name: error?.name, code: error?.code,
    })
  }
}

async function staleHolder(request) {
  const authority = await openFencedAuthority(request.directory, { scope: request.scope })
  try {
    const owner = await authority.claimOwner({
      expectedGeneration: 0, ownerNonce: "paused-old-owner", now: request.turn.now,
    })
    const oldFence = { scope: request.scope, generation: owner.generation, ownerNonce: owner.ownerNonce }
    const reserveResponse = await authority.settingsRequest(oldFence, new Request("https://settings/usage/reserve", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationID: request.conversationID, reservationID: request.reservationID, costUSD: 0.25,
      }),
    }))
    const grant = await reserveResponse.json()
    if (!reserveResponse.ok || grant.ok !== true) throw new Error("paused owner reservation failed")
    await authority.intentEffect(oldFence, {
      kind: "prompt", operationID: request.reservationID,
      request: { sessionID: "ses_paused", messageID: "msg_" + request.reservationID, text: "paused original" },
      lookup: { sessionID: "ses_paused", messageID: "msg_" + request.reservationID },
    }, { now: request.turn.now })
    const workspaceApi = createFileWorkspaceApi(request.workspaceRoot)
    const head = await workspaceApi.get(HEAD_KEY)
    writeResult(request.readyPath, {
      fence: oldFence, grant,
      headEtag: head.etag, bytes: Array.from(head.data), clockNow: Date.now(),
    })
    await waitForFile(request.triggerPath)
    const attempts = []
    async function attempt(name, operation) {
      try {
        await operation()
        attempts.push({ name, rejected: false })
      } catch (error) {
        attempts.push({
          name, rejected: error instanceof StaleFenceError || error?.code === "FENCING_STALE_FENCE",
          nameOfError: error?.name, code: error?.code, message: error?.message ?? String(error),
        })
      }
    }
    await attempt("commit-direct", () => authority.commit(oldFence, tx => tx.put("fencing:v1:stale-probe", "forbidden")))
    await attempt("settings-usage", () => authority.settingsRequest(oldFence, new Request("https://settings/usage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationID: request.conversationID, sessionID: "ses_paused", sourceID: "evt_paused",
        date: grant.date, costUSD: 0.05, input: 1, output: 1,
      }),
    })))
    await attempt("settings-release", () => authority.settingsRequest(oldFence, new Request("https://settings/usage/release", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        conversationID: request.conversationID, reservationID: request.reservationID, date: grant.date,
      }),
    })))
    const boundApi = createFencedWorkspaceApi(workspaceApi, authority, oldFence)
    await attempt("stow-head-put", () => boundApi.put(HEAD_KEY, new TextEncoder().encode("{\"stale\":true}"), {
      ifMatch: head.etag, contentType: "application/json",
    }))
    const revisionID = "99999999-9999-4999-8999-999999999999"
    const stow = createStowAdapter(authority, workspaceApi)
    await attempt("stow-edit", () => stow.dispatch(oldFence, { operationID: request.reservationID }, {
      expectedRevision: request.baseRevision, revisionID, edits: [{ path: "README.md", data: "stale edit\n" }],
    }))
    const prompt = createPromptAdapter(authority, { directory: request.adapterRoot })
    await attempt("prompt", () => prompt.dispatch(oldFence, { operationID: request.reservationID }, {
      sessionID: "ses_paused", text: "stale prompt",
    }))
    await attempt("effect-complete", () => authority.completeEffect(oldFence, {
      kind: "prompt", operationID: request.reservationID,
    }, { result: { stale: true } }))
    const rows = await authority.readSettingsRows()
    const effects = await authority.listOperationEffects(request.reservationID)
    writeResult(request.resultPath, {
      attempts,
      readback: {
        settingsKeys: [...rows.keys()].sort(),
        hold: rows.get("reservation:" + request.conversationID) ?? null,
        effects: effects.map(effect => ({
          kind: effect.kind, operationID: effect.operationID, state: effect.state,
        })),
      },
    })
  } catch (error) {
    writeResult(request.resultPath, { error: error?.message ?? String(error), code: error?.code })
  } finally {
    await authority.close()
  }
}

const requestPath = process.argv[2]
if (!requestPath) throw new Error("child request file is required")
const request = JSON.parse(readFileSync(requestPath, "utf8"))
// Pin the fixture clock in the child so Settings retention checks never use real Date.now.
const fixedClock = request.clockNow ?? request.turn?.now
if (fixedClock !== undefined) {
  if (typeof fixedClock !== "number" || !Number.isFinite(fixedClock)) throw new TypeError("fixture child clock is invalid")
  Date.now = () => fixedClock
}
if (request.mode === "wait-file") await waitFileOnly(request)
else if (request.mode === "claim-contend") await claimContend(request)
else if (request.mode === "turn-window") await turnWindow(request)
else if (request.mode === "stale-holder") await staleHolder(request)
else throw new Error("unknown child mode")
