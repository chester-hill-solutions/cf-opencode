type TicketTextExport = (input: number, length: number, out: number, outLength: number) => number

export interface TicketIntakeWasmExports {
  ticket_intake_receipt_key: TicketTextExport
  ticket_intake_repository: TicketTextExport
  ticket_intake_parse: TicketTextExport
  ticket_intake_render: TicketTextExport
}
