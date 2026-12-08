export const BUSY = new Set(['booting', 'connecting_queue', 'claiming', 'generating_pdf', 'completing', 'identity_collision']);
export function asciiName(value) {
  return value.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}
export function emailFor(record) {
  const first = asciiName(record.first_name), last = asciiName(record.last_name);
  if (!first || !last) throw new Error('NAME_NOT_ASCII_CONVERTIBLE');
  return `${first}.${last}@usm.edu`;
}
export function validEmail(value){
  if(typeof value!=='string' || value.length>254 || /[^\x21-\x7e]/.test(value))return false;
  const parts=value.split('@');if(parts.length!==2)return false;
  const [local,domain]=parts;
  return local.length>0 && local.length<=64 && !local.startsWith('.') && !local.endsWith('.') && !local.includes('..') &&
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) && domain.length<=253 && domain.split('.').length>1 &&
    domain.split('.').every(label=>label.length>0 && label.length<=63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label));
}
export function checkedEmail(value){if(!validEmail(value))throw new Error('INVALID_EMAIL');return value;}
export const FIELD_KEYS = ['school', 'first_name', 'last_name', 'birth_month', 'birth_day', 'birth_year'];
export function sixLines(record) { return FIELD_KEYS.map(key => record[key]).join('\n'); }
export function pdfInput(record,email) {
  const months = ['january','february','march','april','may','june','july','august','september','october','november','december'];
  const raw = String(record.birth_month).toLowerCase();
  const month = /^\d+$/.test(raw) ? Number(raw) : months.findIndex(m => m === raw || m.slice(0,3) === raw) + 1;
  const day = Number(record.birth_day), year = Number(record.birth_year);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) throw new Error('INVALID_BIRTH_DATE');
  return { school: record.school, first_name: record.first_name, last_name: record.last_name, birth_month: month, birth_day: day, birth_year: year,
    email:checkedEmail(email===undefined?emailFor(record):email) };
}
export function canGenerate(state) { return ['ready','pdf_bridge_error'].includes(state.phase) && !!state.record && !state.pendingCompletion && !state.attachmentBusy; }
export function canComplete(state) { return canGenerate(state); }
export function supportsPdfPair(state){return state?.pdfProtocolVersion===2;}
export function generationFeedback(generation){
  if(generation?.status==='running')return 'Đang nhận và kiểm tra đủ 2 PDF: Transcript + Enrollment Verification…';
  if(generation?.status==='success' && generation.fileCount===2)return 'Lượt vừa rồi đã lưu đủ 2 PDF: Transcript + Enrollment Verification.';
  if(generation?.status==='error'){
    const code=/^[A-Z_]+$/.test(generation.error || '')?generation.error:'PDF_ERROR';
    return `Lượt vừa rồi chưa hoàn tất. Mã: ${code}. File cũ vẫn được giữ; kiểm tra lịch sử trước khi thử lại.`;
  }
  return '';
}
export function acceptState(current,next) { return current.workerEpoch!==next.workerEpoch || !(next.revision<current.revision); }
export function latestPdfFiles(rows){
  if(!rows.length)return [];
  const newest=rows[0];
  if(!newest.request_id)return [newest];
  return rows.filter(row=>row.request_id===newest.request_id && row.recordId===newest.recordId && row.ownerId===newest.ownerId);
}
export function attachmentFeedback(code){
  const safe=/^[A-Z_]+$/.test(code || '')?code:'ATTACH_TRANSFER_ERROR';
  const hints={
    ATTACH_WEBPAGE_REQUIRED:'Tab đang chọn không phải trang web có thể gắn file. Quay về website upload rồi bấm icon extension.',
    ATTACH_PERMISSION_REQUIRED:'Chưa chèn được thẻ vào trang. Bấm icon extension trên thanh công cụ ngay tại tab upload rồi thử lại. Trang đặc biệt có thể chặn chèn mã.',
    ATTACH_INIT_FAILED:'Trình duyệt chưa khởi tạo được thẻ nổi. Reload extension rồi mở lại thanh bên tại tab upload.',
    ATTACH_DOCUMENT_ID_UNAVAILABLE:'Bản Chromium/GoLogin không cung cấp document ID cần để chuyển file an toàn. Dùng Lưu & mở thư mục, không mở rộng quyền trang.',
    ATTACH_PAGE_CHANGED:'Trang đã điều hướng hoặc kết nối tài liệu bị ngắt. Chờ trang ổn định, bấm icon extension tại tab upload rồi thử lại.',
    ATTACH_HELPER_HIDDEN:'Thẻ nổi bị ẩn trên trang. Đóng lớp phủ của trang nếu có, rồi thử lại hoặc dùng Lưu & mở thư mục.',
    ATTACH_HELPER_REMOVED:'Thẻ nổi đã bị đóng, hết hạn hoặc bị trang gỡ. Bấm Đưa lên trang để tạo lại.',
    ATTACH_CHUNK_REJECTED:'Trình duyệt không nhận được một phần file. Bấm Đưa lên trang để thử lại; nếu vẫn lỗi, dùng Lưu & mở thư mục.',
    ATTACH_SIZE_MISMATCH:'File chuyển sang trang chưa đủ byte. Chưa gắn file vào ô upload. Hãy thử lại hoặc dùng Lưu & mở thư mục.',
    ATTACH_PROTOCOL_ERROR:'Kết nối thẻ nổi trả về dữ liệu không hợp lệ. Hãy Reload extension rồi thử lại.',
    ATTACH_INVALID_FILE:'PDF đã lưu rỗng hoặc không đọc được Blob. Hãy tạo PDF mới; không xóa lịch sử cũ.',
    ATTACH_SELECTION_INVALID:'Chọn một PDF hoặc cả hai PDF của cùng một lượt tạo. Không ghép file từ bộ hoặc lượt khác.',
    ATTACH_FILE_READ_FAILED:'Không đọc được Blob đã lưu để chuyển file. Hãy thử lại hoặc tạo PDF mới.',
    ATTACH_WORKER_DISCONNECTED:'Thanh bên mất kết nối extension. Reload extension rồi bấm icon lại tại tab upload.',
    ATTACH_TRANSFER_ERROR:'Không nhận được xác nhận chuyển file từ trang. Hãy thử lại hoặc dùng Lưu & mở thư mục.',
    BUSY:'Có thao tác khác đang chạy. Hãy đợi hoàn tất rồi thử lại.',
    INVALID_STATE:'Extension chưa sẵn sàng. Chờ dữ liệu hiện tại tải xong rồi thử lại.',
    PDF_NOT_FOUND:'Không tìm thấy PDF thuộc danh tính profile hiện tại.',
    PDF_STORAGE_ERROR:'Không đọc được lịch sử PDF trong profile. Kiểm tra dung lượng profile rồi mở lại extension.'
  };
  return `${hints[safe] || hints.ATTACH_TRANSFER_ERROR} Mã: ${safe}.`;
}
export async function focusWorkspace(chromeApi) {
  const url = chromeApi.runtime.getURL('workspace.html');
  const tabs = (await chromeApi.tabs.query({})).filter(tab => [tab.url,tab.pendingUrl].some(value=>value?.split(/[?#]/)[0] === url)).sort((a,b) => a.id-b.id);
  const tab = tabs[0] || await chromeApi.tabs.create({url});
  // Only our exact workspace pages can be coalesced; never closes document views.
  if (tabs.length > 1) await chromeApi.tabs.remove(tabs.slice(1).map(t => t.id));
  await chromeApi.tabs.update(tab.id, {active:true});
  await chromeApi.windows.update(tab.windowId, {focused:true});
  return tab.id;
}
