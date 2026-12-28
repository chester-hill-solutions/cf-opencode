import { wasm } from "./runtime.js"

function numeric(value: unknown) {
  return typeof value === "number" ? value : NaN
}

export const nameQuota = {
  day(now: number) {
    return wasm.agent_name_quota_day(now)
  },
  action(request: Request) {
    // Preserve short-circuit method reads, including the separate PUT check after JSON.
    const get = request.method === "GET"
    const post = !get && request.method === "POST"
    const put = !get && !post && request.method === "PUT"
    return wasm.agent_name_quota_action(+get, +post, +put)
  },
  edit(policy: boolean, model: number, version: unknown, limit: unknown) {
    return wasm.agent_name_quota_edit(+policy, model, numeric(version), numeric(limit))
  },
  state(today: number, model: number, row: { day: unknown; count: unknown; version: unknown; limit: unknown }) {
    return wasm.agent_name_quota_state(today, numeric(row.day), numeric(row.count), numeric(row.version), model, numeric(row.limit))
  },
}
