export function requiredWorkerSignals(file: string, text: string): { call: string; line?: number }[]
export function checkWorkerTelemetry(read?: (file: string) => string): { spans: number; events: number }
export function tightenTelemetry(current: Record<string, number>, baseline: Record<string, number>): Record<string, number>
