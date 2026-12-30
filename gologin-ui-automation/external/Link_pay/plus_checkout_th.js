// Ban 3: CHI lay URL Stripe that tu Response, khong ghep link ChatGPT/OAICS.
// Chay trong Console cua https://chatgpt.com.
// Dan Copy as fetch MOI cua checkout Plus TH/THB: doi checkout_ui_mode thanh hosted.
// Hoac dan Response JSON da CHUA URL Stripe de doc URL (khong gui request).
// Ho tro hosted cua endpoint OpenAI cho Plus CHUA duoc kiem chung truc tiep.
// Khong eval, khong luu/in token, khong xac nhan thanh toan.
(async function createPlusCheckoutTH() {
  const ENDPOINT = "https://chatgpt.com/backend-api/payments/checkout";
  const PROMO = "plus-1-month-free";
  const PREFIX = "[PLUS_TH_STRIPE_V3]";

  function parseCopiedFetch(input) {
    const match = input.match(/^\s*(?:await\s+)?fetch\(\s*("(?:\\.|[^"\\])*")\s*,\s*/);
    if (!match) throw new Error("Dùng Response JSON hoặc Copy as fetch (JavaScript) gốc.");
    let url;
    try { url = new URL(JSON.parse(match[1])); }
    catch { throw new Error("Không đọc được URL của request."); }
    if (url.href !== ENDPOINT) throw new Error("Request phải trỏ đúng endpoint checkout của chatgpt.com.");

    const start = match[0].length;
    if (input[start] !== "{") throw new Error("Không tìm thấy cấu hình fetch dạng JSON.");
    let depth = 0, quoted = false, escaped = false, end = -1;
    for (let i = start; i < input.length; i++) {
      const ch = input[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) { end = i + 1; break; }
    }
    if (end === -1) throw new Error("Copy as fetch bị thiếu cấu hình.");

    let options, body;
    try {
      options = JSON.parse(input.slice(start, end));
      body = JSON.parse(options.body);
    } catch { throw new Error("Cần Copy as fetch gốc với body JSON, chưa chỉnh sửa."); }
    if (String(options.method).toUpperCase() !== "POST") throw new Error("Request phải dùng POST.");
    if (body?.plan_name !== "chatgptplusplan" || body?.billing_details?.country !== "TH" || body?.billing_details?.currency !== "THB") {
      throw new Error("Request gốc phải là Plus, quốc gia TH, tiền tệ THB. Chọn đúng trong giao diện rồi sao chép request mới.");
    }
    if (body.promo_campaign?.promo_campaign_id !== PROMO) {
      throw new Error("Request gốc chưa có ưu đãi plus-1-month-free. Script không tự thêm ưu đãi vào request đã tạo.");
    }
    const payload = { ...body, checkout_ui_mode: "hosted" };
    // Yeu cau khac che do checkout: dung ID lan thu moi neu request goc co truong nay.
    if (Object.hasOwn(body, "purchase_attempt_id")) {
      try { payload.purchase_attempt_id = globalThis.crypto.randomUUID(); }
      catch { throw new Error("Trình duyệt không tạo được purchase_attempt_id mới; chưa gửi request."); }
    }
    // Giu cac truong con lai va headers tu request goc. Khong tu tao token xac minh.
    return { ...options, body: JSON.stringify(payload) };
  }

  function showCheckout(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Response checkout phải là object JSON.");
    if (data.plan_name != null && data.plan_name !== "chatgptplusplan") throw new Error("Response không phải gói Plus.");
    if (data.billing_details?.country != null && data.billing_details.country !== "TH") throw new Error("Response không có quốc gia TH.");
    const currencies = [data.billing_details?.currency, data.checkout_state?.currency].filter(value => value != null);
    if (currencies.some(value => typeof value !== "string" || value.toUpperCase() !== "THB")) throw new Error("Response không dùng THB.");
    if (data.status === "expired") throw new Error("Phiên checkout đã hết hạn. Hãy tạo checkout mới qua giao diện.");

    let link;
    for (const value of [data.url, data.stripe_hosted_url, data.checkout_url]) {
      if (typeof value !== "string" || !value.trim()) continue;
      try {
        const url = new URL(value);
        if (url.protocol === "https:" && !url.username && !url.password && !url.port && url.hostname === "checkout.stripe.com") {
          // Giu nguyen URL server tra ve, ke ca fragment; khong tu ghep tu cs_/oaics_.
          link = value;
          break;
        }
      } catch { /* URL khong hop le: kiem tra truong tiep theo. */ }
    }
    if (!link) {
      if (data.checkout_ui_mode === "custom" || data.tag === "custom_checkout_session" || (typeof data.checkout_session_id === "string" && data.checkout_session_id.startsWith("oaics_"))) {
        throw new Error("Máy chủ vẫn trả custom/OAICS, không có URL Stripe. Yêu cầu hosted chưa cho kết quả mong muốn; không thể chuyển Response này thành link Stripe.");
      }
      throw new Error("Response không có URL HTTPS thuộc checkout.stripe.com. Có session ID cũng chưa đủ để ghép link Stripe dài.");
    }

    const discounts = data.checkout_state?.discountAmounts;
    const oneMonth = Array.isArray(discounts) && discounts.some(item => item?.percentOff === 100 && item?.recurring?.type === "repeating" && item?.recurring?.durationInMonths === 1);
    const due = data.checkout_state?.total?.total?.minorUnitsAmount;
    const dueKnown = typeof due === "number" && Number.isSafeInteger(due) && due >= 0 && currencies.length > 0;
    console.table({
      NGUON_LINK: "URL Stripe có sẵn trong Response",
      QUOC_GIA: data.billing_details?.country === "TH" ? "TH" : "Chưa có trong Response",
      TIEN_TE: currencies.length ? "THB" : "Chưa có trong Response",
      GIAM_100_PHAN_TRAM_1_THANG: oneMonth ? "Có trong Response" : "Chưa xác minh từ Response",
      TRA_NGAY_THB: dueKnown ? (due / 100).toFixed(2) : "Chưa có trong Response"
    });
    console.info(PREFIX + " LINK STRIPE:", link);
    console.warn("Kiểm tra trang Stripe hiển thị đúng Plus, TH/THB, ưu đãi một tháng, tổng trả ngay 0 THB và điều khoản gia hạn. Có URL chưa chứng minh trial đã áp dụng. Script không kích hoạt Plus hoặc xác nhận thanh toán.");
  }

  try {
    if (location.origin !== "https://chatgpt.com") {
      throw new Error("Hãy mở https://chatgpt.com và chạy script tại đó.");
    }
    const input = window.prompt("Dán Copy as fetch MỚI của request checkout Plus TH/THB. Script sẽ yêu cầu chế độ hosted đúng 1 lần để thử lấy URL Stripe. Hoặc dán Response JSON đã có URL Stripe để đọc URL. Dữ liệu chỉ dùng tại máy bạn.");
    if (!input?.trim()) { console.info(PREFIX, "Đã hủy."); return; }

    if (input.trimStart().startsWith("{")) {
      let data;
      try { data = JSON.parse(input); }
      catch { throw new Error("Response không phải JSON hợp lệ. Sao chép trực tiếp từ Network → Response."); }
      showCheckout(data);
      return;
    }

    const options = parseCopiedFetch(input);
    console.info(PREFIX, "Gửi 1 yêu cầu Plus TH/THB với checkout_ui_mode=hosted. Chưa xác minh endpoint hỗ trợ hosted cho Plus; token/ngữ cảnh request gốc có thể không còn phù hợp.");
    let response;
    try { response = await fetch(ENDPOINT, { ...options, redirect: "error" }); }
    catch { throw new Error("Request không hoàn tất hoặc gặp chuyển hướng. Không tự gửi lại; kiểm tra Network trước khi thử tiếp."); }
    console.info(PREFIX, "Checkout HTTP:", response.status);
    if (!response.ok) {
      throw new Error("Máy chủ từ chối checkout. Kiểm tra Response trong Network; nếu báo unusual activity thì dừng, không tự gửi lại. Không chia sẻ token hoặc bản fetch gốc.");
    }
    let data;
    try { data = await response.json(); }
    catch { throw new Error("Checkout không trả JSON hợp lệ. Kiểm tra Network, không tự gửi lại."); }
    showCheckout(data);
  } catch (error) {
    // Moi loi parser/network duoc doi thanh thong bao co dinh de khong lo du lieu goc.
    console.error(PREFIX, error instanceof Error ? error.message : "Không đọc được checkout.");
  }
})();
