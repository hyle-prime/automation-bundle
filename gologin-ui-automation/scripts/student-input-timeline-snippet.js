// Run in ChatGPT Login Helper's service-worker Console, not the page Console.
(async () => {
  if (!globalThis.chrome?.storage?.local || !chrome.runtime?.getManifest) {
    console.warn('Open ChatGPT Login Helper > Service worker > Inspect, then run this snippet there.');
    return;
  }
  const stored = await chrome.storage.local.get('operator.student.diagnostics');
  const live = chrome.storage.session?.get ? (await chrome.storage.session.get('operator.student.workflow'))['operator.student.workflow'] || {} : {};
  const commands = ['openForm','fill','submit','status','openEmailLink','uploadDocuments','resumeSession','authorizeGmail'];
  const phases = ['intent','completed','failed','cancelled'];
  const states = ['idle','starting','running','opening','filling','submitting','checking','checking_document','restarting','verified','manual_required','rejected','unknown','cancelled','stopped','failed','error'];
  const safeJobId = value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
  const events = ['started','start_failed','command_started','command_completed','command_failed','command_cancelled','open_form_frame_ready',
    'message_delivery_failed','transport_lost','worker_restarted_with_unresolved_intent',
    ...['start','dispatch','transport_ready','character','rebound','guard_rejected','settle_start','settle_complete','complete','failed','blocked'].map(event => 'input_'+event)];
  const fields = ['school','first_name','last_name','birth_month','birth_day','birth_year','email','submit'];
  const reasons = ['student_input_scope_rejected','student_input_sender_rejected','student_input_target_changed',
    'student_input_target_occluded','student_input_frame_occluded','student_input_readonly','student_input_focus_changed',
    'student_input_value_changed','student_input_cancelled','student_input_channel_failed'];
  const rejectionCodes = ['invalid_student_request','student_client_already_started','student_transport_busy','invalid_student_capability',
    'expired_student_transport','invalid_student_reply','conflicting_student_reply','stale_student_reply','student_handler_error'];
  const nativeCodes = ['native_auth_expired_or_invalid','native_auth_unavailable','native_bridge_unreachable','native_bridge_error',
    'student_workflow_unavailable','student_workflow_request_rejected','native_runtime_error','native_response_invalid'];
  const deliveryReasons = ['receiver_missing','response_port_closed','empty_response','message_rejected','native_connection_failed'];
  const codes = ['control_missing','control_ambiguous','school_option_unavailable','month_option_unavailable','field_readback_timeout',
    'form_condition_timeout','trusted_input_failed','trusted_input_unavailable','command_timeout','message_delivery_failed',
    'identity_changed','form_not_ready','form_command_rejected','command_failed','verification_rate_limited','verification_http_error'].map(code => 'student_'+code);
  const records = Array.isArray(stored['operator.student.diagnostics']) ? stored['operator.student.diagnostics'] : [];
  const rows = records.slice(-500).filter(row => row && events.includes(row.event)).map(row => ({
    event: row.event,
    ...(safeJobId(row.jobId) ? { jobId: row.jobId } : {}),
    ...(typeof row.version === 'string' && /^\d+\.\d+\.\d+$/.test(row.version) ? { version: row.version } : {}),
    ...Object.fromEntries(['at','flowRunCount','inputSequence','characterIndex','elapsedMs']
      .filter(key => Number.isFinite(row[key]) && row[key] >= 0).map(key => [key,row[key]])),
    ...(phases.includes(row.phase) ? { phase: row.phase } : {}),
    ...(commands.includes(row.command) ? { command: row.command } : {}),
    ...(codes.includes(row.code) ? { code: row.code } : {}),
    ...(['probe','entry','entryRetry','entryGateStatus','fill','submit','status'].includes(row.operation) ? { operation: row.operation } : {}),
    ...(deliveryReasons.includes(row.deliveryReason) ? { deliveryReason: row.deliveryReason } : {}),
    ...(fields.includes(row.field) ? { field: row.field } : {}),
    ...(['fill','click'].includes(row.action) ? { action: row.action } : {}),
    ...(['dom','browser','unknown'].includes(row.transport) ? { transport: row.transport } : {}),
    ...(reasons.includes(row.inputReason) ? { inputReason: row.inputReason } : {}),
    ...(rejectionCodes.includes(row.rejectionCode) ? { rejectionCode: row.rejectionCode } : {}),
    ...(nativeCodes.includes(row.nativeCode) ? { nativeCode: row.nativeCode } : {}),
    ...([400,401,403,409,413,429,500,503].includes(row.httpStatus) ? { httpStatus: row.httpStatus } : {}),
    ...(row.targetState && typeof row.targetState === 'object' ? { targetState: Object.fromEntries([
      'connected','focused','focusChanged','sessionMatches','markerMatches','ariaDisabled','disabled','readOnly','inert','rendered','hitSelfOrDescendant'
    ].filter(key => typeof row.targetState[key] === 'boolean').map(key => [key,row.targetState[key]])) } : {})
  }));
  const manifest = chrome.runtime.getManifest();
  const report = { capture: 'GLA_STUDENT_INPUT_TIMELINE_V2',capturedAt: new Date().toISOString(),
    version: /^\d+\.\d+\.\d+$/.test(manifest.version) ? manifest.version : 'unknown',
    current: { source: 'chrome.storage.session:operator.student.workflow',state: states.includes(live.state) ? live.state : 'unknown',
      ...(safeJobId(live.jobId) ? { jobId: live.jobId } : {}),
      ...(Number.isInteger(live.flowRunCount) && live.flowRunCount >= 1 && live.flowRunCount <= 1001 ? { run: live.flowRunCount } : {}),
      ...(commands.includes(live.command?.method) ? { command: live.command.method } : {}),
      ...(phases.includes(live.command?.phase) ? { phase: live.command.phase } : {}) },rows };
  const output = JSON.stringify(report,null,2);
  console.log(output);
  if (typeof copy === 'function') copy(output);
  return report;
})();
