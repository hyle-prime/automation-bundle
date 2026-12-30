/** Only static messages and validated codes may be persisted. */
const waitReasons = {
  invalid_identity: "Mã nhận diện yêu cầu proxy sai định dạng.",
  owner_mismatch: "Yêu cầu thuộc lượt chạy hoặc slot khác.",
  profile_missing: "Operator chưa liên kết hồ sơ với yêu cầu.",
  profile_mismatch: "Hồ sơ đang kiểm tra khác hồ sơ đã liên kết.",
  identity_mismatch: "Liên kết hồ sơ hoặc lượt chạy đã thay đổi trong khi chờ.",
  bridge_missing: "Operator không tìm thấy cầu nối với Helper.",
  prepare_refused: "Cầu nối từ chối chuẩn bị yêu cầu proxy.",
  request_unprepared: "Phiên hiện tại chưa đăng ký yêu cầu cần kiểm tra.",
  request_mismatch: "Mã yêu cầu đang kiểm tra khác mã đã đăng ký.",
  receipt_mismatch: "Phản hồi mang mã của yêu cầu khác.",
  historical_receipt: "Phản hồi là dữ liệu lịch sử, không xác nhận được yêu cầu hiện tại.",
  job_missing: "Cầu nối không còn lưu tác vụ đang chờ.",
  job_replaced: "Tác vụ trên cầu nối đã bị thay thế trong khi chờ.",
  job_expired: "Tác vụ trên cầu nối đã hết hạn.",
  job_completed: "Tác vụ trên cầu nối đã kết thúc.",
  network_released: "Tác vụ không còn giữ kết nối mạng ở bước chờ proxy.",
  authority_expired: "Tác vụ không còn quyền xác nhận kết quả proxy.",
  aborted: "Thao tác chờ phản hồi proxy đã bị hủy.",
  wait_failed: "Cầu nối gặp lỗi khi chờ phản hồi và không cung cấp mã lỗi chi tiết.",
  operation_error: "Thao tác kiểm tra proxy phát sinh ngoại lệ trước khi trả kết quả."
} as const;

export function isProxyWaitReason(value: unknown): value is keyof typeof waitReasons {
  return typeof value === "string" && Object.hasOwn(waitReasons, value);
}

export class ProxyWaitError extends Error {
  constructor(readonly reason: keyof typeof waitReasons, message: string) {
    super(message);
  }
}

const receiptIssues = {
  empty_reply: "Helper không nhận được nội dung phản hồi từ API Nối.",
  wrong_request: "Mã yêu cầu trong phản hồi của Nối không khớp hoặc bị thiếu.",
  historical_reply: "Helper nhận dữ liệu cũ hoặc cờ lịch sử không hợp lệ.",
  invalid_applied: "Nối trả APPLIED nhưng thiếu xác nhận thành công hoặc chấp nhận yêu cầu.",
  invalid_code: "Phản hồi của Nối thiếu mã kết quả hoặc có mã ngoài danh sách hỗ trợ.",
  api_exception: "Helper gặp ngoại lệ khi gọi API yêu cầu proxy của Nối."
} as const;
export const receiptIssueCodes = Object.keys(receiptIssues);

const helperFailures = {
  worker_ineligible: "Helper báo tiến trình xử lý không đủ điều kiện nhận yêu cầu.",
  lock_unavailable: "Helper không lấy được khóa xử lý yêu cầu.",
  lock_busy: "Helper báo khóa xử lý đang được sử dụng.",
  readiness_timeout: "Helper đã hết thời gian chờ Nối sẵn sàng.",
  session_unconfirmed: "Helper chưa xác nhận được phiên làm việc với Nối.",
  dispatch_unconfirmed: "Helper chưa xác nhận được việc gửi yêu cầu tới Nối.",
  remote_unavailable: "Helper báo dịch vụ từ xa không khả dụng.",
  exception: "Helper gặp ngoại lệ khi xử lý yêu cầu proxy."
} as const;

