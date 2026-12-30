// Doc Response JSON cuc bo. Khong gui request va khong in token/link phien.
(() => {
  try {
    const raw = window.prompt("Dán nội dung tab Response của request POST /backend-api/payments/checkout. Không dán Headers hoặc Copy as fetch.");
    if (!raw?.trim()) return;

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      console.error("Response không phải JSON hợp lệ. Không gửi nguyên nội dung nếu có token hoặc client_secret.");
      return;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      console.error("Cần Response JSON dạng object.");
      return;
    }

    const http = window.prompt("HTTP Status của request này trong Network? Ví dụ 200 hoặc 400.");
    const fields = Object.keys(data).slice(0, 80).map((key, i) =>
      /^[a-z][a-z0-9_]{0,47}$/i.test(key) ? key : `[field ${i + 1}]`
    );
    const urls = Object.fromEntries(["url", "stripe_hosted_url", "checkout_url"].map(key => {
      const value = data[key];
      let kind = value == null ? "absent" : "present, not a URL string";
      if (typeof value === "string") {
        try {
          const url = new URL(value);
          kind = url.protocol === "https:" ? "HTTPS URL present (value redacted)" : "non-HTTPS URL present (value redacted)";
        } catch {
          kind = "invalid URL string (value redacted)";
        }
      }
      return [key, kind];
    }));
    const id = data.checkout_session_id;
    const sessionType = typeof id !== "string" ? "absent or not string"
      : id.startsWith("cs_live_") ? "cs_live_ (rest redacted)"
      : id.startsWith("cs_test_") ? "cs_test_ (rest redacted)"
      : id.startsWith("oaics_") ? "oaics_ (rest redacted)"
      : "other (redacted)";

    const enums = {
      plan_name: ["chatgptplusplan", "chatgptteamplan", "chatgptproplan"],
      checkout_ui_mode: ["custom", "hosted", "embedded"],
      checkout_provider: ["stripe", "openai"],
      status: ["open", "complete", "expired"],
      payment_status: ["paid", "unpaid", "no_payment_required"]
    };
    const metadata = Object.fromEntries(Object.entries(enums).map(([key, allowed]) =>
      [key, data[key] == null ? "absent" : allowed.includes(data[key]) ? data[key] : "[redacted]"]
    ));
    const report = {
      diagnostic_version: 1,
      http_status: /^\d{3}$/.test(http?.trim() || "") ? Number(http.trim()) : "not specified",
      response_fields: fields,
      ...metadata,
      checkout_session_type: sessionType,
      urls,
      has_client_secret: Object.hasOwn(data, "client_secret"),
      has_error: Object.hasOwn(data, "error"),
      has_detail: Object.hasOwn(data, "detail"),
      unusual_activity_message: data.detail === "Our systems have detected unusual activity. Please try again later.",
      note: "Không có giá trị token, session ID đầy đủ, URL thanh toán hay nội dung lỗi tùy ý trong báo cáo. Không xác minh trial."
    };
    console.info("[CHECKOUT_RESPONSE_DIAG]\n" + JSON.stringify(report, null, 2));
  } catch {
    console.error("Không đọc được Response. Không chia sẻ nguyên dữ liệu nhạy cảm.");
  }
})();
