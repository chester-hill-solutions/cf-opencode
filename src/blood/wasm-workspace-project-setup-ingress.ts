export interface WorkspaceProjectSetupIngressWasmExports {
  project_setup_ingress_route(input: number, length: number, out: number, capacity: number): number
  project_setup_ingress_access(authorized: number, input: number, length: number, out: number, capacity: number): number
  project_setup_ingress_key(configured: number, input: number, length: number, out: number, capacity: number): number
  project_setup_ingress_report(present: number, collector: number, approval: number, out: number, capacity: number): number
  project_setup_ingress_unavailable(out: number, capacity: number): number
}
