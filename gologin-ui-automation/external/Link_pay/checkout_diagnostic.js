// Chay trong Console cua https://chatgpt.com.
// Doc Copy as fetch cuc bo, KHONG eval va KHONG gui request.
(() => {
  const MARKER = "[CHECKOUT_DIAG]";
  try {
    if (location.origin !== "https://chatgpt.com") {
      throw new Error("Hãy chạy trên https://chatgpt.com.");
    }

    const input = window.prompt("Dán Copy as fetch của request /backend-api/payments/checkout. Dữ liệu chỉ được đọc cục bộ, không thực thi hoặc gửi lại.");
    if (!input?.trim()) {
      console.info("Đã hủy chẩn đoán.");
      return;
    }

    const match = input.match(/^\s*(?:await\s+)?fetch\(\s*("(?:\\.|[^"\\])*")\s*,\s*/);
    if (!match) {
      throw new Error("Không nhận diện được Copy as fetch. Dùng bản gốc fetch(...), không sửa nội dung.");
    }
    const url = new URL(JSON.parse(match[1]));
    if (url.origin !== "https://chatgpt.com" || url.pathname !== "/backend-api/payments/checkout") {
      throw new Error("Cần request https://chatgpt.com/backend-api/payments/checkout.");
    }

    const start = match[0].length;
    if (input[start] !== "{") {
      throw new Error("Không tìm thấy object cấu hình fetch.");
    }
    let depth = 0;
    let quoted = false;
    let escaped = false;
    let end = -1;
    for (let i = start; i < input.length; i++) {
      const ch = input[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    if (end === -1) throw new Error("Copy as fetch bị thiếu cấu hình.");

    let options;
    let body;
    try {
      options = JSON.parse(input.slice(start, end));
      body = JSON.parse(options.body);
    } catch {
      throw new Error("Cần Copy as fetch gốc với cấu hình JSON và body JSON hợp lệ.");
    }
    if (String(options.method).toUpperCase() !== "POST") {
      throw new Error("Cần chọn request checkout dùng POST.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Payload checkout phải là object JSON.");
    }

    // Chi giu gia tri cau hinh thuoc danh sach nay. Moi gia tri khac deu bi che.
    const safeValues = new Map([
      ["plan_name", ["chatgptplusplan", "chatgptteamplan", "chatgptproplan"]],
      ["checkout_ui_mode", ["hosted", "embedded", "custom"]],
      ["promo_campaign.promo_campaign_id", ["plus-1-month-free", "team-1-month-free"]],
      ["team_plan_data.price_interval", ["month", "year"]]
    ]);
    function redact(value, path = "", level = 0) {
      if (level > 6) return "[depth limit]";
      if (value === null) return null;
      if (Array.isArray(value)) {
        return { type: "array", length: value.length, values: "[redacted]" };
      }
      if (typeof value === "object") {
        return Object.fromEntries(Object.entries(value).slice(0, 60).map(([key, item], index) => {
          const label = /^[a-z][a-z0-9_]{0,47}$/i.test(key) ? key : `[field ${index + 1}]`;
          return [label, redact(item, path ? `${path}.${key}` : key, level + 1)];
        }));
      }
      if (typeof value === "string") {
        if (safeValues.get(path)?.includes(value)) return value;
        if (path === "billing_details.country" && /^[A-Z]{2}$/.test(value)) return value;
        if (path === "billing_details.currency" && /^[A-Z]{3}$/.test(value)) return value;
      }
      // Ca boolean/number cung duoc che de tranh lo ID va thong tin tai khoan.
      return `[${typeof value} redacted]`;
    }

    let headerNames;
    try {
      headerNames = [...new Headers(options.headers).keys()].sort();
    } catch {
      throw new Error("Không đọc được cấu trúc headers của Copy as fetch.");
    }
    const report = {
      diagnostic_version: 1,
      endpoint: url.origin + url.pathname,
      method: "POST",
      header_names_only: headerNames,
      request_credentials: ["omit", "same-origin", "include"].includes(options.credentials)
        ? options.credentials : "[not specified or redacted]",
      payload_redacted: redact(body),
      note: "Chỉ phân tích request được dán; không gửi request, không đọc response hay xác minh ưu đãi."
    };
    console.info(MARKER + "\n" + JSON.stringify(report, null, 2));
  } catch {
    // Khong in exception cua parser vi co the chua mot phan du lieu goc.
    console.error("Chẩn đoán chưa thành công. Hãy chọn đúng POST /backend-api/payments/checkout → Copy as fetch (JavaScript), rồi chạy lại trên chatgpt.com. Không gửi bản fetch gốc.");
  }
})();
