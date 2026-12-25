import { callJson, callOut, wasm } from "./runtime.js"

export interface ImagesContainerInstanceJson {
  vcpu: 1
  memoryMib: 2048
  diskMb: 8192
}

export type ImagesInstanceProfileJson =
  | { ok: true; kind: "container"; instance: { vcpu: number; memoryMib: number; diskMb: number } }
  | { ok: true; kind: "standard"; profile: "standard-1" | "standard-2" }
  | { ok: true; kind: "custom"; instance: { vcpu: number; memoryMib: number; diskMb: number } }
  | { ok: false; error: string }

export interface ImagesSettingsJson {
  EVENTED_CANARY_KEY?: string
  EVENTED_FRESH_CONVERSATIONS?: string
  CONTAINER_INSTANCE_PROFILE?: string
}

export interface ImagesCanaryJson {
  evented: boolean
}

export type ImagesStartGateJson =
  | { ok: true; eventedCanary: boolean; image: string }
  | { ok: false; error: string }

export type ImagesStartPlanJson =
  | { ok: true; image: string; instanceKind: "container"; includeEnv: boolean }
  | { ok: true; image: string; instanceKind: "standard"; profile: "standard-1" | "standard-2"; includeEnv: boolean }
  | { ok: true; image: string; instanceKind: "custom"; instance: { vcpu: number; memoryMib: number; diskMb: number }; includeEnv: boolean }
  | { ok: false; error: string }

export interface ImagesSnapshotGateJson {
  skip: boolean
}

export type ImagesSnapshotResumeJson = { ok: true } | { ok: false; error: string }

export interface ImagesBrokerTurnJson {
  broker: boolean
}

export type ImagesPrepareStoredJson =
  | { ok: true; action: "bind_evented" | "evaluate" }
  | { ok: false; error: string }

export interface ImagesPrepareSelectJson {
  action: "bind_base" | "check_fresh" | "canary_evented"
}

export interface ImagesPrepareFreshResultJson {
  action: "bind_base" | "bind_evented"
}

export interface ImagesFreshContainerJson {
  eligible: boolean
}

export interface ImagesFreshEntryJson {
  action: "continue" | "fetch_epoch" | "fetch_legacy" | "reject"
}

export interface ImagesFreshFetchedJson {
  ok: boolean
}

export interface ImagesFreshStateJson {
  fresh: boolean
}

export type ImagesCanaryEntryJson =
  | { action: "continue" | "fetch_epoch" | "fetch_legacy" }
  | { action: "throw"; error: string }

export interface ImagesCanaryFetchedJson {
  ok: boolean
  error: string
}

export type ImagesCanaryStateJson = { ok: true } | { ok: false; error: string }

export type ImagesLoadVariantJson =
  | { ok: true; bind: "evented" | null }
  | { ok: false; error: string }

export interface ImagesSnapshotClearJson {
  cleared: boolean
}

export interface ImagesSnapshotCaptureJson {
  save: boolean
  bytes: number | null
}

export const imagesBackend = {
  imagesContainerInstance(): ImagesContainerInstanceJson {
    return JSON.parse(callOut((out, outLength) => wasm.images_container_instance(out, outLength))) as ImagesContainerInstanceJson
  },
  imagesInstanceProfile(input: unknown): ImagesInstanceProfileJson {
    return callJson(input, (p, l, o, ol) => wasm.images_instance_profile(p, l, o, ol))
  },
  imagesSettings(input: unknown): ImagesSettingsJson {
    return callJson(input, (p, l, o, ol) => wasm.images_settings(p, l, o, ol))
  },
  imagesCanary(input: unknown): ImagesCanaryJson {
    return callJson(input, (p, l, o, ol) => wasm.images_canary(p, l, o, ol))
  },
  imagesStartGate(input: unknown): ImagesStartGateJson {
    return callJson(input, (p, l, o, ol) => wasm.images_start_gate(p, l, o, ol))
  },
  imagesStartPlan(input: unknown): ImagesStartPlanJson {
    return callJson(input, (p, l, o, ol) => wasm.images_start_plan(p, l, o, ol))
  },
  imagesSnapshotGate(input: unknown): ImagesSnapshotGateJson {
    return callJson(input, (p, l, o, ol) => wasm.images_snapshot_gate(p, l, o, ol))
  },
  imagesSnapshotResume(input: unknown): ImagesSnapshotResumeJson {
    return callJson(input, (p, l, o, ol) => wasm.images_snapshot_resume(p, l, o, ol))
  },
  imagesBrokerTurn(input: unknown): ImagesBrokerTurnJson {
    return callJson(input, (p, l, o, ol) => wasm.images_broker_turn(p, l, o, ol))
  },
  imagesPrepareStored(input: unknown): ImagesPrepareStoredJson {
    return callJson(input, (p, l, o, ol) => wasm.images_prepare_stored(p, l, o, ol))
  },
  imagesPrepareSelect(input: unknown): ImagesPrepareSelectJson {
    return callJson(input, (p, l, o, ol) => wasm.images_prepare_select(p, l, o, ol))
  },
  imagesPrepareFreshResult(input: unknown): ImagesPrepareFreshResultJson {
    return callJson(input, (p, l, o, ol) => wasm.images_prepare_fresh_result(p, l, o, ol))
  },
  imagesFreshContainer(input: unknown): ImagesFreshContainerJson {
    return callJson(input, (p, l, o, ol) => wasm.images_fresh_container(p, l, o, ol))
  },
  imagesFreshEntryDecision(input: unknown): ImagesFreshEntryJson {
    return callJson(input, (p, l, o, ol) => wasm.images_fresh_entry(p, l, o, ol))
  },
  imagesFreshFetchedDecision(input: unknown): ImagesFreshFetchedJson {
    return callJson(input, (p, l, o, ol) => wasm.images_fresh_fetched(p, l, o, ol))
  },
  imagesFreshState(input: unknown): ImagesFreshStateJson {
    return callJson(input, (p, l, o, ol) => wasm.images_fresh_state(p, l, o, ol))
  },
  imagesCanaryEntryDecision(input: unknown): ImagesCanaryEntryJson {
    return callJson(input, (p, l, o, ol) => wasm.images_canary_entry(p, l, o, ol))
  },
  imagesCanaryFetchedDecision(input: unknown): ImagesCanaryFetchedJson {
    return callJson(input, (p, l, o, ol) => wasm.images_canary_fetched(p, l, o, ol))
  },
  imagesCanaryState(input: unknown): ImagesCanaryStateJson {
    return callJson(input, (p, l, o, ol) => wasm.images_canary_state(p, l, o, ol))
  },
  imagesLoadVariant(input: unknown): ImagesLoadVariantJson {
    return callJson(input, (p, l, o, ol) => wasm.images_load_variant(p, l, o, ol))
  },
  imagesSnapshotClear(input: unknown): ImagesSnapshotClearJson {
    return callJson(input, (p, l, o, ol) => wasm.images_snapshot_clear(p, l, o, ol))
  },
  imagesSnapshotCapture(input: unknown): ImagesSnapshotCaptureJson {
    return callJson(input, (p, l, o, ol) => wasm.images_snapshot_capture(p, l, o, ol))
  },
}