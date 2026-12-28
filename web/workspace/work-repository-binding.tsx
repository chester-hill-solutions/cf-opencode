import { useEffect, useEffectEvent, useReducer, useRef } from "react"
import { Button } from "@aboiteau/ui"
import { AGENT_PREFERENCES_PATH, PINNED_STARTS_HEADER, type AgentPreferences } from "../../src/agent-preferences"
import type { BranchReference, WorkspaceRepositoryBinding, WorkspaceRepositorySelection } from "../../src/workspace-repository"
import { branchReference, parseWorkspaceBranch, parseWorkspaceRepositoryURL } from "../shared/contracts/workspace-repository"
import { api, apiResponse, ApiError } from "../shared/api"
import { BranchForm, BranchSummary } from "./work-branch-form"
import { compareSavedBranch, updateBranchAttempt, type BranchAttempt } from "./branch-recovery"
import { parseConversations } from "./data"
import { bindWorkspaceRepository, readWorkspaceRepository } from "./work-data"

type Defaults = Pick<AgentPreferences, "workspaceRepo" | "workspaceBranch"> & { pinnedStarts: boolean }
type Selection = WorkspaceRepositorySelection
type Binding = WorkspaceRepositoryBinding
type State =
  | { phase: "checking" | "loading" | "saving" | "unknown" | "conflict" | "unsupported" }
  | { phase: "editing"; defaults: Defaults | null; error?: string }
  | { phase: "ready"; binding: Binding | null }
  | { phase: "mismatch"; binding: Binding | null }
  | { phase: "retry"; selection: Selection; binding: Binding | null; discardPending?: true }

const initialState: State = { phase: "checking" }

const allowed: Record<State["phase"], readonly State["phase"][]> = {
  checking: ["ready", "retry", "mismatch", "unknown"],
  ready: ["loading", "checking"],
  loading: ["editing"],
  editing: ["editing", "saving", "ready"],
  saving: ["unknown", "ready", "retry", "conflict", "unsupported"],
  conflict: [],
  unsupported: [],
  unknown: ["checking"],
  retry: ["saving", "unknown"],
  mismatch: ["checking"],
}

function transition(current: State, next: State): State {
  return allowed[current.phase].includes(next.phase) ? next : current
}

export interface BranchSource {
  scope: string | null
  token: string
  conversation: string
  attempt?: BranchAttempt
  listed?: BranchReference
  onSaved(conversation: string, branch: BranchReference): void
}

async function readDefaults(): Promise<Defaults | null> {
  try {
    const response = await apiResponse("", AGENT_PREFERENCES_PATH, { signal: AbortSignal.timeout(10000) })
    const value = await response.json() as Defaults
    return { pinnedStarts: response.headers.get(PINNED_STARTS_HEADER) === "1",
      workspaceRepo: value.workspaceRepo === "" ? "" : parseWorkspaceRepositoryURL(value.workspaceRepo),
      workspaceBranch: parseWorkspaceBranch(value.workspaceBranch) }
  } catch { return null }
}

async function findBranch(conversation: string, signal: AbortSignal) {
  const list = await api<unknown>("", "/api/conversations", { signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
  return parseConversations(list).find(item => item.key === conversation)?.branch
}

async function reconcile(source: BranchSource, attempted: Selection | undefined, expected: BranchReference | undefined,
  signal: AbortSignal): Promise<State> {
  const { conversation, token } = source
  const binding = await readWorkspaceRepository(token, conversation, signal)
  const listed = attempted && !expected && binding ? await findBranch(conversation, signal) : expected
  const result = compareSavedBranch(binding, attempted, listed)
  if (result === "retry" && attempted) return { phase: "retry", binding, selection: attempted }
  if (result === "mismatch") return { phase: "mismatch", binding }
  return { phase: "ready", binding }
}

function rejectedSave(cause: unknown, selection: Selection): State | null {
  if (!(cause instanceof ApiError)) return null
  if (cause.status === 409) {
    const { details } = cause
    if (details && typeof details === "object" && "code" in details && details.code === "WORKSPACE_DISCARD_PENDING") {
      return { phase: "retry", selection, binding: null, discardPending: true }
    }
    return { phase: "conflict" }
  }
  if (cause.status === 422) return { phase: "unsupported" }
  return null
}

function clearAttempt(source: BranchSource, selection: Selection | undefined) {
  if (!selection) return
  try { updateBranchAttempt(source.scope, { conversation: source.conversation, selection }, true) } catch {
    // A later reopen will compare any stale local record against server state.
  }
}

/** The panel is keyed by conversation and unmounted on agent/session changes. */
export function useBranchSetup(source: BranchSource) {
  const [state, set] = useReducer(transition, initialState)
  const expected = useRef(source.listed)
  const attempted = useRef(source.attempt?.selection)
  const busy = useRef(false)
  const active = useRef<AbortController | null>(null)
  const focus = useRef(false)

  function confirmed(binding: Binding) {
    expected.current = branchReference(binding)
    if (attempted.current) {
      clearAttempt(source, attempted.current)
      attempted.current = undefined
      source.onSaved(source.conversation, expected.current)
    }
    set({ phase: "ready", binding })
  }

  async function check(signal: AbortSignal) {
    if (busy.current) return
    busy.current = true
    set({ phase: "checking" })
    try {
      const next = await reconcile(source, attempted.current, expected.current, signal)
      if (signal.aborted) return
      if (next.phase === "ready" && next.binding) confirmed(next.binding)
      else set(next)
    } catch {
      if (!signal.aborted) set({ phase: "unknown" })
    } finally { if (!signal.aborted) busy.current = false }
  }

  const readInitial = useEffectEvent(check)
  /**
   * @effect Check the selected conversation before allowing a prompt.
   * @effect-deps none
   * @effect-side-effects Read binding and any interrupted save, cancel on close.
   * @effect-why-not-loader The keyed Work panel owns its tab-local recovery state.
   */
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    void readInitial(controller.signal)
    return () => { active.current = null; busy.current = false; controller.abort() }
  }, [])

  async function edit() {
    if (busy.current) return
    set({ phase: "loading" })
    const defaults = await readDefaults()
    set({ phase: "editing", defaults })
  }

  async function save(selection: Selection) {
    if (busy.current || !["editing", "retry"].includes(state.phase)) return
    try {
      updateBranchAttempt(source.scope, { conversation: source.conversation, selection })
    } catch {
      if (state.phase === "editing") set({ ...state, error: "Couldn’t store this tab’s recovery details. Nothing was sent. Check browser storage or resolve earlier branch saves." })
      else set({ phase: "unknown" })
      return
    }
    busy.current = true
    attempted.current = selection
    focus.current = true
    set({ phase: "saving" })
    try {
      const binding = await bindWorkspaceRepository(source.token, source.conversation, selection)
      if (active.current) confirmed(binding)
    } catch (cause) {
      const refusal = rejectedSave(cause, selection)
      if (refusal) {
        if (refusal.phase !== "retry") clearAttempt(source, attempted.current)
        set(refusal)
      } else if (active.current) set({ phase: "unknown" })
    } finally { busy.current = false }
  }

  const recheck = () => {
    focus.current = true
    if (active.current) void check(active.current.signal)
  }
  const cancel = () => { focus.current = true; set({ phase: "ready", binding: null }) }
  function focusNext(node: HTMLElement | null) {
    if (!node || !focus.current) return
    focus.current = false
    node.focus()
  }
  return { state, edit, cancel, save, recheck, focusNext }
}