const readIssues = {
  ...receiptIssues,
  read_exception: "Helper gặp ngoại lệ khi đọc trạng thái từ Nối.",
  api_missing: "Helper không tìm thấy hàm đọc trạng thái của Nối.",
  not_found: "Nối không tìm thấy bản ghi của yêu cầu khi Helper kiểm tra.",
  no_detail: "Nối trả về trạng thái chưa xác định, không kèm lý do được hỗ trợ.",
  busy: "Nối báo bận khi Helper kiểm tra trạng thái.",
  app_not_ready: "Ứng dụng Nối chưa sẵn sàng khi Helper kiểm tra trạng thái.",
  not_paired: "Nối báo chưa ghép nối khi Helper kiểm tra trạng thái.",
  unavailable: "Nối báo không khả dụng khi Helper kiểm tra trạng thái.",
  bad_flag: "Cờ thành công của phản hồi không khớp với trạng thái.",
  bad_acceptance: "Phản hồi trạng thái có giá trị chấp nhận không hợp lệ.",
  status_ack: "Helper chưa nhận được xác nhận của cầu nối cho phản hồi trạng thái.",
  request_ack: "Helper chưa nhận được xác nhận của cầu nối cho phản hồi cấp proxy."
} as const;
export function isStatusIssue(value: unknown): value is keyof typeof readIssues {
  return typeof value === "string" && Object.hasOwn(readIssues, value);
}

const readinessReasons = {
  WAIT_WINDOWS: "Nối chưa có xác nhận gần đây từ Windows.",
  WAIT_PERMISSION: "Nối báo thiếu quyền cần thiết.",
  WAIT_PAIRING: "Nối chưa ghép nối với ứng dụng Windows.",
  REVOKED: "Nối đã bị tạm dừng hoặc thu hồi quyền.",
  EXPIRED: "Xác nhận sẵn sàng của Helper đã hết hạn.",
  MISSING_NOI: "Helper không kết nối được với tiện ích Nối.",
  UNAVAILABLE: "Tiện ích Nối không khả dụng trong ngữ cảnh này.",
  CHECKING: "Helper đang kiểm tra trạng thái Nối.",
  UNCONFIRMED: "Helper chưa xác minh được trạng thái Nối."
} as const;
const probeIssues = {
  receiver_missing: "Không kết nối được với tiện ích Nối.",
  probe_timeout: "Nối không phản hồi kiểm tra sẵn sàng đúng hạn.",
  bad_reply: "Phản hồi kiểm tra sẵn sàng không hợp lệ.",
  transport_error: "Kênh liên lạc giữa Helper và Nối gặp lỗi."
} as const;

export function explainProxyUnknown(d: Record<string, unknown>) {
  const reason = classify(d);
  const source = isProxyWaitReason(d.wait) ?
    (["job_missing", "job_replaced", "job_expired", "job_completed", "network_released", "authority_expired", "wait_failed"].includes(d.wait) ? "bridge" : "operator")
    : d.documentRevoked === true ? "bridge"
    : isStatusIssue(d.statusIssue) ? "helper_status"
    : d.readinessState !== undefined || d.requestFailure || d.receiptIssue || d.resultSeen === true || d.code === "UNKNOWN" ? "helper_request"
    : d.jobPresent !== undefined ? "bridge" : "operator";
  return { ...reason, source };
}

