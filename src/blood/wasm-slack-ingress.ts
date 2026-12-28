export interface SlackIngressWasmExports {
  slack_canary_plan(input: number, length: number, out: number, outLength: number): number
  slack_ingress_plan(input: number, length: number, out: number, outLength: number): number
  slack_receipt_target(configured: number, channel: number, timestamp: number): number
  slack_receipt_message(text: number, files: number): number
  slack_receipt_route(mention: number, dm: number, thread: number): number
  slack_receipt_engaged(status: number): number
  slack_receipt_success(httpOk: number, ok: number, alreadyReacted: number): number
}
