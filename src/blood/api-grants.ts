import type { NativeCheckGrantConstantsJson } from "./types.js"
import { callOut, callText, jsonForBlood, wasm } from "./runtime.js"

function jsonOut<T>(
  input: unknown,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return JSON.parse(callText(invoke, jsonForBlood(input))) as T
}

export const grantsBackend = {
  nativeCheckGrantConstants(): NativeCheckGrantConstantsJson {
    const raw = callOut((out, outLength) => wasm.native_check_grant_constants(out, outLength))
    return JSON.parse(raw) as NativeCheckGrantConstantsJson
  },
  nativeCheckGrantKey(turnID: string): string {
    return callText((p, l, o, ol) => wasm.native_check_grant_key(p, l, o, ol), JSON.stringify(turnID))
  },
  nativeCheckGrantParse<T>(value: unknown): T {
    return jsonOut(value, (p, l, o, ol) => wasm.native_check_grant_parse(p, l, o, ol))
  },
  nativeCheckGrantHasAdmission(input: unknown): boolean {
    return jsonOut<boolean>(input, (p, l, o, ol) => wasm.native_check_grant_has_admission(p, l, o, ol)) === true
  },
  nativeCheckGrantPinnedRequest<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_pinned_request(p, l, o, ol))
  },
  nativeCheckGrantReserveRequest<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_reserve_request(p, l, o, ol))
  },
  nativeCheckGrantAdmission<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_admission(p, l, o, ol))
  },
  nativeCheckGrantReserve<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_reserve(p, l, o, ol))
  },
  nativeCheckGrantAccessPrecheck<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_access_precheck(p, l, o, ol))
  },
  nativeCheckGrantAssert<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_assert(p, l, o, ol))
  },
  nativeCheckGrantAssertAction<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_assert_action(p, l, o, ol))
  },
  nativeCheckGrantPinOwner<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_pin_owner(p, l, o, ol))
  },
  nativeCheckGrantSourceCheck<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_source_check(p, l, o, ol))
  },
  nativeCheckGrantPinReusable<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_pin_reusable(p, l, o, ol))
  },
  nativeCheckGrantCurrentOwner<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_current_owner(p, l, o, ol))
  },
  nativeCheckGrantRevokeTarget<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_revoke_target(p, l, o, ol))
  },
  nativeCheckGrantRevoke<T>(input: unknown): T {
    return jsonOut(input, (p, l, o, ol) => wasm.native_check_grant_revoke(p, l, o, ol))
  },
}
