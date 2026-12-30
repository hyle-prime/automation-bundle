// Only finite identifiers may leave the extension as diagnostics. Never include input values or URLs.
export const STUDENT_EXTENSION_ERROR_CODES = [
  'student_tab_url_invalid', 'student_entry_denied', 'student_entry_service_unavailable', 'student_message_delivery_failed',
  'student_form_command_rejected', 'student_form_not_ready', 'student_identity_changed',
  'student_command_failed', 'student_document_failed', 'student_control_missing',
  'student_control_ambiguous', 'student_school_option_unavailable', 'student_month_option_unavailable',
  'student_trusted_input_failed', 'student_trusted_input_unavailable',
  'student_field_readback_timeout', 'student_form_condition_timeout', 'student_command_timeout',
  'student_verification_rate_limited', 'student_verification_http_error',
] as const;
export const STUDENT_DIAGNOSTIC_FIELDS = ['school', 'first_name', 'last_name', 'birth_month', 'birth_day', 'birth_year', 'email'] as const;
export const STUDENT_REQUEST_REJECTION_CODES = [
  'invalid_student_request', 'student_client_already_started', 'student_transport_busy',
  'invalid_student_capability', 'expired_student_transport', 'invalid_student_reply',
  'conflicting_student_reply', 'stale_student_reply', 'student_handler_error',
] as const;
export function studentRequestRejectionCode(error: unknown): typeof STUDENT_REQUEST_REJECTION_CODES[number] {
  return error instanceof Error && STUDENT_REQUEST_REJECTION_CODES.includes(error.message as any)
    ? error.message as typeof STUDENT_REQUEST_REJECTION_CODES[number] : 'student_handler_error';
}
export const STUDENT_COMMAND_METHODS = ['openForm', 'resumeSession', 'fill', 'submit', 'status', 'openEmailLink', 'uploadDocuments', 'authorizeGmail'] as const;
// These errors describe an unsubmitted form. Ambiguous delivery and identity
// changes are deliberately excluded; the worker awaits the service decision.
export const STUDENT_PRE_SUBMIT_RETRY_CODES = [
  'student_form_not_ready', 'student_entry_service_unavailable', 'student_control_missing',
  'student_school_option_unavailable', 'student_month_option_unavailable',
  'student_field_readback_timeout', 'student_form_condition_timeout',
] as const;
export interface StudentCommandFailure {
  code: typeof STUDENT_EXTENSION_ERROR_CODES[number];
  command: typeof STUDENT_COMMAND_METHODS[number];
  field?: typeof STUDENT_DIAGNOSTIC_FIELDS[number];
}
export function studentCommandFailure(value: unknown): StudentCommandFailure | undefined {
  if (!value || typeof value !== 'object') return;
  const error = value as Record<string, unknown>;
  if (!STUDENT_EXTENSION_ERROR_CODES.includes(error.code as any) || !STUDENT_COMMAND_METHODS.includes(error.command as any)) return;
  return { code: error.code as StudentCommandFailure['code'], command: error.command as StudentCommandFailure['command'],
    ...(STUDENT_DIAGNOSTIC_FIELDS.includes(error.field as any) ? { field: error.field as StudentCommandFailure['field'] } : {}) };
}