type Setup = ReturnType<typeof useBranchSetup>

function FreshConversation() {
  return <a href="/workspace/?new=1" target="_blank" rel="noopener noreferrer">Open a new conversation in another tab</a>
}

function retryMessage(state: Extract<State, { phase: "retry" }>) {
  if (state.discardPending) {
    return "Workspace discard is pending. Your draft is still here. Ask the operator to check the status and finish the original discard request. Then retry saving this branch in this conversation."
  }
  const reason = state.binding ? "Branch saved, but missing from Work." : "No branch save found."
  return reason + " Retry the same selection to confirm it."
}

function Recovery({ state, recheck, save, focusNext }: Setup) {
  if (state.phase === "unsupported") return <div tabIndex={-1} ref={focusNext}>
    <p role="alert">This deployment cannot start at the requested commit. Keep your draft here and contact the operator.</p>
  </div>
  if (state.phase === "conflict") return <div tabIndex={-1} ref={focusNext}>
    <p role="alert">This conversation already has a branch or has accepted work. Your draft is still here.</p>
    <FreshConversation />
  </div>
  if (state.phase === "retry") return <div tabIndex={-1} ref={focusNext}>
    <p role="alert">{retryMessage(state)}</p>
    <dl className="review-facts">
      <div><dt>Repository</dt><dd>{state.selection.repository}</dd></div>
      <div><dt>Branches</dt><dd>{state.selection.baseBranch} → {state.selection.workingBranch}</dd></div>
      <div><dt>Starting commit</dt><dd>{state.selection.expectedBaseCommit ?? "Latest at checkout"}</dd></div>
    </dl>
    <Button variant="outline" onPress={() => void save(state.selection)}>Retry saving branch</Button>
  </div>
  return <div tabIndex={-1} ref={focusNext}>
    <p role="alert">{state.phase === "mismatch"
      ? "This branch does not match the saved selection. Check again or start a new conversation."
      : "Couldn’t confirm the branch. Keep this tab open until Work confirms your save."}</p>
    {state.phase === "mismatch" && state.binding && <BranchSummary binding={state.binding} />}
    <div className="work-actions">
      <Button variant="outline" onPress={recheck}>Check saved branch</Button>
      {state.phase === "mismatch" && <FreshConversation />}
    </div>
  </div>
}

function BranchContent({ setup, selectionAllowed }: { setup: Setup; selectionAllowed: boolean }) {
  const { state, edit, cancel, save, focusNext, recheck } = setup
  switch (state.phase) {
    case "ready":
      if (state.binding) return <div role="status" tabIndex={-1} ref={focusNext}>
        <BranchSummary binding={state.binding} />
        {state.binding.status === "pending" && <div className="work-actions">
          <p className="connection-note">Saved in Work. Checkout starts with your first request. Check again after it starts to see the commit.</p>
          <Button size="sm" variant="outline" onPress={recheck}>Check saved branch</Button>
        </div>}
      </div>
      return selectionAllowed ? <div className="work-actions" ref={focusNext} tabIndex={-1}>
        <Button variant="outline" onPress={() => void edit()}>Set up a branch</Button>
        <span className="connection-note">Optional · Use your default repository or choose another.</span>
      </div> : null
    case "loading": return <p role="status">Reading your defaults…</p>
    case "editing": return <>
      <BranchForm defaults={state.defaults} onSave={save} onCancel={cancel} pending={false} />
      {state.error && <p role="alert">{state.error}</p>}
    </>
    case "checking": return <p role="status">Checking branch…</p>
    case "saving": return <p role="status">Saving this branch in Work…</p>
    default: return <Recovery {...setup} />
  }
}

export function WorkRepositoryBinding(props: { setup: Setup; selectionAllowed: boolean }) {
  return <div className="review-body branch-setup"><BranchContent {...props} /></div>
}
