/* Imported by the existing service worker. Native capability never enters a page. */
(() => {
  const KEY = 'operator.student.workflow'; const CLIENT = 'operator.student.client'; const DIAGNOSTICS = 'operator.student.diagnostics'; const RECOVERY = 'operator.student.recovery';
  const recoveryKeys = ['jobId','parentTabId','emailTabId','frameId','verificationId','programId','filledId','submittedId','emailLinkAttempted','documentUploadId','documentUploadCount','documentRequestId','documentRequestIds','documentPhase','documentFailureReason','recordText','errorCode','flowRunCount','flowRunLimit','message'];
  const preSubmitRetryCodes = ['student_form_not_ready','student_entry_service_unavailable','student_control_missing','student_school_option_unavailable','student_month_option_unavailable','student_field_readback_timeout','student_form_condition_timeout'];
  const recoveryState = () => Object.fromEntries(['state',...recoveryKeys].filter(key => state[key] !== undefined).map(key => [key,state[key]]));
  const origins = ['https://services.sheerid.com','https://my.sheerid.com','https://verify.sheerid.com'];
  const inputReasons = ['student_input_scope_rejected','student_input_sender_rejected','student_input_target_changed',
    'student_input_target_occluded','student_input_frame_occluded','student_input_readonly',
    'student_input_focus_changed','student_input_value_changed','student_input_cancelled','student_input_channel_failed'];
  let activeStudentFill;
  async function studentFillTransport() {
    // Verification must not opt into debugger input merely because a login
    // session ended. Keep compatibility mode until this browser is validated.
    if (await storageGet(SESSION_TRANSPORT_KEY) === 'dom') return 'dom';
    const setting = await chrome.storage.local.get('operator.student.inputTransport');
    return setting['operator.student.inputTransport'] === 'browser' ? 'browser' : 'dom';
  }
  async function authorizeStudentFillInput(payload, sender) {
    const scope = activeStudentFill;
    let url;
    try { url = new URL(sender?.url); } catch { return { ok: false, reason: 'student_input_sender_rejected' }; }
    const matches = scope && !cancelled && state.verificationId === scope.verificationId && state.programId === scope.programId
      && !['cancelled','stopped'].includes(state.state) && sender.id === chrome.runtime.id && sender.tab?.id === scope.tabId
      && sender.frameId === scope.frameId && payload.sessionId === scope.sessionId
      && payload.verificationId === scope.verificationId && payload.programId === scope.programId
      && origins.includes(url.origin) && /^\/verify\/([a-f0-9]{24})(?:\/|$)/i.exec(url.pathname)?.[1] === scope.programId
      && url.searchParams.getAll('verificationId').length === 1 && url.searchParams.get('verificationId') === scope.verificationId
      && ['fill','click'].includes(payload.action);
    return { ok: Boolean(matches), reason: matches ? undefined : 'student_input_scope_rejected' };
  }
  async function inspectStudentFillTarget(payload, sender, phase, expected, command) {
    const authorized = await authorizeStudentFillInput(payload,sender);
    if (!authorized.ok) return authorized;
    const response = await chrome.tabs.sendMessage(sender.tab.id, {
      namespace: 'operator.student', operation: 'trustedFillInspect', verificationId: payload.verificationId,
      programId: payload.programId, args: { sessionId: payload.sessionId, token: payload.token, action: payload.action, phase, expected }
    }, { frameId: sender.frameId });
    const result = response?.ok && response.result;
    if (!result?.ok || sender.frameId === 0) return result || { ok: false, reason: 'student_input_target_unavailable' };
    // Mouse events use top-level viewport coordinates even for an embedded form.
    const { frameTree } = await command('Page.getFrameTree',{});
    const frames = [];
    const collect = node => { frames.push(node); for (const child of node.childFrames || []) collect(child); };
    collect(frameTree);
    const frameIds = new Set(frames.filter(node => node !== frameTree && node.frame.url === sender.url).map(node => node.frame.id));
    // Chromium moves cross-origin verification frames to independent targets.
    const { targetInfos } = await command('Target.getTargets',{});
    for (const target of targetInfos || []) if (target.type === 'iframe' && target.url === sender.url) frameIds.add(target.targetId);
    const matches = [];
    for (const frameId of frameIds) {
      try { matches.push({ frameId,owner: await command('DOM.getFrameOwner',{ frameId }) }); } catch { /* Not a frame owned by this tab. */ }
    }
    if (matches.length !== 1) return { ok: false, reason: 'student_input_frame_ambiguous' };
    const owner = matches[0].owner;
    const { model } = await command('DOM.getBoxModel',{ backendNodeId: owner.backendNodeId });
    const quad = model?.content;
    if (!quad || quad.length !== 8 || !quad.every(Number.isFinite)
      || Math.abs(quad[1]-quad[3]) > 1 || Math.abs(quad[0]-quad[6]) > 1 || result.viewportWidth <= 0 || result.viewportHeight <= 0) {
      return { ok: false, reason: 'student_input_frame_geometry_rejected' };
    }
    const x = quad[0] + result.x * (quad[2]-quad[0])/result.viewportWidth;
    const y = quad[1] + result.y * (quad[7]-quad[1])/result.viewportHeight;
    const { cssVisualViewport } = await command('Page.getLayoutMetrics',{});
    if (!Number.isFinite(x) || !Number.isFinite(y) || !cssVisualViewport
      || x < 0 || y < 0 || x >= cssVisualViewport.clientWidth || y >= cssVisualViewport.clientHeight) {
      return { ok: false, reason: 'student_input_frame_offscreen' };
    }
    const hit = await command('DOM.getNodeForLocation',{ x: Math.round(x),y: Math.round(y) });
    if (hit.frameId !== matches[0].frameId && hit.backendNodeId !== owner.backendNodeId) return { ok: false,reason: 'student_input_frame_occluded' };
    return { ...result,x,y };
  }
  chrome.runtime.onMessage.addListener((message,sender,respond) => {
    if (message?.namespace === 'operator.student.inputDiagnostic') {
      (async () => {
        const authorized = await authorizeStudentFillInput(message.payload || {},sender);
        if (!authorized.ok) return { ok: false };
        const details = message.details || {};
        if (!['start','dispatch','transport_ready','character','rebound','guard_rejected','settle_start','settle_complete','complete','failed'].includes(details.event)) return { ok: false };
        if (!safeFields.includes(details.field) && details.field !== 'submit') return { ok: false };
        if (details.action !== message.payload.action) return { ok: false };
        await audit('input_'+details.event,details);
        return { ok: true };
      })().then(respond,() => respond({ ok: false }));
      return true;
    }
    if (message?.namespace !== 'operator.student.trustedFill') return;
    const payload = message.payload || {};
    (async () => {
      const authorized = await authorizeStudentFillInput(payload,sender);
      if (!authorized.ok) return { ...authorized,inputDispatched: false,fallbackAllowed: false };
      if (activeStudentFill.inputTransport !== 'browser') {
        if (message.checkTarget === true) {
          const response = await chrome.tabs.sendMessage(sender.tab.id,{
            namespace: 'operator.student',operation: 'trustedFillInspect',verificationId: payload.verificationId,
            programId: payload.programId,args: { sessionId: payload.sessionId,token: payload.token,action: payload.action,phase: 'check',expected: null }
          },{ frameId: sender.frameId });
          if (!response?.ok || !response.result?.ok) return { ok: false,reason: inputReasons.includes(response?.result?.reason) ? response.result.reason : 'student_input_target_changed',inputDispatched: false,fallbackAllowed: false };
          if (sender.frameId !== 0) {
            const parent = await chrome.tabs.sendMessage(sender.tab.id,{
              namespace: 'operator.student',operation: 'formFrameGuard',args: { frameUrl: sender.url,...response.result }
            },{ frameId: 0 });
            if (!parent?.ok || !parent.result?.ok) return { ok: false,reason: 'student_input_frame_occluded',inputDispatched: false,fallbackAllowed: false };
          }
        }
        return { ok: false,reason: 'student_dom_transport',transport: 'dom',fallbackAllowed: true,inputDispatched: false };
      }
      return { ...await GlaTrustedInput.dispatch(payload,sender,authorizeStudentFillInput,inspectStudentFillTarget),fallbackAllowed: false };
    })()
      .then(respond,
        () => respond({ ok: false,reason: 'student_trusted_input_failed',fallbackAllowed: false,inputDispatched: true }));
    return true;
  });
  const reasons = {
    outlook_pool_unavailable: 'Không đọc được kho Outlook. Kiểm tra đường dẫn kho_outlook.txt trong Operator.',
    outlook_pool_invalid: 'Kho Outlook có dòng sai định dạng email|password|refresh_token|client_id.',
    outlook_account_missing: 'Không có email của hồ sơ trong kho Outlook. Bổ sung đúng tài khoản rồi chạy lại.',
    outlook_account_conflict: 'Kho Outlook có thông tin kết nối xung đột cho cùng email.',
    outlook_authorization_failed: 'dongvanfb từ chối đọc Outlook. Kiểm tra tài khoản trong Operator.',
    outlook_mailbox_mismatch: 'Hộp thư dongvanfb trả về không khớp email trong hồ sơ. Chưa gửi form.',
    outlook_graph_failed: 'API dongvanfb chưa đọc được hộp thư. Kiểm tra tài khoản trong Operator.',
    student_selection_required: 'TXT đang trống. Thêm hồ sơ vào Student_info.txt rồi nhấn Ctrl+Shift+3.',
    student_records_busy: 'Các hồ sơ trong TXT đang được profile khác xử lý. Chờ hoàn tất rồi nhấn Ctrl+Shift+3.',
    gmail_setup_required: 'Gmail chưa được cấu hình. Hoàn tất thiết lập Gmail trong Operator.',
    gmail_authorization_failed: 'Chưa cấp được quyền đọc Gmail. Kiểm tra và hoàn tất màn hình đồng ý của Google.',
    already_running: 'Đang có tác vụ xác minh chạy. Theo dõi hoặc hủy tác vụ hiện tại.',
    student_data_changed: 'Student_info.txt đã thay đổi. Kiểm tra file và trạng thái tác vụ trong Operator.'
  };
  const startupErrors = {
    native_auth_expired_or_invalid: 'Kết nối với Operator đã hết hạn. Đóng rồi mở lại Operator và nhấn Ctrl+Shift+3.',
    native_auth_unavailable: 'Chưa có thông tin kết nối Operator. Mở Operator, chờ khởi động xong rồi nhấn Ctrl+Shift+3.',
    native_bridge_unreachable: 'Không kết nối được Operator. Mở lại Operator rồi nhấn Ctrl+Shift+3.',
    native_bridge_error: 'Operator gặp lỗi kết nối. Mở lại Operator rồi nhấn Ctrl+Shift+3.',
    student_workflow_unavailable: 'Operator chưa sẵn sàng chạy xác minh sinh viên. Mở lại Operator rồi nhấn Ctrl+Shift+3.',
    student_workflow_request_rejected: 'Operator không nhận yêu cầu khởi động. Kiểm tra trạng thái xác minh trong Operator.',
    native_runtime_error: 'Trình duyệt không liên lạc được native host. Kiểm tra ChatGPT Login Helper và mở lại Operator.',
    native_response_invalid: 'Operator trả thông tin khởi động chưa đầy đủ. Mở lại Operator rồi nhấn Ctrl+Shift+3.'
  };
  const rejectionHints = {
    student_client_already_started: 'Operator vẫn giữ tác vụ trước của profile này. Không chạy thêm; kiểm tra tác vụ cũ trước khi dừng hoặc nối lại.',
    student_transport_busy: 'Operator đã đủ số phiên đang hoạt động. Chờ hoặc kiểm tra các tác vụ hiện có.',
    invalid_student_request: 'Yêu cầu không đúng định dạng. Kiểm tra phiên bản Operator và extension.',
    invalid_student_capability: 'Phiên kết nối cũ không còn hợp lệ. Kiểm tra tác vụ trong Operator; không tự gửi lại form.',
    expired_student_transport: 'Phiên kết nối đã hết hạn. Kiểm tra trạng thái tác vụ trước khi chạy lại.',
    invalid_student_reply: 'Operator không nhận định dạng phản hồi. Kiểm tra phiên bản và log; không tự gửi lại thao tác.',
    conflicting_student_reply: 'Phản hồi tác vụ bị xung đột. Giữ nguyên tab và kiểm tra log.',
    stale_student_reply: 'Phản hồi thuộc tác vụ đã dừng hoặc phiên cũ. Giữ nguyên tab và kiểm tra trạng thái.',
    student_handler_error: 'Operator gặp lỗi nội bộ. Cần đối chiếu log backend; lỗi gốc không được hiển thị để bảo vệ dữ liệu.'
  };
  const nativeError = (code,response = {}) => Object.assign(new Error('Native student workflow connection failed.'), {
    code: Object.hasOwn(startupErrors, code) ? code : 'native_unknown_error',
    ...(Object.hasOwn(rejectionHints,response.rejectionCode) ? { rejectionCode: response.rejectionCode } : {}),
    ...([400,401,403,409,413,429,500,503].includes(response.httpStatus) ? { httpStatus: response.httpStatus } : {})
  });
  const commandErrors = {
    student_entry_service_unavailable: 'Trang ChatGPT báo chưa mở được xác minh. Kiểm tra kết nối; có thể nhấn Ctrl+Shift+3 để thử lại sau khi trang hoạt động.',
    student_verification_rate_limited: 'SheerID báo Verification Limit Exceeded hoặc HTTP 429. Việc chạy lại do Operator quyết định theo giới hạn đã cấu hình.',
    student_verification_http_error: 'Kết nối gửi xác minh bị lỗi; kết quả chưa rõ. Không tự gửi lại form.',
    student_tab_url_invalid: 'Tab sinh viên đã tải xong nhưng địa chỉ không hợp lệ. Kiểm tra tab vừa mở rồi nhấn Ctrl+Shift+3.',
    student_entry_denied: 'Không bấm được nút mở xác minh hoặc Try again. Kiểm tra nút có bị khóa, trùng hoặc trang đã thay đổi.',
    student_message_delivery_failed: 'Mất phản hồi từ tab xác minh. Kiểm tra tab và reload ChatGPT Login Helper; bước vừa gửi sẽ không tự chạy lại.',
    student_form_command_rejected: 'Form từ chối bước vừa thực hiện. Kiểm tra trạng thái và thông báo trên form đang mở.',
    student_form_not_ready: 'Form xác minh chưa xuất hiện trong thời gian chờ. Kiểm tra trang sinh viên và nút mở xác minh.',
    student_identity_changed: 'Phiên xác minh đã thay đổi khi mở form. Kiểm tra tab rồi bắt đầu lại bằng Ctrl+Shift+3.',
    student_command_failed: 'Không thực hiện được bước xác minh. Kiểm tra tab đang mở và trạng thái trong Operator.',
    student_document_failed: 'Không nhận đủ PDF hợp lệ hoặc không tải được tài liệu. Kiểm tra request_id trong popup với host trước khi chạy lại.',
    student_control_missing: 'Ô nhập chưa xuất hiện hoặc đang bị khóa.',
    student_trusted_input_unavailable: 'Chưa có phiên nhập trusted cho form. Reload extension và chạy lại bước điền trước khi gửi form.',
    student_trusted_input_failed: 'Thao tác điền hoặc bấm chưa hoàn tất. Kiểm tra popup che form, phiên thao tác và tab hiện tại; không tự gửi lại form.',
    student_control_ambiguous: 'Trang có nhiều ô nhập trùng nhau; cần kiểm tra form.',
    student_school_option_unavailable: 'Không nhận được lựa chọn trường sau 3 lần tìm. Kiểm tra mạng/proxy của profile.',
    student_month_option_unavailable: 'Không nhận được lựa chọn tháng sinh.',
    student_field_readback_timeout: 'Giá trị trong ô bị thay đổi hoặc chưa ổn định sau khi trang dựng lại form.',
    student_form_condition_timeout: 'Trang chưa đáp ứng điều kiện để tiếp tục trong thời gian chờ.'
  };
  const safeFields = ['school','first_name','last_name','birth_month','birth_day','birth_year','email'];
  const deliveryReasons = ['receiver_missing','response_port_closed','empty_response','message_rejected','native_connection_failed'];
  const documentPhases = ['native_request','native_validated','transfer_chunks','submit_intent','submitted'];
  const documentFailures = {
    native_timeout:'Host chưa trả xong PDF trong thời gian chờ.',
    native_cancelled:'Đã hủy chờ PDF; đối chiếu request_id trước khi gửi lại.',
    native_disconnected:'Host ngắt kết nối trước khi nhận đủ PDF.',
    native_host_error:'Host trả lỗi; đối chiếu request_id với host.',
    native_metadata:'Metadata không xác định được một transcript hợp lệ.',
    native_integrity:'PDF không khớp SHA-256 do host trả về.',
    native_protocol:'Dữ liệu PDF hoặc chunk không đúng giao thức.',
    native_failed:'Chưa lấy được transcript hợp lệ từ host.',
    workflow_stopped:'Đã có PDF nhưng tác vụ không còn hoạt động; chưa chuyển lên form.',
    page_transfer_failed:'Có PDF hợp lệ nhưng chưa chuyển đủ chunk vào form.',
    page_submit_failed:'Đã chuyển PDF vào form nhưng chưa xác nhận được Submit; không tự gửi lại.'
  };
  const fieldLabels = { school: 'trường', first_name: 'tên', last_name: 'họ', birth_month: 'tháng sinh', birth_day: 'ngày sinh', birth_year: 'năm sinh', email: 'email' };
  const commandError = (code,message) => Object.assign(new Error(message), { code });
  const recordText = record => {
    if (!record || ![record.schoolName,record.firstName,record.lastName,record.email].every(value => typeof value === 'string' && value.trim()) ||
      ![record.birthMonth,record.birthDay,record.birthYear].every(Number.isInteger)) return;
    return [record.schoolName,record.firstName,record.lastName,record.birthMonth,record.birthDay,record.birthYear,record.email].join('\n');
  };
  let running = false; let cancelled = false; let userCancelled = false; let state = { state: 'idle' }; let documentController;
  let diagnosticTail = Promise.resolve();
  const audit = (event,details = {}) => {
    const entry = { at: Date.now(), version: chrome.runtime.getManifest?.().version, event,
      jobId: state.jobId, command: state.command?.method, phase: state.command?.phase,
      ...(Number.isInteger(state.flowRunCount) ? { flowRunCount: state.flowRunCount } : {}),
      ...(deliveryReasons.includes(details.deliveryReason) ? { deliveryReason: details.deliveryReason } : {}),
      ...(inputReasons.includes(details.inputReason) ? { inputReason: details.inputReason } : {}),
      ...(documentPhases.includes(state.documentPhase) ? {documentPhase:state.documentPhase} : {}),
      ...(Object.hasOwn(documentFailures,state.documentFailureReason) ? {documentFailureReason:state.documentFailureReason} : {}),
      ...(typeof state.documentRequestId==='string'&&/^[a-f0-9-]{36}$/i.test(state.documentRequestId)?{documentRequestId:state.documentRequestId}:{}),
      ...(['probe','entry','entryRetry','entryGateStatus','fill','submit','status'].includes(details.operation) ? { operation: details.operation } : {}),
      ...(Object.hasOwn(startupErrors,details.nativeCode) ? { nativeCode: details.nativeCode } : {}),
      ...(Object.hasOwn(rejectionHints,details.rejectionCode) ? { rejectionCode: details.rejectionCode } : {}),
      ...([400,401,403,409,413,429,500,503].includes(details.httpStatus) ? { httpStatus: details.httpStatus } : {}),
      ...(Object.hasOwn(commandErrors,details.code) ? { code: details.code } : {}),
      ...(safeFields.includes(details.field) || details.field === 'submit' && event.startsWith('input_') ? { field: details.field } : {}),
      ...(['fill','click'].includes(details.action) ? { action: details.action } : {}),
      ...(['dom','browser','unknown'].includes(details.transport) ? { transport: details.transport } : {}),
      ...(Number.isInteger(details.characterIndex) && details.characterIndex >= 1 && details.characterIndex <= 512 ? { characterIndex: details.characterIndex } : {}),
      ...(Number.isSafeInteger(details.inputSequence) && details.inputSequence > 0 ? { inputSequence: details.inputSequence } : {}),
      ...(details.targetState && typeof details.targetState === 'object' ? {
        targetState: Object.fromEntries(['connected','focused','focusChanged','sessionMatches','markerMatches','ariaDisabled','disabled','readOnly','inert','rendered','hitSelfOrDescendant']
          .filter(key => typeof details.targetState[key] === 'boolean').map(key => [key,details.targetState[key]]))
      } : {}),
      ...(Number.isFinite(details.elapsedMs) && details.elapsedMs >= 0 ? { elapsedMs: details.elapsedMs } : {}) };
    console.info('[Student workflow]',JSON.stringify(entry));
    diagnosticTail = diagnosticTail.then(async () => {
      const old = (await chrome.storage.local.get(DIAGNOSTICS))[DIAGNOSTICS];
      await chrome.storage.local.set({ [DIAGNOSTICS]: [...(Array.isArray(old) ? old.slice(-499) : []),entry] });
    }).catch(() => {});
    return diagnosticTail;
  };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  // An outstanding Chrome read/message must not prevent the user from cancelling.
  // This ends only our wait; it never replays a delivered page operation.
  const openingWait = promise => new Promise((resolve,reject) => {
    let timer;
    const check = () => {
      if (cancelled) reject(new Error('Student workflow cancelled.'));
      else timer = setTimeout(check,250);
    };
    check();
    promise.then(value => { clearTimeout(timer); resolve(value); },error => { clearTimeout(timer); reject(error); });
  });
  const native = payload => new Promise((resolve,reject) => {
    chrome.runtime.sendNativeMessage('com.gla_chatgpt_login_bridge', { path: '/student-workflow', payload }, response => {
      if (chrome.runtime.lastError) reject(nativeError('native_runtime_error'));
      else if (!response) reject(nativeError('native_response_invalid'));
      else if (response.ok === false) reject(nativeError(response.reason,response));
      else if (response.ok !== true) reject(nativeError('native_response_invalid'));
      else resolve(response);
    });
  });
  const indicator = async () => {
    const status = state.state;
    const failed = ['error','failed','blocked','rejected','manual_required'].includes(status);
    const ended = ['idle','verified','cancelled','stopped','unknown',...['error','failed','blocked','rejected','manual_required']].includes(status);
    const text = status === 'verified' ? 'OK' : status === 'unknown' ? '?' : failed ? '!' : ['cancelled','stopped'].includes(status) ? 'STOP' : ended ? '' : 'RUN';
    const title = status === 'verified' ? 'Xác minh: đã nhận kết quả xác minh' : status === 'unknown' ? 'Xác minh: kết quả chưa rõ, mở popup để kiểm tra' : failed ? 'Xác minh: cần kiểm tra trạng thái trong popup' : ['cancelled','stopped'].includes(status) ? 'Xác minh: tác vụ đã dừng' : ended ? 'Xác minh sinh viên: Ctrl+Shift+3' : 'Xác minh: tác vụ đang chạy, mở popup để xem';
    // A toolbar permission/UI failure must never interrupt native receipts.
    await Promise.allSettled([
      Promise.resolve().then(() => chrome.action?.setBadgeText({ text })),
      Promise.resolve().then(() => chrome.action?.setBadgeBackgroundColor({ color: failed || status === 'unknown' ? '#B45309' : '#166534' })),
      Promise.resolve().then(() => chrome.action?.setTitle({ title }))
    ]);
  };
  const save = async () => { await chrome.storage.session.set({ [KEY]: state }); await chrome.storage.local.set({ [RECOVERY]: recoveryState() }); await indicator(); };
  const auth = action => ({ action, transportId: state.transportId, capability: state.capability });
  const identity = value => {
    try { const u = new URL(value); const programId = /^\/verify\/([a-f0-9]{24})(?:\/|$)/i.exec(u.pathname)?.[1]; const verificationId = u.searchParams.get('verificationId'); return origins.includes(u.origin) && !u.username && !u.password && programId && /^[a-f0-9]{24}$/i.test(verificationId || '') ? { verificationId, programId } : null; } catch { return null; }
  };
  const send = async (tabId,frameId,operation,args = {},extra = {},receiverDeadline) => {
    let response;
    const startedAt = Date.now();
    const deadline = receiverDeadline ?? Date.now() + 12000;
    while (true) {
      if (cancelled) throw new Error('Student workflow cancelled.');
      try { response = await chrome.tabs.sendMessage(tabId, { namespace: 'operator.student', operation, args, verificationId: state.verificationId, programId: state.programId, ...extra }, { frameId }); break; }
      catch (error) {
        // Chrome explicitly reports that no receiver existed: nothing was delivered.
        // A closed response port or missing receipt can follow a click and must never replay.
        const missing = error.message === 'Could not establish connection. Receiving end does not exist.';
        if (!missing || Date.now() >= deadline) {
          const closed = /message (?:port|channel) closed|channel closed before a response|asynchronous response.*message channel closed/i.test(String(error.message || ''));
          await audit('message_delivery_failed',{ operation,deliveryReason: missing ? 'receiver_missing' : closed ? 'response_port_closed' : 'message_rejected',elapsedMs: Date.now() - startedAt });
          throw commandError('student_message_delivery_failed','Official student form is unavailable.');
        }
        await sleep(100);
      }
    }
    if (!response) {
      await audit('message_delivery_failed',{ operation,deliveryReason: 'empty_response',elapsedMs: Date.now() - startedAt });
      throw commandError('student_message_delivery_failed','Official student form is unavailable.');
    }
    if (!response.ok) {
      if (inputReasons.includes(response.inputReason)) await audit('input_blocked',{
        operation,inputReason: response.inputReason,field: response.field,elapsedMs: Date.now() - startedAt
      });
      throw Object.assign(commandError(Object.hasOwn(commandErrors,response.code) ? response.code : ['entry','entryRetry'].includes(operation) ? 'student_entry_denied' : 'student_form_command_rejected','Official student form rejected the command.'), { field: safeFields.includes(response.field) ? response.field : undefined });
    }
    return response.result;
  };
  const frames = async () => (await chrome.webNavigation.getAllFrames({ tabId: state.parentTabId }) || []).map(frame => ({ ...frame, identity: identity(frame.url) })).filter(frame => frame.identity);
  const bind = async () => {
    const deadline = Date.now() + 12000;
    do {
      if (cancelled) throw new Error('Student workflow cancelled.');
      const available = await frames();
      if (available.length > 1 || available.length === 1 && (available[0].identity.verificationId !== state.verificationId || available[0].identity.programId !== state.programId)) throw new Error('Active verification frame changed or is ambiguous.');
      if (available.length === 1) { state.frameId = available[0].frameId; return available[0]; }
      await sleep(200);
    } while (Date.now() < deadline);
    throw new Error('Active verification frame did not return after navigation.');
  };
  const readStatus = async () => {
    const deadline = Date.now() + 12000;
    const pending = { step: 'pending', errorIds: [], verified: false, offerGranted: false };
    do {
      if (cancelled) throw new Error('Student workflow cancelled.');
      const tabId = state.emailTabId || state.parentTabId;
      const tab = await chrome.tabs.get(tabId);
      const u = new URL(tab.url || 'about:blank');
      if (state.emailTabId) {
        const id = identity(u.href);
        if (!id || id.verificationId !== state.verificationId || id.programId !== state.programId) {
          if (tab.status === 'loading' && u.href === 'about:blank') { await sleep(200); continue; }
          throw new Error('Email verification tab has an unrelated origin or session.');
        }
      } else {
        if (u.origin !== 'https://chatgpt.com' || !u.pathname.startsWith('/students/')) throw new Error('Student parent tab changed.');
        await bind();
      }
      let result;
      try {
        // Only retry transport delivery failures; application errors fail closed.
        const response = await chrome.tabs.sendMessage(tabId, { namespace: 'operator.student', operation: 'status', args: {}, verificationId: state.verificationId, programId: state.programId }, { frameId: state.emailTabId ? 0 : state.frameId });
        if (response && !response.ok) throw Object.assign(new Error(response.error || 'Verification status rejected.'), { application: true });
        result = response?.result;
      } catch (error) { if (error.application) throw error; }
      if (result && !['pending','unknown'].includes(result.step)) {
        if (['rateLimit','httpError','transportError'].includes(result.step)) {
          state.errorCode = result.step === 'rateLimit' ? 'student_verification_rate_limited' : 'student_verification_http_error';
          state.message = commandErrors[state.errorCode];
        }
        const { restartEligible, ...safeResult } = result;
        return state.emailTabId && result.step === 'error' && restartEligible === true ? { ...safeResult, restartRequired: true } : safeResult;
      }
      await sleep(200);
    } while (Date.now() < deadline);
    return pending;
  };
  const openForm = async () => {
    const oldTabs = [...new Set([state.emailTabId,state.parentTabId].filter(Number.isInteger))];
    if (oldTabs.length) await Promise.allSettled(oldTabs.map(tabId => chrome.tabs.remove(tabId)));
    for (const key of ['parentTabId','emailTabId','frameId','verificationId','programId','filledId','submittedId','emailLinkAttempted','documentUploadId','documentUploadCount','documentRequestId','documentRequestIds','documentPhase','documentFailureReason']) delete state[key];
    await save();
    const tab = await chrome.tabs.create({ url: 'https://chatgpt.com/students/2026/', active: true });
    state.parentTabId = tab.id; await save();
    let entryClicked = false; let gateClicked = false; let frameSeen = false;
    // The user explicitly chose to wait for the form without a time ceiling.
    // Authenticated heartbeats keep the command alive; explicit cancellation ends it.
    const startedAt = Date.now();
    const progress = async loading => {
      const message = loading ? 'Đang chờ trang sinh viên tải xong; tác vụ vẫn đang chạy.' : 'Trang đã tải; đang chờ form xác minh xuất hiện.';
      if (state.message !== message) { state.message = message; await save(); }
    };
    const openingSend = (frameId,operation,extra = {}) => openingWait(send(tab.id,frameId,operation,{},extra,Infinity));
    while (true) {
      if (cancelled) throw new Error('Student workflow cancelled.');
      const top = await openingWait(chrome.tabs.get(tab.id));
      const loading = top.status !== 'complete';
      await progress(loading);
      if (loading) { await sleep(250); continue; }
      const matches = await openingWait(frames());
      if (matches.length > 1) throw new Error('Ambiguous verification frames.');
      if (matches.length === 1) {
        if (!frameSeen) { frameSeen = true; await audit('open_form_frame_ready',{ elapsedMs: Date.now() - startedAt }); }
        const frame = matches[0];
        const result = await openingSend(frame.frameId,'probe', { verificationId: frame.identity.verificationId, allowEntryRetry: !gateClicked });
        if (result.gateClicked) gateClicked = true;
        if (result.ready) {
          // Read iframe identity again after a possible navigation/Try again.
          const fresh = await openingWait(frames());
          if (fresh.length !== 1 || fresh[0].identity.verificationId !== result.verificationId || fresh[0].identity.programId !== result.programId) throw commandError('student_identity_changed','Verification identity changed while opening the form.');
          Object.assign(state, fresh[0].identity, { frameId: fresh[0].frameId }); await save();
          return fresh[0].identity;
        }
      } else {
        if (top.status === 'complete') {
          let url;
          try { url = new URL(top.url); } catch { throw commandError('student_tab_url_invalid','Student tab URL is unavailable or invalid after loading.'); }
          if (url.origin === 'https://chatgpt.com') {
            if (url.pathname === '/students/claim') {
              if (!gateClicked) {
                // Never replay this mutation after a lost response; send fails the command.
                const result = await openingSend(0,'entryRetry', { allowEntryRetry: true });
                if (result.gateClicked) gateClicked = true;
              } else await openingSend(0,'entryGateStatus');
            } else if (!entryClicked && url.pathname.startsWith('/students/')) {
              const result = await openingSend(0,'entry'); entryClicked = !!result.clicked;
            }
          }
        }
      }
      await sleep(250);
    }
  };
  const execute = async command => {
    const { method,args = {} } = command;
    if (method === 'authorizeGmail') {
      const u = new URL(args.url);
      if (u.origin !== 'https://accounts.google.com' || u.pathname !== '/o/oauth2/v2/auth' || u.username || u.password || u.searchParams.get('response_type') !== 'code') throw new Error('Untrusted Gmail authorization URL.');
      await chrome.tabs.create({ url: u.href, active: true }); return { completed: true };
    }
    if (method === 'openForm') return openForm();
    if (method === 'resumeSession') {
      if (state.verificationId !== args.verificationId || state.programId !== args.programId || !Number.isInteger(state.parentTabId)) throw commandError('student_identity_changed','The saved recovery session does not match.');
      const tab = await chrome.tabs.get(state.emailTabId || state.parentTabId);
      const url = new URL(tab.url || 'about:blank');
      if (state.emailTabId) {
        const id = identity(url.href);
        if (!id || id.verificationId !== args.verificationId || id.programId !== args.programId) throw commandError('student_identity_changed','The email recovery session changed.');
      } else {
        if (url.origin !== 'https://chatgpt.com' || !url.pathname.startsWith('/students/')) throw commandError('student_identity_changed','The recovery parent changed.');
        await bind();
      }
      return { completed: true };
    }
    if (!state.verificationId) throw new Error('No selected verification session.');
    if (method === 'fill' || method === 'submit') {
      await bind();
      if (method === 'submit' && state.filledId !== state.verificationId) throw new Error('Fill must complete before submission.');
      if (method === 'submit') {
        if (state.submittedId === state.verificationId) throw new Error('Submission was already attempted; reconcile instead of repeating.');
        state.submittedId = state.verificationId; await save();
      }
      let result;
      if (activeStudentFill) throw new Error('Student form input is already running.');
      const scope = { tabId: state.parentTabId,frameId: state.frameId,verificationId: state.verificationId,
        programId: state.programId,sessionId: crypto.randomUUID(),inputTransport: await studentFillTransport() };
      activeStudentFill = scope;
      try { result = await send(scope.tabId,scope.frameId,method,args,{ fillSessionId: scope.sessionId }); }
      finally { if (activeStudentFill === scope) activeStudentFill = undefined; }
      if (method === 'fill' && result.completed) state.filledId = state.verificationId;
      return result;
    }
    if (method === 'status') {
      return readStatus();
    }
    if (method === 'uploadDocuments') {
      delete state.documentPhase; delete state.documentFailureReason;
      const attempt = state.documentUploadId === state.verificationId ? (state.documentUploadCount || 1) : 0;
      if (attempt >= 3) throw commandError('student_document_failed','Three document uploads have already been attempted for this session.');
      const tabId = state.emailTabId || state.parentTabId;
      const frameId = state.emailTabId ? 0 : (await bind()).frameId;
      const before = await readStatus();
      if (before.step === 'rateLimit') throw commandError('student_verification_rate_limited','Official page reached the verification limit.');
      if (before.step !== 'docUpload') throw commandError('student_document_failed','The exact document upload form is not visible.');
      if (attempt && before.documentRetryAllowed !== true) throw commandError('student_document_failed','The page has not returned an upload retry after document review.');
      state.documentUploadId = state.verificationId; state.documentUploadCount = attempt + 1; await save();
      let pdf;
      documentController = new AbortController();
      try {
        state.documentPhase='native_request'; await save(); await audit('document_phase');
        pdf = await StudentPdfNativeAdapter.requestTranscript(args.record, async requestId => {
          if ((state.documentRequestIds || []).includes(requestId)) throw new Error('Document request ID was already used.');
          state.documentRequestId = requestId; state.documentRequestIds = [...(state.documentRequestIds || []), requestId]; await save();
        }, documentController.signal);
        state.documentPhase='native_validated'; await save(); await audit('document_phase');
        const current = await native(auth('poll'));
        if (cancelled || current.terminal || ['stopped','failed'].includes(current.state)) throw Object.assign(new Error('Document workflow has stopped.'),{documentReason:'workflow_stopped'});
        if (pdf.kind !== 'transcript' || !(pdf.bytes instanceof Uint8Array) || !pdf.bytes.length) throw new Error('The bridge must return one validated transcript PDF.');
        const files = [];
        state.documentPhase='transfer_chunks'; await save(); await audit('document_phase');
        for (const [fileIndex,file] of [pdf].entries()) {
          const count = Math.ceil(file.bytes.byteLength / (192 * 1024));
          if (!count || count > 128) throw new Error('PDF cannot be sent to the form.');
          for (let index = 0; index < count; index++) {
            documentController.signal.throwIfAborted();
            const bytes = file.bytes.subarray(index * 192 * 1024, (index + 1) * 192 * 1024);
            let binary = '';
            for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
            await send(tabId, frameId, 'documentChunk', { requestId: pdf.requestId, fileIndex, fileCount: 1, chunkIndex: index, chunkCount: count, data: btoa(binary) });
          }
          files.push({ filename: file.filename, chunkCount: count, byteCount: file.bytes.byteLength });
        }
        documentController.signal.throwIfAborted();
        state.documentPhase='submit_intent'; await save(); await audit('document_phase');
        await send(tabId, frameId, 'documentCommit', { requestId: pdf.requestId, files });
        state.documentPhase='submitted'; await save(); await audit('document_phase');
        return { completed: true };
      } catch (error) {
        state.documentFailureReason=Object.hasOwn(documentFailures,error.documentReason)?error.documentReason:
          state.documentPhase==='submit_intent'?'page_submit_failed':state.documentPhase==='transfer_chunks'?'page_transfer_failed':state.documentPhase==='native_validated'?'workflow_stopped':'native_failed';
        await save(); await audit('document_failed');
        if (error.code === 'student_verification_rate_limited') throw error;
        throw commandError('student_document_failed', error.message || 'Document upload failed.');
      }
      finally { pdf?.bytes?.fill(0); documentController = undefined; }
    }
    if (method === 'openEmailLink') {
      const u = new URL(args.url);
      if (!origins.includes(u.origin) || u.username || u.password || ![`/verify/${state.programId}`,`/verify/${state.programId}/`].includes(u.pathname) || u.searchParams.getAll('verificationId').length !== 1 || u.searchParams.get('verificationId') !== state.verificationId) throw new Error('Email link does not match the active official program and verification.');
      if (state.emailLinkAttempted) throw new Error('Email link was already attempted; reconcile instead of repeating.');
      state.emailLinkAttempted = true; await save();
      const tab = await chrome.tabs.create({ url: u.href, active: true }); state.emailTabId = tab.id; await save();
      return { completed: true };
    }
    throw new Error('Unsupported native student workflow command.');
  };
  const executeWithHeartbeat = async command => {
    let finished = false, heartbeatError, timer;
    let pendingHeartbeat = Promise.resolve();
    const heartbeat = () => {
      timer = setTimeout(() => {
        pendingHeartbeat = (async () => {
          try {
            const current = await native(auth('poll'));
            if (current.terminal) {
              if (['cancelled','stopped'].includes(current.state)) userCancelled = true;
              throw new Error('Student transport ended during a command.');
            }
          } catch (error) { heartbeatError = error; cancelled = true; documentController?.abort(); }
          if (!finished && !heartbeatError) heartbeat();
        })();
      },10000);
    };
    heartbeat();
    let result;
    try { result = await execute(command); }
    finally { finished = true; clearTimeout(timer); await pendingHeartbeat; }
    if (heartbeatError) throw heartbeatError;
    return result;
  };
  const run = async () => {
    try {
      while (!cancelled) {
        const poll = await native(auth('poll'));
        if (cancelled) break;
        state.state = poll.state; state.jobId = poll.jobId;
        if (Number.isInteger(poll.flowRunCount) && Number.isInteger(poll.flowRunLimit) && poll.flowRunCount >= 1 && poll.flowRunCount <= poll.flowRunLimit && poll.flowRunLimit <= 1001) {
          state.flowRunCount = poll.flowRunCount; state.flowRunLimit = poll.flowRunLimit;
        }
        if (poll.reason) state.message = reasons[poll.reason] || 'Không thể tiếp tục. Kiểm tra trạng thái tác vụ trong Operator.';
        else if (typeof poll.message === 'string') state.message = poll.message.slice(0,1000);
        else if (!(poll.terminal && ['student_verification_rate_limited','student_verification_http_error'].includes(state.errorCode))) delete state.message;
        if (!poll.reason && state.state === 'checking_document') state.message = `Đang chờ trang trả kết quả review (${state.documentUploadCount || 1}/3); chưa gửi lại tài liệu.`;
        await save();
        if (poll.terminal) break;
        const command = poll.command;
        if (!command) { await sleep(500); continue; }
        if (state.command?.commandId === command.commandId) throw new Error('Command was already delivered; refusing to repeat its effects.');
        if (command.method === 'fill') {
          const text = recordText(command.args?.record);
          if (!text) throw new Error('Student record is invalid.');
          state.recordText = text;
        }
        // Intent is durable before every command; worker restart never replays it.
        // A completed recovery command must not inherit the last run's failure.
        delete state.errorCode; delete state.errorField;
        state.command = { commandId: command.commandId, method: command.method, phase: 'intent' }; await save();
        await audit('command_started');
        const startedAt = Date.now();
        let result; let error;
        try { result = await executeWithHeartbeat(command); } catch (e) {
          if (userCancelled) { state.command.phase = 'cancelled'; await audit('command_cancelled',{ elapsedMs: Date.now() - startedAt }); break; }
          error = String(e.message || 'Student command failed.').slice(0,160);
          state.errorCode = Object.hasOwn(commandErrors,e.code) ? e.code : 'student_command_failed';
          state.errorField = safeFields.includes(e.field) ? e.field : undefined;
          state.message = `${commandErrors[state.errorCode]}${state.errorField ? ` Ô: ${fieldLabels[state.errorField]}.` : ''} (${state.errorCode})`;
          if(state.errorCode==='student_document_failed'&&Object.hasOwn(documentFailures,state.documentFailureReason))state.message+=` ${documentFailures[state.documentFailureReason]} [${state.documentFailureReason}]`;
        }
        state.command.phase = error ? 'failed' : 'completed'; await save();
        await audit(error ? 'command_failed' : 'command_completed',{ code: state.errorCode, field: state.errorField, elapsedMs: Date.now() - startedAt });
        await native({ ...auth('reply'), commandId: command.commandId, ok: !error, ...(error ? { error, errorCode: state.errorCode, ...(state.errorField ? { field: state.errorField } : {}) } : { result }) });
        const recoverable = state.errorCode === 'student_verification_rate_limited' || ['openForm','fill'].includes(command.method) && preSubmitRetryCodes.includes(state.errorCode);
        if (error && !recoverable) { state.state = 'error'; break; }
      }
    } catch (error) {
      if (!userCancelled) {
        state.state = 'unknown';
        state.message = 'Mất kết nối tác vụ; kết quả chưa rõ. Kiểm tra trạng thái trong Operator trước khi thao tác tiếp.';
        if (Object.hasOwn(commandErrors,state.errorCode)) state.message += ` ${commandErrors[state.errorCode]} (${state.errorCode})`;
        if (state.capability) await native(auth('cancel')).catch(() => {});
        await audit('transport_lost',{ code: state.errorCode,field: state.errorField,nativeCode: error?.code,
          ...(Object.hasOwn(startupErrors,error?.code) ? { deliveryReason: 'native_connection_failed' } : {}) });
      }
    } finally {
      documentController?.abort();
      if (userCancelled) { state.state = 'cancelled'; state.message = 'Đã hủy tác vụ.'; delete state.errorCode; delete state.errorField; }
      running = false; delete state.capability; delete state.transportId; await save();
    }
  };
  const ready = (async () => {
    const stored = (await chrome.storage.session.get(KEY))[KEY];
    if (stored?.capability && stored?.transportId) {
      state = stored;
      await native(auth('cancel')).catch(() => {});
      state.state = 'unknown'; delete state.capability; delete state.transportId; await save();
      await audit('worker_restarted_with_unresolved_intent');
    } else if (stored) state = stored;
    else {
      const recovery = (await chrome.storage.local.get(RECOVERY))[RECOVERY];
      if (recovery && typeof recovery === 'object') {
        state = { state: 'unknown' };
        for (const key of recoveryKeys) if (recovery[key] !== undefined) state[key] = recovery[key];
        if (['idle','verified','rejected','manual_required','cancelled','stopped','failed','error'].includes(recovery.state)) state.state = recovery.state;
        if (Object.hasOwn(commandErrors,state.errorCode) && !state.message) state.message = `${commandErrors[state.errorCode]} (${state.errorCode})`;
        else if (state.state === 'unknown') state.message = 'Extension đã khởi động lại. Nhấn Ctrl+Shift+3 để đối chiếu đúng phiên cũ; chưa gửi lại form.';
        await save();
      }
    }
    await indicator();
  })();
  const start = async () => {
    await ready;
    if (running) return; // Repeated shortcut is status-only.
    const startedAt = Date.now();
    const resumeJobId = state.state === 'unknown' && state.jobId && state.verificationId && state.programId && state.submittedId === state.verificationId && Number.isInteger(state.parentTabId) ? state.jobId : undefined;
    const recovery = resumeJobId ? Object.fromEntries(recoveryKeys.filter(key => key !== 'jobId' && state[key] !== undefined).map(key => [key,state[key]])) : {};
    running = true; cancelled = false; userCancelled = false;
    state = { ...recovery,state: 'starting',flowRunCount: recovery.flowRunCount || 1 }; await save();
    try {
      let clientId = (await chrome.storage.local.get(CLIENT))[CLIENT] || (await chrome.storage.session.get(CLIENT))[CLIENT];
      if (!clientId) clientId = crypto.randomUUID();
      await chrome.storage.local.set({ [CLIENT]: clientId }); await chrome.storage.session.set({ [CLIENT]: clientId });
      const response = await native({ action: 'start', clientId, requestId: crypto.randomUUID(),...(resumeJobId ? { resumeJobId } : {}) });
      if (!response.transportId || !response.capability) throw nativeError('native_response_invalid');
      state = { ...recovery,state: response.state,flowRunCount: recovery.flowRunCount || 1, transportId: response.transportId, capability: response.capability, jobId: response.jobId }; await save();
      await audit('started');
      void run();
    } catch (error) {
      running = false;
      const message = Object.hasOwn(startupErrors,error.code) ? startupErrors[error.code]
        : resumeJobId ? 'Chưa nối lại được đúng phiên cũ. Hồ sơ vẫn được giữ để tránh gửi trùng; kiểm tra Operator và tab xác minh.'
          : 'Không khởi động được tác vụ. Kiểm tra kết nối Operator, Gmail và hàng đợi hồ sơ.';
      state = { ...recovery,...(resumeJobId ? { jobId: resumeJobId } : {}),state: resumeJobId ? 'unknown' : 'error',
        message: message + (Object.hasOwn(rejectionHints,error.rejectionCode) ? '\n'+rejectionHints[error.rejectionCode]+' ('+error.rejectionCode+')' : '') };
      await audit('start_failed',{ nativeCode: error.code,rejectionCode: error.rejectionCode,httpStatus: error.httpStatus,elapsedMs: Date.now()-startedAt });
      await save();
    }
  };
  chrome.commands.onCommand.addListener(command => { if (command === 'start-student-verification') void start(); });
  chrome.runtime.onMessage.addListener((message,sender,respond) => {
    // The same trusted extension document may be displayed as a toolbar popup or a tab.
    const popupUrl = chrome.runtime.getURL('student_popup.html');
    if (sender.id !== chrome.runtime.id || sender.url !== popupUrl || sender.tab && sender.tab.url !== popupUrl || message?.namespace !== 'operator.student.popup') return;
    (async () => {
      await ready;
      if (message.action === 'start') await start();
      if (message.action === 'cancel') { userCancelled = true; cancelled = true; documentController?.abort(); state.state = 'cancelled'; state.message = 'Đã hủy tác vụ.'; await save(); if (state.capability) await native(auth('cancel')); }
      if (!['status','cancel','start'].includes(message.action)) throw new Error('Unsupported popup operation.');
      return { state: state.state, message: state.message, flowRunCount: state.flowRunCount, flowRunLimit: state.flowRunLimit, documentRequestId: state.documentRequestId, documentUploadCount: state.documentUploadCount, documentPhase:documentPhases.includes(state.documentPhase)?state.documentPhase:undefined, documentFailureReason:Object.hasOwn(documentFailures,state.documentFailureReason)?state.documentFailureReason:undefined, errorCode: Object.hasOwn(commandErrors,state.errorCode) ? state.errorCode : undefined, errorField: safeFields.includes(state.errorField) ? state.errorField : undefined, jobId: state.jobId, command: state.command?.method, running, recordText: typeof state.recordText === 'string' ? state.recordText : undefined, shortcut: (await chrome.commands.getAll()).find(command => command.name === 'start-student-verification')?.shortcut || 'Not assigned' };
    })().then(respond, () => respond({ state: 'error', message: 'Cannot communicate with Operator.' }));
    return true;
  });
})();
