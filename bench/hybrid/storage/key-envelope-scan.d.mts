// Declarations for marker-secret hygiene helpers (#461 fixture).
export interface MarkerEntry {
  name: string
  value: string
}

export interface ScanMarkerEntry {
  name?: string
  value: string
}

export interface ScanSurface {
  name: string
  value: unknown
}

export interface MarkerLeak {
  surface: string
  marker: string
}

export interface MarkerScanReport {
  status: "clean" | "leaked"
  synthetic: true
  label: string
  scannedSurfaces: string[]
  checkedMarkers: string[]
  leaks: MarkerLeak[]
}

export function scanForMarkerLeaks(options: {
  markers: Array<string | ScanMarkerEntry>
  surfaces: ScanSurface[]
}): MarkerScanReport
export function assertNoMarkerLeaks(options: {
  markers: Array<string | ScanMarkerEntry>
  surfaces: ScanSurface[]
}): MarkerScanReport
export function serializeSafeSummary(value: unknown, markers?: Array<string | ScanMarkerEntry>): string
