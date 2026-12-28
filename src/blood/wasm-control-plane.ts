/** Wasm export signatures for conversation control-plane decisions. */
export interface ControlPlaneWasmExports {
  control_plane_constants(input: number, length: number, out: number, outLength: number): number
  control_plane_blocking_phase(input: number, length: number): number
  control_plane_denial_feedback(input: number, length: number, out: number, outLength: number): number
  control_plane_answer_input(input: number, length: number, out: number, outLength: number): number
  control_plane_answer_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_answer_error(input: number, length: number, out: number, outLength: number): number
  control_plane_owner_gate(input: number, length: number, out: number, outLength: number): number
  control_plane_pending_form(input: number, length: number): number
  control_plane_pending_forms_access(input: number, length: number, out: number, outLength: number): number
  control_plane_questions_precheck(input: number, length: number, out: number, outLength: number): number
  control_plane_questions_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_questions_unavailable(input: number, length: number, out: number, outLength: number): number
  control_plane_slack_input_gate(input: number, length: number, out: number, outLength: number): number
  control_plane_slack_blocked(input: number, length: number, out: number, outLength: number): number
  control_plane_slack_cancel(input: number, length: number): number
  control_plane_slack_form_index(input: number, length: number, out: number, outLength: number): number
  control_plane_slack_form_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_slack_catch_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_scoped(input: number, length: number): number
  control_plane_permission_unknown(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_fallback(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_owner_session(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_reply_decision(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_live_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_error_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_generic_gate(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_scoped_result(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_resolved_telemetry(input: number, length: number, out: number, outLength: number): number
  control_plane_permission_clear_failed(input: number, length: number, out: number, outLength: number): number
  control_plane_repository_turn_id(input: number, length: number, out: number, outLength: number): number
  control_plane_reply_upgrade_gate(input: number, length: number, out: number, outLength: number): number
  control_plane_reply_form_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_form_observation_plan(input: number, length: number, out: number, outLength: number): number
  control_plane_ok_response(input: number, length: number, out: number, outLength: number): number
}