function classify(d: Record<string, unknown>) {
  if (isProxyWaitReason(d.wait)) return { code: d.wait.toUpperCase(), message: waitReasons[d.wait] };
  if (d.documentRevoked === true) return { code: "DOCUMENT_CHANGED", message: "Trang Helper đã thay đổi sau khi phát lệnh. Cầu nối không còn chấp nhận lượt kiểm tra từ trang cũ." };
  if (isStatusIssue(d.statusIssue)) return { code: "STATUS_" + d.statusIssue.toUpperCase(), message: readIssues[d.statusIssue] };
  if (d.jobPresent === false) return { code: "JOB_MISSING", message: waitReasons.job_missing };
  if (typeof d.readinessState === "string" && Object.hasOwn(readinessReasons, d.readinessState)) {
    if (d.readinessState === "UNCONFIRMED" && typeof d.probeIssue === "string" && Object.hasOwn(probeIssues, d.probeIssue)) {
      return { code: d.probeIssue.toUpperCase(), message: probeIssues[d.probeIssue as keyof typeof probeIssues] };
    }
    return { code: d.readinessState, message: readinessReasons[d.readinessState as keyof typeof readinessReasons] };
  }
  if (typeof d.requestFailure === "string" && Object.hasOwn(helperFailures, d.requestFailure)) {
    return { code: d.requestFailure.toUpperCase(), message: helperFailures[d.requestFailure as keyof typeof helperFailures] };
  }
  if (typeof d.receiptIssue === "string" && Object.hasOwn(receiptIssues, d.receiptIssue)) {
    return { code: d.receiptIssue.toUpperCase(), message: receiptIssues[d.receiptIssue as keyof typeof receiptIssues] };
  }
  if (d.retryCode === "BUSY") return { code: "RETRY_BUSY", message: "Lần gửi trước chưa thực hiện vì Nối báo bận." };
  if (d.retryCode === "NOT_PAIRED") return { code: "RETRY_NOT_PAIRED", message: "Lần gửi trước chưa thực hiện vì Nối chưa ghép nối." };
  if (d.retryCode === "APP_NOT_READY") return { code: "RETRY_APP_NOT_READY", message: "Lần gửi trước chưa thực hiện vì Nối chưa sẵn sàng." };
  if (d.resultSeen === false) {
    if (d.bootstrapSeen === false) return { code: "HELPER_NOT_SEEN", message: "Cầu nối chưa ghi nhận Helper khởi động." };
    if (d.commandIssued === false) return { code: "COMMAND_NOT_ISSUED", message: "Cầu nối chưa phát lệnh cho Helper." };
    return { code: "NO_RECEIPT", message: "Cầu nối chưa nhận được kết quả từ Helper." };
  }
  if (d.outcome === "PENDING") return { code: "HELPER_PENDING", message: "Helper báo yêu cầu đang chờ kết quả." };
  if (d.code === "BUSY") return { code: "BUSY", message: "Nối báo bận." };
  if (d.code === "CANCELED") return { code: "CANCELED", message: "Helper báo yêu cầu đã bị hủy." };
  if (d.code === "APP_NOT_READY") return { code: "APP_NOT_READY", message: "Ứng dụng Nối chưa sẵn sàng." };
  if (d.code === "NOT_PAIRED") return { code: "NOT_PAIRED", message: "Helper báo Nối chưa ghép nối." };
  if (d.code === "UNAVAILABLE") return { code: "UNAVAILABLE", message: "Helper báo dịch vụ không khả dụng." };
  if (d.acceptance === "NOT_SENT") return { code: "HELPER_NOT_SENT", message: "Helper báo yêu cầu chưa được gửi." };
  if (d.acceptance === "REFUSED") return { code: "HELPER_REFUSED", message: "Helper báo yêu cầu bị từ chối." };
  if (d.code === "FAILED") return { code: "HELPER_FAILED", message: "Helper báo thất bại nhưng không có mã nguyên nhân chi tiết." };
  if (d.resultSeen === true || d.code === "UNKNOWN") {
    return { code: "HELPER_NO_REASON", message: "Helper đã phản hồi nhưng không cung cấp lý do cụ thể." };
  }
  return { code: "NO_DIAGNOSTIC", message: "Operator không có dữ liệu chẩn đoán cho lần kiểm tra này." };
}

// Only codes emitted by the classifier can be used for transition history.
const allowedReasons = new Set([
  ...Object.keys(readinessReasons), ...Object.keys(probeIssues).map(k => k.toUpperCase()),
  ...Object.keys(waitReasons).map(k => k.toUpperCase()),
  ...Object.keys(helperFailures).map(k => k.toUpperCase()),
  ...receiptIssueCodes.map(k => k.toUpperCase()),
  ...Object.keys(readIssues).map(k => "STATUS_" + k.toUpperCase()),
  "DOCUMENT_CHANGED", "RETRY_BUSY", "RETRY_NOT_PAIRED", "RETRY_APP_NOT_READY",
  "HELPER_NOT_SEEN", "COMMAND_NOT_ISSUED", "NO_RECEIPT", "HELPER_PENDING", "BUSY",
  "CANCELED", "APP_NOT_READY", "NOT_PAIRED", "UNAVAILABLE", "HELPER_NOT_SENT",
  "HELPER_REFUSED", "HELPER_FAILED", "HELPER_NO_REASON", "NO_DIAGNOSTIC"
]);
export function isProxyReasonCode(value: unknown): value is string {
  return typeof value === "string" && allowedReasons.has(value);
}
