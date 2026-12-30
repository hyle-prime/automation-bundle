(() => {
  "use strict";

  if (window.__GLA_CHATGPT_HELPER__) return;
  window.__GLA_CHATGPT_HELPER__ = true;

  const SOURCE = "gla_chatgpt_helper";
  const HELPER_VERSION = "v0.1.211 build 20261221-windows-readiness";
  const SESSION_KEY = "gla_chatgpt_helper_nonce";
  const SESSION_PORT_KEY = "gla_chatgpt_helper_port";
  const SESSION_PHASE_KEY = "gla_chatgpt_helper_phase";
  const SESSION_TRANSPORT_KEY = "gla_chatgpt_helper_input_transport";
  const SESSION_REGISTRATION_ACTION_KEY = "gla_chatgpt_helper_registration_action";
  const NOI_PROXY_RELOADED_KEY = "gla_noi_proxy_applied_reloaded_v1";
  const MARKER_ID = "gla-chatgpt-helper-marker";
  const DEFAULT_BRIDGE_PORT = 38476;
  const markerStatus = {
    state: "boot",
    nonce: false,
    port: DEFAULT_BRIDGE_PORT,
    bridge: "pending",
    reason: ""
  };
  const TIMEOUTS = {
    extensionBootMs: 180000,
    loginButtonMs: 120000,
    emailStepMs: 120000,
    passwordStepMs: 120000,
    totpStepMs: 120000,
    finalSuccessMs: 180000,
    claimOfferMs: 180000,
    pollMs: 500
  };
  const LOGIN_JOB_TIMEOUT_MS = 60 * 60 * 1000;
  const LOGIN_PRESENCE_POLL_MS = 5_000;
  const LOGIN_URL_STALL_MS = 30_000;
  const LOGIN_URL_STALL_MAX_RELOADS = 3;
  const LOGIN_URL_STALL_STORAGE_KEY = "gla_chatgpt_login_url_stall_v1";
  const SESSION_STORAGE_ACK_MS = 1_500;
  const AUTO_CREATE_OFFER_GATE_MS = 30_000;
  const NOI_OFFER_ROTATION_KEY = "gla_noi_offer_rotation_count_v1";
  const NOI_OFFER_ROTATION_LIMIT = 4;
  const AUTO_CREATE_GRADED_REQUEST_EVENT = "gla:auto-create-graded-request";
  const AUTO_CREATE_GRADED_COMMIT_EVENT = "gla:auto-create-graded-commit";
  const AUTO_CREATE_GRADED_CANCEL_EVENT = "gla:auto-create-graded-cancel";
  const AUTO_CREATE_GRADED_RESULT_EVENT = "gla:auto-create-graded-result";
  const AUTO_CREATE_GRADED_REQUEST_ATTR = "data-gla-auto-create-graded-request";
  const AUTO_CREATE_GRADED_COMMIT_ATTR = "data-gla-auto-create-graded-commit";
  const AUTO_CREATE_GRADED_CANCEL_ATTR = "data-gla-auto-create-graded-cancel";
  const AUTO_CREATE_GRADED_RESULT_ATTR = "data-gla-auto-create-graded-result";
  const AUTO_CREATE_GRADED_STATUS_ATTR = "data-gla-auto-create-graded-status";
  let documentLoginAttemptId = "";

  function newLoginAttemptId() {
    documentLoginAttemptId = crypto.randomUUID();
    return documentLoginAttemptId;
  }

  function currentLoginAttemptId() {
    return documentLoginAttemptId || newLoginAttemptId();
  }

  function loginTransitionTimeout(config, fallbackMs) {
    if (config.loginUntilStopped === true) return fallbackMs;
    return config.mode === "login" && Number.isFinite(config.loginExpiresAt)
      ? Math.max(0, config.loginExpiresAt - Date.now())
      : fallbackMs;
  }
  const REGISTRATION_JOB_TIMEOUT_MS = 60 * 60 * 1000;

  function registrationTransitionTimeout(config, fallbackMs) {
    return config.mode === "registration" && Number.isFinite(config.registrationExpiresAt)
      ? Math.min(fallbackMs, Math.max(0, config.registrationExpiresAt - Date.now()))
      : fallbackMs;
  }
  const REGISTRATION_ONBOARDING_STABILITY_MS = 12_000;
  const REGISTRATION_FRESH_PROFILE_AUTH_STABILITY_MS = 5_000;
  const REGISTRATION_ONBOARDING_DRAIN_MS = 20_000;
  const REGISTRATION_ONBOARDING_MAX_CLICKS = 4;
  const REGISTRATION_MFA_ENTRY_TIMEOUT_MS = 30_000;
  const REGISTRATION_PASSWORD_ERROR_RECOVERY_DELAY_MS = 3_500;
  const REGISTRATION_PASSWORD_ERROR_MAX_RELOADS = 2;
  const REGISTRATION_PASSWORD_ERROR_RELOAD_KEY = "gla_chatgpt_registration_password_error_reloads";
  const REGISTRATION_SUCCESS_BANNER_ID = "gla-chatgpt-registration-success-banner";
  const REGISTRATION_SUCCESS_BANNER_STORAGE_KEY = "gla_chatgpt_registration_success_banner_until";
  const REGISTRATION_SUCCESS_BANNER_DURATION_MS = 3 * 60 * 1000;
  let registrationSuccessBannerTimer = 0;

  const SELECTORS = {
    loggedOutHome: [
      "button.wm-app-loginButton",
      "button.wm-sidebar-loginButton",
      "[data-testid=\"login-button\"]"
    ],
    emailInput: [
      "input[name=\"login_hint\"]",
      "input[name=\"email\"]",
      "input[name=\"username\"]",
      "input[type=\"email\"]",
      "input[autocomplete=\"username\"]",
      "input[autocomplete=\"email\"]",
      "input[aria-label=\"Email address\"]",
      "input[placeholder=\"Email address\"]",
      "input[placeholder=\"อีเมล\"]",
      "#email"
    ],
    passwordInput: [
      "input[name=\"current-password\"]",
      "input[type=\"password\"]",
      "input[placeholder=\"Password\"]"
    ],
    totpInput: [
      "input[name=\"code\"]",
      "input[autocomplete=\"one-time-code\"]",
      "input[placeholder=\"One-time code\"]",
      "input[inputmode=\"numeric\"]"
    ],
    registrationEmailInput: [
      "input[name=\"login_hint\"]",
      "input[name=\"email\"]",
      "input[type=\"email\"]",
      "input[aria-label=\"Email address\"]",
      "input[placeholder=\"Email address\"]",
      "#email"
    ],
    registrationSignup: [
      "button.wm-app-signupButton",
      "[data-testid=\"signup-button\"]"
    ],
    registrationPasswordInput: ["input[name=\"new-password\"]"],
    registrationLoginPasswordInput: ["input[name=\"current-password\"]"],
    registrationOtpInput: ["input[name=\"code\"][autocomplete=\"one-time-code\"]"],
    registrationProfileNameInput: [
      "input[name=\"name\"]",
      "input[name=\"full_name\"]",
      "input[placeholder=\"Full name\"]",
      "input[placeholder=\"Họ và tên\"]"
    ],
    registrationBirthdateInput: ["input[name=\"birthday\"]", "input[name=\"birthdate\"]"],
    registrationAgeInput: [
      "input[name=\"age\"]",
      "input[placeholder=\"Age\"]",
      "input[placeholder=\"Tuổi\"]",
      "input[placeholder=\"อายุ\"]"
    ],
    registrationDateSegment: ["[role=\"spinbutton\"]"],
    submit: [
      "button[type=\"submit\"]",
      "button[name=\"intent\"]"
    ],
    claimFreeOffer: [
      "[data-testid=\"select-plan-button-plus-upgrade\"]",
      "button[aria-label=\"Claim offer\"]",
      "button[aria-label=\"Claim free offer\"]",
      "button.button-glimmer-cta"
    ],
    loggedInProfileControl: [
      "[data-testid=\"accounts-profile-button\"]",
      "[data-testid=\"profile-button\"]",
      "button[aria-label=\"Open profile menu\"][aria-haspopup=\"menu\"]"
    ],
    loggedInComposerControl: [
      "#prompt-textarea",
      "[data-testid=\"composer-input\"]",
      "[role=\"textbox\"][aria-label=\"Chat with ChatGPT\"]",
      "div.ProseMirror[contenteditable=\"true\"]",
      "form[data-type=\"unified-composer\"]",
      "[data-testid=\"create-new-chat-button\"]",
      "[data-testid=\"model-switcher-dropdown-button\"]"
    ],
    loggedInPositive: [
      "[data-testid=\"accounts-profile-button\"]",
      "[data-testid=\"profile-button\"]",
      "button[aria-label=\"Open profile menu\"][aria-haspopup=\"menu\"]",
      "#prompt-textarea",
      "[data-testid=\"composer-input\"]",
      "[role=\"textbox\"][aria-label=\"Chat with ChatGPT\"]",
      "div.ProseMirror[contenteditable=\"true\"]",
      "form[data-type=\"unified-composer\"]",
      "[data-testid=\"create-new-chat-button\"]",
      "[data-testid=\"model-switcher-dropdown-button\"]"
    ],
    loggedInNegative: [
      "button.wm-app-loginButton",
      "button.wm-sidebar-loginButton",
      "[data-testid=\"login-button\"]",
      "[data-testid=\"signup-button\"]"
    ]
  };

  const HARD_MANUAL_CHALLENGES = [
    ["human_verification", /captcha|cloudflare|verify you are human/i],
    ["security_review", /suspicious activity|suspicious login|account locked|too many attempts|unusual activity|help us protect your account/i],
    ["email_verification", /email verification|check your email|enter code sent to your email/i],
    ["phone_verification", /phone verification/i],
    ["payment_confirmation", /payment method|payment confirmation|billing address|\bcheckout\b|confirm purchase|complete purchase|(?:subscribe|subscription) to (?:chatgpt )?(?:plus|pro|business|enterprise)|(?:chatgpt )?(?:plus|pro|business|enterprise) subscription/i]
  ];
  const ALTERNATE_AUTH_METHOD = /passkey|security key|try another method/i;
  let lastManualActionReason = "";
  let automationOwnershipLost = false;
  let registrationPasswordSubmittedInDocument = false;
  const INVALID_CREDENTIALS = /incorrect password|wrong password|invalid email|invalid credentials|couldn't find an account|could not find an account/i;
  const INVALID_TOTP = /invalid code|incorrect code|code is incorrect|code is invalid|verification code.*invalid|one-time code is incorrect/i;
  const REGISTRATION_ACCOUNT_EXISTS = /account already exists|email is already in use|email is already registered|user already exists|existing account associated with (?:this|that) email/i;
  const REGISTRATION_INVALID_INPUT = /invalid email|enter a valid email|password must|password is too|invalid password|invalid birth|date of birth.*invalid|name is required/i;
  const REGISTRATION_OTP_EXPIRED = /code has expired|expired code|verification code.*expired|code expired/i;
  const REGISTRATION_PASSWORD_CHOICE = /^(?:Continue with password|Tiếp tục với mật khẩu|ดำเนินการต่อด้วยรหัสผ่าน)$/iu;
  const REGISTRATION_PASSWORD_ERROR_TITLE = /(?:oops,? an error occurred|an error occurred|đã xảy ra lỗi|เกิดข้อผิดพลาด)/iu;
  const REGISTRATION_ALL_SET = /(?:You're all set|You’re all set|Bạn đã hoàn tất|คุณพร้อมแล้ว|เรียบร้อยแล้ว)/iu;
  const MFA_AUTHENTICATOR_NAME = /^(?:Authenticator app|Authentication app|Ứng dụng xác thực|แอปยืนยันตัวตน)$/iu;
  const MFA_SETUP_INTRO_HEADING = /^(?:Set up an authenticator app|Thiết lập ứng dụng xác thực|ตั้งค่าแอปยืนยันตัวตน)$/iu;
  const MFA_SETUP_METHOD_HEADING = /^(?:Add your account to the app|Thêm tài khoản của bạn vào ứng dụng|เพิ่มบัญชีของคุณลงในแอป)$/iu;
  const MFA_SETUP_CONNECT_HEADING = /^(?:Connect your authenticator app|Kết nối ứng dụng xác thực|เชื่อมต่อแอปยืนยันตัวตน(?:ของคุณ)?)$/iu;
  const MFA_SETUP_CODE_HEADING = /^(?:Connect your authenticator app|Enter the code|Kết nối ứng dụng xác thực|Nhập mã|เชื่อมต่อแอปยืนยันตัวตน(?:ของคุณ)?|ป้อนรหัส)$/iu;
  const MFA_SETUP_COMPLETE_HEADING = /^(?:Authenticator app added|Đã thêm ứng dụng xác thực|เพิ่มแอปยืนยันตัวตนแล้ว)$/iu;
  const MFA_SETUP_CONTINUE = /^(?:Continue|Tiếp tục|ดำเนินการต่อ)$/iu;
  const MFA_SETUP_FINISH = /^(?:Done|Finish|Hoàn tất|เสร็จสิ้น)$/iu;
  const MFA_SETUP_KEY = /^(?:Key|Khóa|คีย์)$/iu;
  const MFA_SETUP_QR = /^(?:QR code|Mã QR|คิวอาร์โค้ด)$/iu;
  const MFA_SETUP_BACKUP_ADD = /^(?:Add a backup method|Thêm phương thức dự phòng|เพิ่มวิธีสำรอง)$/iu;
  const MFA_SETUP_BACKUP_SKIP = /^(?:Maybe later|Để sau|ไว้ทีหลัง)$/iu;
  const MFA_SETUP_MANUAL_KEY = /^(?:Having trouble scanning\?|Trouble scanning\?|Can['’]t scan\? Enter the code manually|Bạn gặp vấn đề khi quét\?|Không quét được\? Nhập mã thủ công|พบปัญหาในการสแกนใช่ไหม|สแกนไม่ได้ใช่ไหม ป้อนโค้ดด้วยตนเอง)$/iu;
  const MFA_PROMOTION_TEXT = /(?:claim(?:\s+free)?\s+offer|try plus free|plus free for 1 month|upgrade to (?:chatgpt )?(?:plus|pro)|choose (?:a )?plan|view plans|chatgpt plans|pricing (?:plans?|options?)|image creation got a major upgrade|higher-quality results,\s*faster generation,\s*and smarter creative tools)/iu;
  const MFA_PROMOTION_DISMISS_LABEL = /^(?:Close|Dismiss|Not now|Maybe later|No thanks|Đóng|Không, cảm ơn)$/iu;
  const MFA_PROMOTION_DISMISS_TEST_IDS = new Set([
    "close-button",
    "close-modal-button",
    "modal-close-button",
    "dismiss-button"
  ]);
  const LOGIN_COOKIE_REJECT = /^(?:Reject non-essential|Reject optional cookies|ปฏิเสธส่วนที่ไม่สำคัญ|ปฏิเสธคุกกี้ที่ไม่จำเป็น|Từ chối cookie không thiết yếu)$/iu;
  const LOGIN_ENTRY_TEXT = /^(?:Log in|Login|ลงชื่อเข้าใช้)$/iu;
  const LOGIN_COOKIE_BOOTSTRAP_MAX_ATTEMPTS = 2;
  const REGISTRATION_CHARACTER_DELAY_RANGE_MS = [158, 355];
  const REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS = [1223, 2000];
  const REGISTRATION_BUTTON_DELAY_RANGE_MS = [11000, 18000];
  const REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS = 0;
  const REGISTRATION_MFA_CHARACTER_DELAY_RANGE_MS = [300, 650];
  const REGISTRATION_MFA_FIELD_SETTLE_DELAY_RANGE_MS = [4000, 6500];
  const REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS = [4000, 6500];
  const REGISTRATION_MFA_OVERLAY_RECOVERY_ATTEMPTS = 1;
  const REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS = 45_000;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function waitForLoginUpdate(timeoutMs = TIMEOUTS.pollMs) {
    // Wake on readiness changes instead of adding a fixed poll delay. The
    // watchdog still checks cancellation and changes without a DOM event.
    return new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        observer.disconnect();
        clearTimeout(timer);
        document.removeEventListener("input", finish, true);
        document.removeEventListener("change", finish, true);
        document.removeEventListener("transitionend", finish, true);
        resolve();
      };
      const observer = new MutationObserver(records => {
        if (records.some(record => record.target?.id !== MARKER_ID
          && !record.target?.parentElement?.closest?.(`#${MARKER_ID}`))) finish();
      });
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      observer.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true, characterData: true });
      document.addEventListener("input", finish, true);
      document.addEventListener("change", finish, true);
      document.addEventListener("transitionend", finish, true);
    });
  }

  function storedRegistrationSuccessBannerDeadline() {
    try {
      const value = Number(window.sessionStorage?.getItem(REGISTRATION_SUCCESS_BANNER_STORAGE_KEY));
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  function removeRegistrationSuccessBanner(clearDeadline = true) {
    if (registrationSuccessBannerTimer) {
      clearTimeout(registrationSuccessBannerTimer);
      registrationSuccessBannerTimer = 0;
    }
    document.getElementById(REGISTRATION_SUCCESS_BANNER_ID)?.remove();
    if (!clearDeadline) return;
    try {
      window.sessionStorage?.removeItem(REGISTRATION_SUCCESS_BANNER_STORAGE_KEY);
    } catch {
      // Banner persistence is best-effort and never changes registration status.
    }
  }

  function showRegistrationSuccessBanner(expiresAt = Date.now() + REGISTRATION_SUCCESS_BANNER_DURATION_MS) {
    try {
      const deadline = Number(expiresAt);
      const remainingMs = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0;
      const mount = document.documentElement || document.body;
      if (!mount || remainingMs <= 0) {
        removeRegistrationSuccessBanner();
        return false;
      }

      removeRegistrationSuccessBanner(false);
      const host = document.createElement("div");
      host.id = REGISTRATION_SUCCESS_BANNER_ID;
      host.setAttribute("data-gla-registration-success", "true");
      host.style.setProperty("all", "initial", "important");
      host.style.setProperty("position", "fixed", "important");
      host.style.setProperty("top", "0", "important");
      host.style.setProperty("left", "0", "important");
      host.style.setProperty("right", "0", "important");
      host.style.setProperty("width", "100%", "important");
      host.style.setProperty("z-index", "2147483647", "important");
      host.style.setProperty("pointer-events", "none", "important");

      const shadow = host.attachShadow({ mode: "open" });
      const style = document.createElement("style");
      style.textContent = `
        :host { color-scheme: dark; }
        * { box-sizing: border-box; }
        .gla-registration-success {
          position: relative;
          width: min(360px, calc(100% - 20px));
          min-height: 64px;
          margin: 10px 0 0 10px;
          padding: 13px 16px 15px 60px;
          overflow: hidden;
          border: 1px solid rgba(74, 222, 128, 0.8);
          border-radius: 14px;
          color: #f0fff5;
          background: rgba(6, 78, 59, 0.97);
          box-shadow: 0 18px 48px rgba(0, 0, 0, 0.38);
          font-family: "Segoe UI", system-ui, sans-serif;
          animation: gla-registration-success-enter 180ms ease-out both;
        }
        .gla-registration-success__icon {
          position: absolute;
          top: 13px;
          left: 16px;
          display: grid;
          width: 38px;
          height: 38px;
          place-items: center;
          border-radius: 999px;
          color: #064e3b;
          background: #86efac;
          font-size: 25px;
          font-weight: 900;
          line-height: 1;
        }
        .gla-registration-success__title {
          margin: 0;
          color: #bbf7d0;
          font-size: 15px;
          font-weight: 800;
          letter-spacing: 0.08em;
          line-height: 1.25;
          text-transform: uppercase;
        }
        .gla-registration-success__detail {
          margin: 4px 0 0;
          color: #ecfdf5;
          font-size: 13px;
          font-weight: 500;
          line-height: 1.35;
        }
        .gla-registration-success__progress {
          position: absolute;
          right: 0;
          bottom: 0;
          left: 0;
          height: 4px;
          background: #86efac;
          transform-origin: left;
          animation: gla-registration-success-progress var(--gla-success-remaining) linear forwards;
        }
        @keyframes gla-registration-success-enter {
          from { opacity: 0; transform: translateY(-12px); }
          to { opacity: 1; transform: translateY(0); }
        }
        @keyframes gla-registration-success-progress {
          from { transform: scaleX(1); }
          to { transform: scaleX(0); }
        }
        @media (prefers-reduced-motion: reduce) {
          .gla-registration-success { animation: none; }
        }
      `;

      const banner = document.createElement("section");
      banner.className = "gla-registration-success";
      banner.setAttribute("role", "status");
      banner.setAttribute("aria-live", "assertive");

      const icon = document.createElement("span");
      icon.className = "gla-registration-success__icon";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = "✓";

      const title = document.createElement("p");
      title.className = "gla-registration-success__title";
      title.textContent = "Đăng ký thành công";

      const detail = document.createElement("p");
      detail.className = "gla-registration-success__detail";
      detail.textContent = "Đã ghi đầy đủ thông tin tài khoản vào file TXT";

      const progress = document.createElement("div");
      progress.className = "gla-registration-success__progress";
      progress.style.setProperty("--gla-success-remaining", `${remainingMs}ms`);

      banner.append(icon, title, detail, progress);
      shadow.append(style, banner);
      mount.append(host);
      try {
        window.sessionStorage?.setItem(REGISTRATION_SUCCESS_BANNER_STORAGE_KEY, String(deadline));
      } catch {
        // The visible banner still works when page storage is unavailable.
      }
      registrationSuccessBannerTimer = setTimeout(
        () => removeRegistrationSuccessBanner(),
        remainingMs
      );
      return true;
    } catch {
      return false;
    }
  }

  function restoreRegistrationSuccessBanner() {
    const deadline = storedRegistrationSuccessBannerDeadline();
    if (deadline <= Date.now()) {
      if (deadline) removeRegistrationSuccessBanner();
      return false;
    }
    return showRegistrationSuccessBanner(deadline);
  }

  function hasDelay(rangeOrMs) {
    if (Array.isArray(rangeOrMs)) {
      return Math.max(0, Math.floor(Number(rangeOrMs[1]) || 0)) > 0;
    }
    return Math.max(0, Math.floor(Number(rangeOrMs) || 0)) > 0;
  }

  function randomDelayMs(rangeOrMs) {
    if (Array.isArray(rangeOrMs)) {
      const minimum = Math.max(0, Math.floor(Number(rangeOrMs[0]) || 0));
      const maximum = Math.max(minimum, Math.floor(Number(rangeOrMs[1]) || minimum));
      return minimum + Math.floor(Math.random() * (maximum - minimum + 1));
    }
    return Math.max(0, Math.floor(Number(rangeOrMs) || 0));
  }

  function maximumDelayMs(rangeOrMs) {
    if (Array.isArray(rangeOrMs)) {
      return Math.max(0, Math.floor(Number(rangeOrMs[1]) || 0));
    }
    return Math.max(0, Math.floor(Number(rangeOrMs) || 0));
  }

  async function sleepRandomDelay(rangeOrMs) {
    const delayMs = randomDelayMs(rangeOrMs);
    if (delayMs > 0) await sleep(delayMs);
  }

  function settleWithin(promise, timeoutMs, fallback) {
    let timer;
    return Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), timeoutMs); })
    ]).finally(() => clearTimeout(timer));
  }

  async function sessionGet(key, expectedNonce) {
    if (key === NOI_OFFER_ROTATION_KEY) {
      const result = await sendRuntime("gla_chatgpt_offer_rotation_get", { nonce: expectedNonce });
      if (result?.ok !== true) throw new Error("Offer rotation state unavailable");
      return result.count;
    }
    if (chrome.storage?.session?.get) {
      try {
        const value = await settleWithin(chrome.storage.session.get(key), SESSION_STORAGE_ACK_MS, {});
        if (value[key] !== undefined) return value[key];
      } catch {
        // Content scripts may need service-worker mediation for storage.session.
      }
    }
    if (key === SESSION_PORT_KEY) {
      const response = await settleWithin(sendRuntime("gla_chatgpt_port_get", {}), SESSION_STORAGE_ACK_MS, {});
      return Number.isInteger(Number(response.port)) ? Number(response.port) : undefined;
    }
    if (key === SESSION_PHASE_KEY) {
      const response = await settleWithin(sendRuntime("gla_chatgpt_phase_get", {}), SESSION_STORAGE_ACK_MS, {});
      return typeof response.phase === "string" ? response.phase : undefined;
    }
    if (key === SESSION_TRANSPORT_KEY) {
      const response = await settleWithin(sendRuntime("gla_chatgpt_transport_get", {}), SESSION_STORAGE_ACK_MS, {});
      return response.transport === "dom" ? "dom" : "browser";
    }
    if (key === SESSION_REGISTRATION_ACTION_KEY) {
      const response = await settleWithin(sendRuntime("gla_chatgpt_registration_action_get", {}), SESSION_STORAGE_ACK_MS, {});
      return response?.action && typeof response.action === "object" ? response.action : undefined;
    }
    const response = await settleWithin(sendRuntime("gla_chatgpt_nonce_get", {}), SESSION_STORAGE_ACK_MS, {});
    return typeof response.nonce === "string" ? response.nonce : undefined;
  }

  async function sessionSet(key, value, expectedNonce) {
    if (key === NOI_OFFER_ROTATION_KEY) {
      const result = await sendRuntime("gla_chatgpt_offer_rotation_set", { count: value, nonce: expectedNonce });
      if (result?.ok !== true) throw new Error("Offer rotation state could not be saved");
      return;
    }
    const writes = [];
    if (chrome.storage?.session?.set) {
      writes.push(chrome.storage.session.set({ [key]: value }).catch(() => undefined));
    }
    if (key === SESSION_PORT_KEY) {
      writes.push(sendRuntime("gla_chatgpt_port_set", { port: value }).then(() => undefined));
    } else if (key === SESSION_PHASE_KEY) {
      writes.push(sendRuntime("gla_chatgpt_phase_set", { phase: value }).then(() => undefined));
    } else if (key === SESSION_TRANSPORT_KEY) {
      writes.push(sendRuntime("gla_chatgpt_transport_set", { transport: value }).then(() => undefined));
    } else if (key === SESSION_REGISTRATION_ACTION_KEY) {
      writes.push(sendRuntime("gla_chatgpt_registration_action_set", { action: value }).then(() => undefined));
    } else {
      writes.push(sendRuntime("gla_chatgpt_nonce_set", { nonce: value }).then(() => undefined));
    }
    await Promise.allSettled(writes.map((write) => settleWithin(write, SESSION_STORAGE_ACK_MS, undefined)));
  }

  async function sessionRemove(key, expectedNonce) {
    if (key === NOI_OFFER_ROTATION_KEY) {
      const result = await sendRuntime("gla_chatgpt_offer_rotation_remove", { nonce: expectedNonce });
      if (result?.ok !== true) throw new Error("Offer rotation state could not be cleared");
      return;
    }
    const removes = [];
    if (chrome.storage?.session?.remove) {
      removes.push(chrome.storage.session.remove(key).catch(() => undefined));
    }
    if (key === SESSION_PORT_KEY) {
      removes.push(sendRuntime("gla_chatgpt_port_remove", {}).then(() => undefined));
    } else if (key === SESSION_PHASE_KEY) {
      removes.push(sendRuntime("gla_chatgpt_phase_remove", {}).then(() => undefined));
    } else if (key === SESSION_TRANSPORT_KEY) {
      removes.push(sendRuntime("gla_chatgpt_transport_remove", {}).then(() => undefined));
    } else if (key === SESSION_REGISTRATION_ACTION_KEY) {
      removes.push(sendRuntime("gla_chatgpt_registration_action_remove", {}).then(() => undefined));
    } else {
      removes.push(sendRuntime("gla_chatgpt_nonce_remove", {}).then(() => undefined));
    }
    await Promise.allSettled(removes.map((remove) => settleWithin(remove, SESSION_STORAGE_ACK_MS, undefined)));
  }

  async function clearStoredConfig() {
    cleanUrlAfterNonce();
    clearLoginUrlReloadState();
    await Promise.allSettled([
      sessionRemove(SESSION_KEY),
      sessionRemove(SESSION_PORT_KEY),
      sessionRemove(SESSION_PHASE_KEY),
      sessionRemove(SESSION_TRANSPORT_KEY),
      sessionRemove(SESSION_REGISTRATION_ACTION_KEY)
    ]);
  }

  function urlKind() {
    if (location.hostname === "chatgpt.com") return "chatgpt";
    if (location.hostname === "auth.openai.com") return "auth";
    if (location.hostname === "127.0.0.1") return "self_test";
    return "other";
  }

  function explicitLoginSuccessRoute(href = location.href) {
    try {
      const url = new URL(href);
      if (url.username || url.password) return null;
      const route = `${url.origin}${url.pathname}${url.search}`;
      const routeType = route === "https://chatgpt.com/"
        ? "root"
        : route === "https://chatgpt.com/?mweb_fallback=1" ? "mweb_fallback" : null;
      if (!routeType) return null;
      if (!url.hash) return routeType;
      const hash = new URLSearchParams(url.hash.slice(1));
      const allowed = new Set(["gla_job", "gla_port", "gla_transport"]);
      if ([...hash.keys()].some((key) => !allowed.has(key))) return null;
      if ([...allowed].some((key) => hash.getAll(key).length > 1)) return null;
      const nonce = hash.get("gla_job") || "";
      const port = Number(hash.get("gla_port"));
      const transport = hash.get("gla_transport");
      return /^[A-Za-z0-9_-]{8,256}$/.test(nonce)
        && Number.isInteger(port) && port > 0 && port <= 65535
        && (transport === null || transport === "dom") ? routeType : null;
    } catch {
      return null;
    }
  }

  function isExplicitLoginSuccessUrl(href = location.href) {
    return explicitLoginSuccessRoute(href) !== null;
  }

  function isAutoCreatePaymentSuccessUrl(href = location.href) {
    try {
      const url = new URL(href);
      return url.protocol === "https:" && url.hostname === "chatgpt.com"
        && !url.username && !url.password && !url.port
        && url.pathname === "/payments/success";
    } catch {
      return false;
    }
  }

  async function reportAutoCreatePaymentSuccess(config) {
    if (!config?.nonce || config.mode !== "login" || config.autoCreateOfferGate !== true
      || !isAutoCreatePaymentSuccessUrl() || config.paymentSuccessReported === true) return false;
    config.paymentSuccessReported = true;
    const response = await sendState(config, "logged_in", "auto_create_payment_success").catch(() => null);
    if (response?.ok !== true) {
      config.paymentSuccessReported = false;
      return false;
    }
    updateMarker({ state: "logged_in", reason: "auto_create_payment_success_reported" });
    return true;
  }

  function loginUrlStallDecision({ active, terminal, href, observedHref, state, observedState,
    elapsedMs, reloadCount }) {
    if (!active || terminal) return "inactive";
    if (href !== observedHref || state !== observedState) return "progress";
    if (elapsedMs < LOGIN_URL_STALL_MS) return "wait";
    if (reloadCount >= LOGIN_URL_STALL_MAX_RELOADS) return "limit";
    return "reload";
  }

  function opaqueLoginWatchKey(value) {
    let hash = 2166136261;
    for (let index = 0; index < value.length; index += 1) {
      hash ^= value.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return (hash >>> 0).toString(16);
  }

  function readLoginUrlReloadCount(jobKey) {
    try {
      const stored = JSON.parse(window.sessionStorage.getItem(LOGIN_URL_STALL_STORAGE_KEY) || "null");
      return stored?.jobKey === jobKey
        && Number.isInteger(stored.count) && stored.count >= 0 ? stored.count : 0;
    } catch {
      return 0;
    }
  }

  function writeLoginUrlReloadCount(jobKey, count) {
    try {
      window.sessionStorage.setItem(LOGIN_URL_STALL_STORAGE_KEY, JSON.stringify({ jobKey, count }));
      return true;
    } catch {
      // Without session storage, this watchdog stays disabled to avoid an unbounded reload loop.
      return false;
    }
  }

  function clearLoginUrlReloadState() {
    try {
      window.sessionStorage.removeItem(LOGIN_URL_STALL_STORAGE_KEY);
    } catch {
      // The stored values are opaque counters and may safely expire with the tab session.
    }
  }

  function domain() {
    return location.hostname;
  }

  function markerText() {
    return [
      `GLA ChatGPT Helper ${HELPER_VERSION}`,
      `nonce=${markerStatus.nonce ? "yes" : "no"}`,
      `port=${markerStatus.port}`,
      `bridge=${markerStatus.bridge}`,
      `state=${markerStatus.state}`,
      markerStatus.reason ? `reason=${markerStatus.reason}` : ""
    ].join(" ");
  }

  function updateMarker(partial) {
    Object.assign(markerStatus, partial || {});
    const marker = document.getElementById(MARKER_ID);
    if (marker) marker.textContent = markerText();
  }

  function addMarker() {
    const insert = () => {
      const existing = document.getElementById(MARKER_ID);
      if (existing) {
        existing.textContent = markerText();
        return;
      }
      const marker = document.createElement("div");
      marker.id = MARKER_ID;
      marker.textContent = markerText();
      marker.style.cssText = [
        "position:fixed",
        "left:8px",
        "bottom:8px",
        "z-index:2147483647",
        "font:12px/1.35 Arial,sans-serif",
        "color:#0b120f",
        "background:#8ff0bd",
        "border:1px solid #176b45",
        "border-radius:4px",
        "padding:4px 6px",
        "pointer-events:none",
        "opacity:.92",
        "max-width:640px"
      ].join(";");
      (document.body || document.documentElement).appendChild(marker);
    };
    if (document.body || document.documentElement) insert();
    document.addEventListener("DOMContentLoaded", insert, { once: true });
  }

  function cleanUrlAfterNonce(preserve) {
    try {
      const url = new URL(location.href);
      url.searchParams.delete("gla_job");
      url.searchParams.delete("gla_port");
      url.searchParams.delete("gla_transport");
      url.searchParams.delete("gla_boot");
      const hash = url.hash.startsWith("#") ? url.hash.slice(1) : url.hash;
      const hashParts = hash
        .split("&")
        .filter((part) => part && !/^gla_(?:job|port|transport)(?:=|$)/.test(part));
      if (preserve?.nonce) {
        hashParts.push(
          `gla_job=${encodeURIComponent(preserve.nonce)}`,
          `gla_port=${encodeURIComponent(String(preserve.port))}`,
          ...(preserve.transport === "dom" ? ["gla_transport=dom"] : [])
        );
      }
      url.hash = hashParts.length ? `#${hashParts.join("&")}` : "";
      history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    } catch {
      history.replaceState(null, "", location.pathname);
    }
  }

  function normalizeBridgePort(value) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
    return DEFAULT_BRIDGE_PORT;
  }

  function readConfigFromUrl() {
    let nonce = "";
    let port = "";
    let transport = "";
    try {
      const url = new URL(location.href);
      nonce = url.searchParams.get("gla_job") || "";
      port = url.searchParams.get("gla_port") || "";
      transport = url.searchParams.get("gla_transport") || "";
      if (nonce || port || transport) {
        const normalizedPort = normalizeBridgePort(port);
        const normalizedTransport = transport === "dom" ? "dom" : "browser";
        cleanUrlAfterNonce(nonce ? { nonce, port: normalizedPort, transport: normalizedTransport } : undefined);
        return { nonce, port: normalizedPort, transport: normalizedTransport };
      }
    } catch {
      // Ignore malformed current URL.
    }
    const hash = location.hash.startsWith("#") ? location.hash.slice(1) : location.hash;
    const params = new URLSearchParams(hash);
    nonce = params.get("gla_job") || "";
    port = params.get("gla_port") || "";
    transport = params.get("gla_transport") || "";
    const normalizedPort = normalizeBridgePort(port);
    const normalizedTransport = transport === "dom" ? "dom" : "browser";
    if (nonce || port || transport) cleanUrlAfterNonce(nonce ? { nonce, port: normalizedPort, transport: normalizedTransport } : undefined);
    return { nonce, port: normalizedPort, transport: normalizedTransport };
  }

  function showNoiProxyBanner(message, tone = "info") {
    const id = "gla-noi-proxy-banner";
    let banner = document.getElementById(id);
    if (!banner) {
      banner = document.createElement("div");
      banner.id = id;
      banner.setAttribute("role", "status");
      banner.style.cssText = [
        "position:fixed", "left:16px", "bottom:64px", "z-index:2147483647",
        "max-width:360px", "padding:12px 16px", "border-radius:10px",
        "font:600 14px/1.4 system-ui,sans-serif", "box-shadow:0 8px 24px rgba(0,0,0,.35)",
        "color:#fff", "transition:opacity .2s ease"
      ].join(";");
      (document.body || document.documentElement).appendChild(banner);
    }
    banner.style.background = tone === "success" ? "#087f5b" : tone === "danger" ? "#b42318" : "#1d4ed8";
    banner.textContent = message;
    return banner;
  }

  function noiProxyWasReloaded() {
    try { return sessionStorage.getItem(NOI_PROXY_RELOADED_KEY) === "1"; } catch { return false; }
  }

  function markNoiProxyReloaded() {
    try { sessionStorage.setItem(NOI_PROXY_RELOADED_KEY, "1"); return noiProxyWasReloaded(); }
    catch { return false; }
  }

  // Orbita blocks direct navigation to unpacked chrome-extension:// pages.
  // The normal ChatGPT login page can still hand the exact scoped bootstrap
  // tuple to the extension worker before the login state machine starts.
  async function notifyNoiBootstrapPresenceFromUrl() {
    if (location.protocol !== "https:" || location.hostname !== "chatgpt.com") return { present: false, applied: true };
    let nonce = "", bootstrapAttemptId = "", port = 0;
    try {
      const url = new URL(location.href);
      nonce = url.searchParams.get("gla_job") || "";
      bootstrapAttemptId = url.searchParams.get("gla_boot") || "";
      port = Number(url.searchParams.get("gla_port"));
      if (!nonce || !bootstrapAttemptId || !Number.isInteger(port) || port < 1 || port > 65535) return { present: false, applied: true };
    } catch {
      return { present: false, applied: true };
    }
    if (noiProxyWasReloaded()) {
      updateMarker({ state: "proxy_applied_reloaded", reason: "noi_proxy_already_applied" });
      return { present: true, applied: true, reloaded: false, alreadyReloaded: true };
    }
    showNoiProxyBanner("Đang kết nối proxy Thái Lan cho profile…");
    updateMarker({ state: "proxy_waiting", reason: "noi_proxy_bootstrap_wait" });
    const documentId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    // The Operator can still be committing the profile binding while this
    // first document is already visible. Keep the scoped presence handshake
    // alive until the command UUID is actually issued, rather than treating a
    // successful bridge response with no command as completion.
    const deadline = Date.now() + 480_000;
    for (let attempt = 0; attempt < 2400 && Date.now() < deadline; attempt += 1) {
      const response = await new Promise((resolve) => {
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(replyTimer);
          resolve(value);
        };
        const replyTimer = setTimeout(() => finish({ ok: false }), Math.min(90_000, deadline - Date.now()));
        try { chrome.runtime.sendMessage({
          type: "NOI_BOOTSTRAP_PRESENCE",
          nonce,
          bootstrapAttemptId,
          documentId,
          gla_port: port
        }, (value) => finish(chrome.runtime.lastError ? { ok: false } : value));
        } catch { finish({ ok: false }); }
      }).catch(() => ({ ok: false }));
      if (response?.ok === true && response.proxyApplied === true) {
        showNoiProxyBanner("Đã áp dụng proxy Thái Lan; đang tải lại trang đăng nhập…", "success");
        updateMarker({ state: "proxy_applied", reason: "noi_proxy_applied_reload_pending" });
        if (!markNoiProxyReloaded()) {
          showNoiProxyBanner("Đã áp dụng proxy Thái Lan; hãy tải lại trang để tiếp tục.", "success");
          return { present: true, applied: true, reloaded: false };
        }
        await sleep(800);
        location.reload();
        return { present: true, applied: true, reloaded: true };
      }
      if (response?.ok === true && response?.proxyReady === true && response?.proxyApplied !== false) break;
      if (attempt < 2399 && Date.now() < deadline) await sleep(500);
    }
    // Do not rewrite the URL here. `ensureRun()` must still be able to read
    // the same nonce/port tuple after this bootstrap notification resolves.
    // `readConfigFromUrl()` owns the one-time cleanup, after it has persisted
    // the tuple to session storage. Rewriting here races that read and can
    // leave a live profile with `nonce=no` and no login job.
    const applied = noiProxyWasReloaded();
    if (!applied) {
      showNoiProxyBanner("Không áp dụng được proxy Thái Lan; profile sẽ dừng để tránh đăng nhập sai.", "danger");
      updateMarker({ state: "proxy_failed", reason: "noi_proxy_not_applied" });
    }
    return { present: true, applied };
  }

  function sendImageBeacon(config, state) {
    void config;
    void state;
  }

  async function loginTotpMarkerFor(nonce) {
    if (!nonce) return "";
    try {
      const bytes = new TextEncoder().encode(`gla-login-totp:${nonce}`);
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      return "";
    }
  }

  async function resolveConfig() {
    const fromUrl = readConfigFromUrl();
    if (fromUrl.nonce) {
      await Promise.allSettled([
        sessionSet(SESSION_KEY, fromUrl.nonce),
        sessionSet(SESSION_PORT_KEY, fromUrl.port),
        sessionSet(SESSION_TRANSPORT_KEY, fromUrl.transport)
      ]);
      return { ...fromUrl, loginAttemptId: currentLoginAttemptId() };
    }
    const [stored, storedPort, storedTransport] = await Promise.all([
      sessionGet(SESSION_KEY), sessionGet(SESSION_PORT_KEY), sessionGet(SESSION_TRANSPORT_KEY)
    ]);
    return {
      nonce: typeof stored === "string" ? stored : "",
      port: normalizeBridgePort(storedPort),
      transport: storedTransport === "dom" ? "dom" : "browser",
      loginAttemptId: currentLoginAttemptId()
    };
  }

  function rendered(element) {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return Boolean(rect.width && rect.height)
      && style.visibility !== "hidden"
      && style.display !== "none";
  }

  function writableInput(element) {
    return Boolean(
      element
      && element.isConnected !== false
      && rendered(element)
      && !element.disabled
      && !element.readOnly
      && element.getAttribute?.("aria-disabled") !== "true"
      && !element.closest?.("[inert]")
    );
  }

  function visible(element) {
    if (!rendered(element)) return false;
    const rect = element.getBoundingClientRect();
    return Boolean(rect.width && rect.height)
      && rect.bottom > 0
      && rect.right > 0
      && rect.top < innerHeight
      && rect.left < innerWidth;
  }

  function interactable(element) {
    if (!visible(element)) return false;
    const rect = element.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth - 1, rect.left + (rect.width / 2)));
    const y = Math.max(0, Math.min(innerHeight - 1, rect.top + (rect.height / 2)));
    const hit = document.elementFromPoint(x, y);
    return Boolean(hit && (hit === element || element.contains(hit)));
  }

  function singleInteractableBySelector(selectors) {
    for (const selector of selectors) {
      const matches = Array.from(document.querySelectorAll(selector)).filter(interactable);
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) return null;
    }
    return null;
  }

  function singleInteractableButtonByText(pattern, root = document) {
    const matches = Array.from(root.querySelectorAll("button,[role=\"button\"]"))
      .filter((button) => interactable(button) && pattern.test(elementText(button)));
    return matches.length === 1 ? matches[0] : null;
  }

  function firstVisible(selectors) {
    for (const selector of selectors) {
      const items = document.querySelectorAll(selector);
      for (const item of items) {
        if (visible(item)) return item;
      }
    }
    return null;
  }

  function firstRendered(selectors) {
    for (const selector of selectors) {
      const items = document.querySelectorAll(selector);
      for (const item of items) {
        if (rendered(item)) return item;
      }
    }
    return null;
  }

  function visibleText() {
    return (document.body?.innerText || document.body?.textContent || "").replace(/\s+/g, " ");
  }

  function buttonByText(pattern, root = document) {
    const buttons = root.querySelectorAll("button,[role=\"button\"]");
    for (const button of buttons) {
      if (!visible(button)) continue;
      const text = (button.innerText || button.textContent || "").replace(/\s+/g, " ").trim();
      if (pattern.test(text)) return button;
    }
    return null;
  }

  function buttonByTextRendered(pattern, root = document) {
    const buttons = root.querySelectorAll("button,[role=\"button\"]");
    for (const button of buttons) {
      if (!rendered(button)) continue;
      if (pattern.test(elementText(button))) return button;
    }
    return null;
  }

  function elementText(element) {
    const labelledBy = String(element?.getAttribute?.("aria-labelledby") || "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => element?.ownerDocument?.getElementById?.(id))
      .filter(Boolean)
      .map((label) => label.innerText || label.textContent || "")
      .join(" ");
    return String(
      element?.getAttribute?.("aria-label")
      || labelledBy
      || element?.innerText
      || element?.textContent
      || element?.getAttribute?.("data-testid")
      || ""
    ).replace(/\s+/g, " ").trim();
  }

  function hasVisible(selectors) {
    return Boolean(firstVisible(selectors));
  }

  function hasRendered(selectors) {
    return Boolean(firstRendered(selectors));
  }

  function hasLoginFormRendered() {
    return hasRendered(SELECTORS.totpInput)
      || hasRendered(SELECTORS.passwordInput)
      || hasRendered(SELECTORS.emailInput);
  }

  async function waitForVisible(selectors, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const login = typeof activeConfig !== "undefined" && activeConfig?.mode === "login";
    while (Date.now() < deadline) {
      const state = detectState();
      if (state === "manual_action_required" || state === "invalid_credentials" || state === "invalid_totp") return null;
      const visibleElement = firstVisible(selectors);
      if (visibleElement) return visibleElement;
      const renderedElement = firstRendered(selectors);
      if (renderedElement) {
        try {
          renderedElement.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        } catch {
          renderedElement.scrollIntoView?.();
        }
        if (!login) await sleep(150);
        if (visible(renderedElement)) return renderedElement;
      }
      if (login) await waitForLoginUpdate(Math.min(TIMEOUTS.pollMs, Math.max(0, deadline - Date.now())));
      else await sleep(TIMEOUTS.pollMs);
    }
    return null;
  }

  function claimButtonEnabled(button) {
    return Boolean(button)
      && rendered(button)
      && !button.disabled
      && button.getAttribute("aria-disabled") !== "true";
  }

  function finalClaimOfferButton() {
    const selectors = [
      "#plus-pricing button[data-testid=\"select-plan-button-plus-upgrade\"]",
      "[data-testid=\"pricing-modal-plan-grid\"] button[data-testid=\"select-plan-button-plus-upgrade\"]",
      "button[data-testid=\"select-plan-button-plus-upgrade\"]"
    ];
    for (const selector of selectors) {
      for (const item of document.querySelectorAll(selector)) {
        const text = elementText(item);
        if (
          rendered(item)
          && /claim(?:\s+free)?\s+offer|try plus free|free offer/i.test(text)
        ) {
          return item;
        }
      }
    }
    return buttonByTextRendered(/^claim\s+free\s+offer$/i);
  }

  function offerEntryButton() {
    const exact = firstRendered([
      "button[aria-label=\"Claim offer\"]",
      "button[aria-label=\"Claim free offer\"]"
    ]);
    if (exact) return exact;
    for (const item of document.querySelectorAll("button.button-glimmer-cta")) {
      if (rendered(item) && /\b(?:claim(?:\s+free)?\s+offer|free offer|try plus free)\b/i.test(elementText(item))) return item;
    }
    return buttonByTextRendered(/^(?:claim(?:\s+free)?\s+offer|free offer|try plus free)$/i);
  }

  function claimFreeOfferButton() {
    return finalClaimOfferButton() || offerEntryButton();
  }

  function claimButtonSignature(button, kind) {
    return [
      kind,
      button?.getAttribute?.("data-testid") || "",
      button?.getAttribute?.("aria-label") || "",
      elementText(button)
    ].join("|").toLowerCase();
  }

  function isClaimOfferPageLikely() {
    return document.title === "ChatGPT Plans"
      || /promo_campaign=plus-1-month-free/i.test(location.href)
      || /\/pricing(?:\/|$)/i.test(location.pathname || "")
      || /(?:^|[#&])pricing(?:$|[&=])/i.test(location.hash || "")
      || /claim free offer|try plus free|free offer|plus free for 1 month/i.test(visibleText());
  }

  function isLoginResumeState(state) {
    return state === "logged_out_home"
      || state === "email_step"
      || state === "email_verification_step"
      || state === "password_step"
      || state === "totp_step";
  }

  function highlightOfferButton(button) {
    if (!button || !(button instanceof HTMLElement)) return;
    button.style.outline = "3px solid #84f1b9";
    button.style.outlineOffset = "3px";
    button.setAttribute("data-gla-claim-offer-waiting", "true");
    try {
      button.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    } catch {
      button.scrollIntoView?.();
    }
  }

  async function clickClaimOfferAndWait(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const clickedSignatures = new Set();
    let clickedAny = false;
    let clickedFinal = false;
    while (Date.now() < deadline) {
      const currentState = detectState();
      if (isLoginResumeState(currentState)) return currentState;
      if (currentState === "manual_action_required") return currentState;
      if (currentState === "invalid_credentials" || currentState === "invalid_totp") return currentState;
      if (currentState !== "logged_in" && currentState !== "offer_prompt") {
        await sleep(TIMEOUTS.pollMs);
        continue;
      }
      const finalButton = finalClaimOfferButton();
      const entryButton = finalButton ? null : offerEntryButton();
      const button = finalButton || entryButton;
      const kind = finalButton ? "final_plus_claim" : "entry_offer";
      if (claimButtonEnabled(button)) {
        highlightOfferButton(button);
        const signature = claimButtonSignature(button, kind);
        if (!clickedSignatures.has(signature)) {
          updateMarker({ state: "claim_offer_clicking", reason: `dom_click_claim_offer_${kind}` });
          await activateElement(button);
          clickedSignatures.add(signature);
          clickedAny = true;
          if (kind === "final_plus_claim") clickedFinal = true;
          await sleep(1000);
          continue;
        }
        await sleep(TIMEOUTS.pollMs);
        continue;
      }
      const state = detectState();
      if (isLoginResumeState(state)) return state;
      if (state === "manual_action_required") return state;
      if (state === "invalid_credentials" || state === "invalid_totp") return state;
      if (clickedFinal) {
        const remainingFinalButton = finalClaimOfferButton();
        if (state === "logged_in" && !remainingFinalButton) return "claim_offer_completed";
        if (remainingFinalButton && rendered(remainingFinalButton)) {
          updateMarker({ state: "claim_offer_clicking", reason: "waiting_final_claim_gone" });
          await sleep(TIMEOUTS.pollMs);
          continue;
        }
        return "claim_offer_click_not_confirmed";
      }
      if (state === "logged_in" && !claimFreeOfferButton()) {
        return clickedAny ? "claim_offer_completed" : "no_offer_prompt";
      }
      await sleep(TIMEOUTS.pollMs);
    }
    return clickedAny ? "claim_offer_click_not_confirmed" : "claim_offer_button_not_found";
  }

  function detectState() {
    if (urlKind() === "self_test") return "self_test";
    const text = visibleText();
    const errorText = typeof visibleErrorText === "function" ? visibleErrorText() : "";
    const hasTotp = hasRendered(SELECTORS.totpInput);
    const hasPassword = hasRendered(SELECTORS.passwordInput);
    const hasEmail = hasRendered(SELECTORS.emailInput);
    const emailVerification = /^https:\/\/auth\.openai\.com\/email-verification(?:[/?#]|$)/.test(location.href);
    if (emailVerification) {
      try {
        // The nonce scopes the marker to this login job and sessionStorage survives
        // same-tab navigation within the authentication origin.
        const config = typeof activeConfig === "undefined" ? null : activeConfig;
        if (config?.mode === "login" && config.nonce
          && (config.loginTotpSubmitted === true || config.loginUrlAfterTotp === true
            || (config.loginTotpMarker && window.sessionStorage.getItem("gla_login_totp_submitted_marker") === config.loginTotpMarker))) {
          lastManualActionReason = "email_verification_after_totp";
          return "manual_action_required";
        }
      } catch { /* Storage can be unavailable on restricted pages. */ }
    }
    const loginConfig = typeof activeConfig === "undefined" ? null : activeConfig;
    if (loginConfig?.mode === "login" && loginConfig.nonce
      && loginConfig.loginUrlAfterTotp === true
      && (typeof automationOwnershipLost === "undefined" || !automationOwnershipLost)
      && (!Number.isFinite(loginConfig.loginExpiresAt) || Date.now() < loginConfig.loginExpiresAt)
      && isExplicitLoginSuccessUrl()) {
      const routeNonce = new URLSearchParams(new URL(location.href).hash.slice(1)).get("gla_job");
      if (!routeNonce || routeNonce === loginConfig.nonce) {
        lastManualActionReason = "";
        return "logged_in";
      }
    }
    const blockingChallenge = HARD_MANUAL_CHALLENGES.find(
      ([reason, pattern]) => reason !== "payment_confirmation"
        && !(reason === "email_verification" && emailVerification)
        && !(reason === "phone_verification" && (hasEmail || hasPassword || hasTotp))
        && pattern.test(text)
    );
    if (blockingChallenge) {
      lastManualActionReason = blockingChallenge[0];
      return "manual_action_required";
    }
    if (emailVerification) {
      if (loginPasswordChoice()) {
        lastManualActionReason = "";
        return "email_verification_step";
      }
      if (hasTotp) {
        lastManualActionReason = "email_verification_password_link_unavailable";
        return "manual_action_required";
      }
      return "unknown";
    }
    if (hasTotp && INVALID_TOTP.test(errorText)) {
      return "invalid_totp";
    }
    if ((hasPassword || hasEmail) && INVALID_CREDENTIALS.test(errorText)) {
      return "invalid_credentials";
    }
    if (hasTotp) {
      lastManualActionReason = "";
      return "totp_step";
    }
    if (hasPassword) {
      lastManualActionReason = "";
      return "password_step";
    }
    if (hasEmail) {
      lastManualActionReason = "";
      return "email_step";
    }
    if (hasContextualPaymentSurface()) {
      lastManualActionReason = "payment_confirmation";
      return "manual_action_required";
    }
    if (ALTERNATE_AUTH_METHOD.test(text)) {
      lastManualActionReason = "alternate_auth_method_without_login_field";
      return "manual_action_required";
    }

    lastManualActionReason = "";
    const hasRenderedLoginAction = hasRendered(SELECTORS.loggedInNegative)
      || loginEntryCandidates().length > 0
      || Boolean(buttonByTextRendered(/^(?:Sign up(?: for free)?)$/i));
    if (loginEntryCandidates().length > 0) {
      return "logged_out_home";
    }
    // Active login jobs use only the two exact routes after their TOTP submit.
    // The DOM classifier below remains available to registration and observers.
    if (loginConfig?.mode === "login") return "unknown";

    // A public ChatGPT shell can render a composer. Treat it as authenticated
    // only when the account control and a composer/control are both present.
    const hasProfileControl = hasRendered(SELECTORS.loggedInProfileControl);
    const hasComposerControl = hasRendered(SELECTORS.loggedInComposerControl);
    const hasStrongAuthenticatedShell = location.hostname === "chatgpt.com"
      && hasProfileControl
      && hasComposerControl
      && !hasRenderedLoginAction
      && !hasLoginFormRendered();
    if (hasStrongAuthenticatedShell) {
      return claimFreeOfferButton() ? "offer_prompt" : "logged_in";
    }
    // Public pages can show a composer or promotion. An authenticated profile
    // control plus the unique Dots plan button can precede composer hydration.
    if (hasProfileControl && !hasComposerControl && !hasRenderedLoginAction
      && typeof activeConfig !== "undefined" && activeConfig?.autoCreateOfferGate === true
      && autoCreateOfferGateOwned(activeConfig) && explicitLoginSuccessRoute()
      && !hasLoginFormRendered()) {
      const plan = autoCreateHeaderPlanControl();
      if (plan?.classList.contains("text-text-header-upgrade")
        && /^Try dots for free$/i.test(elementText(plan).trim())) return "logged_in";
    }
    return "unknown";
  }

  function loginPasswordChoice() {
    const links = [...document.querySelectorAll("a[href]")].filter(link => {
      if (!rendered(link) || !REGISTRATION_PASSWORD_CHOICE.test(elementText(link))
        || link.getAttribute("aria-disabled") === "true" || link.closest("[inert]")) return false;
      try {
        const target = new URL(link.getAttribute("href"), location.href);
        return target.origin === "https://auth.openai.com" && target.pathname === "/log-in/password";
      } catch { return false; }
    });
    return links.length === 1 ? links[0] : null;
  }

  async function continueLoginWithPassword(config, recovery) {
    const state = detectState();
    if (state !== "email_verification_step") return state;
    const link = loginPasswordChoice();
    if (!link || !(await authorizeUntilStoppedAction(config))) return "unknown";
    if (!interactable(link)) link.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    if (automationOwnershipLost || !link.isConnected || loginPasswordChoice() !== link
      || detectState() !== "email_verification_step" || !interactable(link)) return "unknown";
    config.loginPasswordChoiceControls ||= new WeakSet();
    if (!config.loginPasswordChoiceControls.has(link)) {
      config.loginPasswordChoiceControls.add(link);
      let result;
      let activated = false;
      try { activated = await activateLoginPointer(link, response => { result = response; }); }
      catch { /* A navigation can close the response after dispatch. Observe it. */ }
      if (!activated && result?.inputDispatched === false) {
        config.loginPasswordChoiceControls.delete(link);
        return "unknown";
      }
      await sendState(config, "email_verification_step", "email_verification_password_link_dispatched");
    }
    return waitForState(
      ["password_step", "manual_action_required", "invalid_credentials"],
      30_000,
      loginStateWaitOptions(config, recovery, { returnLastOnTimeout: true })
    );
  }

  function hasContextualPaymentSurface() {
    // Plan/offer copy can remain in a usable ChatGPT shell. A payment stop
    // requires a rendered payment field/frame or a contextual purchase control.
    const cardFields = 'input[autocomplete^="cc-"],input[name="cardnumber" i],input[name="card-number" i],input[name="card_number" i],input[name="cvc" i],input[name="cvv" i]';
    if ([...document.querySelectorAll(cardFields)].some(rendered)) return true;
    const paymentFrameSemantics = /\b(?:payment|card number|credit card|debit card|card details|secure card|checkout)\b/i;
    const paymentFrame = [...document.querySelectorAll("iframe")].some(frame => {
      if (!rendered(frame)) return false;
      const semantics = ["title", "name", "aria-label"].map(attribute => frame.getAttribute(attribute) || "").join(" ");
      if (paymentFrameSemantics.test(semantics)) return true;
      try {
        const host = new URL(frame.getAttribute("src") || "", location.href).hostname;
        return host === "stripe.com" || host.endsWith(".stripe.com");
      } catch { return false; }
    });
    if (paymentFrame) return true;
    const paymentCopy = HARD_MANUAL_CHALLENGES.find(([reason]) => reason === "payment_confirmation")[1];
    const purchaseControl = /^(?:confirm purchase|complete purchase|pay(?: now| \$?\d[\d.,]*(?:\s+[A-Z]{3})?)?|subscribe(?: now)?)(?:\s*[.!])?$/i;
    return [...document.querySelectorAll('dialog,[role="dialog"],form')].some(surface =>
      rendered(surface) && paymentCopy.test([surface.innerText || "", elementText(surface)].join(" "))
      && [...surface.querySelectorAll('button,[role="button"],input[type="submit"]')].some(control =>
        rendered(control) && purchaseControl.test(elementText(control) || control.getAttribute("value") || "")));
  }

  function renderedMatches(selectors, root = document) {
    const matches = new Set();
    for (const selector of selectors) {
      for (const element of root.querySelectorAll(selector)) {
        if (rendered(element)) matches.add(element);
      }
    }
    return [...matches];
  }

  function singleRenderedBySelector(selectors, root = document) {
    const matches = renderedMatches(selectors, root);
    return matches.length === 1 ? matches[0] : null;
  }

  function writableRenderedMatches(selectors, root = document) {
    return renderedMatches(selectors, root).filter(writableInput);
  }

  function singleWritableBySelector(selectors, root = document) {
    const matches = writableRenderedMatches(selectors, root);
    return matches.length === 1 ? matches[0] : null;
  }

  function renderedControlsByText(pattern, selector = "button,[role=\"button\"]", root = document) {
    return [...root.querySelectorAll(selector)]
      .filter((element) => rendered(element) && pattern.test(elementText(element)));
  }

  function singleRenderedControlByText(pattern, selector, root = document) {
    const matches = renderedControlsByText(pattern, selector, root);
    return matches.length === 1 ? matches[0] : null;
  }

  function visibleErrorText() {
    const selectors = [
      "[role=\"alert\"]",
      "[aria-live=\"assertive\"]",
      "[data-error]",
      "[data-testid*=\"error\"]"
    ];
    return renderedMatches(selectors)
      .slice(0, 20)
      .map((element) => elementText(element))
      .filter(Boolean)
      .join(" ")
      .slice(0, 10000);
  }

  function detectRegistrationState(options = {}) {
    if (urlKind() === "self_test") return "self_test";
    const text = visibleText();
    const errorText = visibleErrorText();
    const otpCount = writableRenderedMatches(SELECTORS.registrationOtpInput).length;
    if (otpCount === 1 && REGISTRATION_OTP_EXPIRED.test(errorText)) {
      return "registration_otp_expired";
    }
    if (otpCount === 1 && INVALID_TOTP.test(errorText)) return "invalid_totp";

    const hardChallenge = HARD_MANUAL_CHALLENGES.find(
      ([reason, pattern]) => !["email_verification", "payment_confirmation"].includes(reason)
        && pattern.test(text)
    );
    if (hardChallenge) {
      lastManualActionReason = hardChallenge[0];
      return "manual_action_required";
    }
    if (REGISTRATION_ACCOUNT_EXISTS.test(errorText)) return "registration_account_exists";
    if (REGISTRATION_INVALID_INPUT.test(errorText)) return "registration_invalid_input";
    if (options.submittedPhase && errorText.trim()) {
      lastManualActionReason = "registration_unclassified_validation_error";
      return "manual_action_required";
    }

    const onboardingContinueCount = renderedControlsByText(
      /^(?:Continue|Tiếp tục|ดำเนินการต่อ)$/iu,
      "button,[role=\"button\"]"
    ).length;
    if (
      location.href.startsWith("https://chatgpt.com")
      && REGISTRATION_ALL_SET.test(text)
      && onboardingContinueCount === 1
    ) {
      return "registration_onboarding_step";
    }

    const accountProfileCount = renderedMatches([
      "[data-testid=\"accounts-profile-button\"]",
      "[data-testid=\"profile-button\"]",
      "button[aria-label*=\"profile\" i]",
      "button[aria-label*=\"hồ sơ\" i]"
    ]).length;
    const newChatCount = renderedControlsByText(
      /(?:^|\s)(?:New chat|Đoạn chat mới|Cuộc trò chuyện mới|แชตใหม่)(?:\s|$)/iu,
      "a,button,[role=\"link\"],[role=\"button\"]"
    ).length;
    const composerCount = renderedMatches([
      "#prompt-textarea",
      "[data-testid=\"composer-input\"]",
      "[role=\"textbox\"][aria-label=\"Chat with ChatGPT\"]",
      "[contenteditable=\"true\"][role=\"textbox\"]",
      "[contenteditable=\"true\"][data-lexical-editor=\"true\"]",
      "div.ProseMirror[contenteditable=\"true\"]",
      "form[data-type=\"unified-composer\"]",
      "textarea[name=\"prompt\"]",
      "[data-testid=\"create-new-chat-button\"]",
      "[data-testid=\"model-switcher-dropdown-button\"]"
    ]).length;
    const loggedOutCount = renderedMatches(SELECTORS.loggedInNegative).length
      + renderedControlsByText(
        /^(?:Log in|Login|Đăng nhập|ลงชื่อเข้าใช้)$/iu,
        "button,[role=\"button\"]"
      ).length
      + renderedControlsByText(
        /^(?:Sign up for free|Đăng ký miễn phí|สร้างบัญชีฟรี)$/iu,
        "button,[role=\"button\"]"
      ).length;
    const blockingDialogCount = renderedMatches(["[role=\"dialog\"]", "[aria-modal=\"true\"]"]).length;
    const authenticatedConversationRoute = /^\/c\/[^/]+/.test(location.pathname || "");
    if (
      location.href.startsWith("https://chatgpt.com")
      && (
        options.allowFreshAuthenticatedShell === true
        ||
        accountProfileCount >= 1
        || authenticatedConversationRoute
        || newChatCount >= 1
      )
      && composerCount >= 1
      && loggedOutCount === 0
      && blockingDialogCount === 0
    ) {
      lastManualActionReason = "";
      return "logged_in";
    }

    const profileNameCount = writableRenderedMatches(SELECTORS.registrationProfileNameInput).length;
    const birthdateCount = writableRenderedMatches(SELECTORS.registrationBirthdateInput).length;
    const ageCount = writableRenderedMatches(SELECTORS.registrationAgeInput).length;
    const segmentedDate = registrationDateSegments();
    const profileDateVariantCount = birthdateCount
      + ageCount
      + Number(segmentedDate.complete);
    if (
      profileNameCount === 1
      && profileDateVariantCount === 1
      && !segmentedDate.ambiguous
    ) {
      return "registration_profile_step";
    }

    const passwordChoiceCount = renderedControlsByText(
      REGISTRATION_PASSWORD_CHOICE,
      "button,[role=\"button\"],a,[role=\"link\"]"
    ).length;
    if (passwordChoiceCount === 1) return "registration_password_choice";
    if (otpCount === 1) return "registration_otp_step";

    const passwordCount = writableRenderedMatches(SELECTORS.registrationPasswordInput).length;
    if (passwordCount === 1) return "registration_password_step";
    const loginPasswordCount = writableRenderedMatches(SELECTORS.registrationLoginPasswordInput).length;
    if (loginPasswordCount === 1) {
      lastManualActionReason = "registration_login_password_page";
      return "manual_action_required";
    }
    const emailCount = writableRenderedMatches(SELECTORS.registrationEmailInput).length;
    if (emailCount === 1) return "registration_email_step";
    const signupBySelectorCount = renderedMatches(SELECTORS.registrationSignup).length;
    const signupByTextCount = renderedControlsByText(
      /^(?:Sign up for free|Đăng ký miễn phí|สร้างบัญชีฟรี)$/iu
    ).length;
    const signupCount = Math.max(signupBySelectorCount, signupByTextCount);
    const narrowLoginEntryCount = location.href.startsWith("https://chatgpt.com")
      && signupCount === 0
      ? renderedMatches(SELECTORS.loggedOutHome).length
      : 0;
    if (signupCount === 1 || narrowLoginEntryCount >= 1) return "registration_signup_home";

    if (
      signupCount > 1
      || emailCount > 1
      || passwordCount > 1
      || otpCount > 1
      || profileNameCount > 1
      || birthdateCount > 1
      || ageCount > 1
      || profileDateVariantCount > 1
      || segmentedDate.ambiguous
      || passwordChoiceCount > 1
    ) {
      return "unknown";
    }
    return "unknown";
  }

  function detectRegistrationMfaState() {
    const setup = registrationMfaSetupControls();
    if (setup.recognized) {
      return ["intro", "method", "backup", "complete"].includes(setup.stage) || setup.inputs.length === 1
        ? "registration_mfa_setup"
        : "unknown";
    }

    const emailOtpCount = renderedMatches([
      "input[name=\"code\"]",
      "input[autocomplete=\"one-time-code\"]"
    ]).length;
    if (emailOtpCount === 1) return "registration_mfa_email_otp_step";
    return "unknown";
  }

  function registrationOnboardingContinue() {
    if (!location.href.startsWith("https://chatgpt.com")) return null;
    const dialogs = renderedMatches(["[role=\"dialog\"]", "[aria-modal=\"true\"]"]);
    const candidates = new Set();
    for (const dialog of dialogs) {
      if (!REGISTRATION_ALL_SET.test(elementText(dialog))) continue;
      const controls = renderedControlsByText(
        /^(?:Continue|Tiếp tục|ดำเนินการต่อ)$/iu,
        "button,[role=\"button\"]",
        dialog
      );
      if (controls.length === 1) candidates.add(controls[0]);
    }
    if (candidates.size === 1) return [...candidates][0];
    if (candidates.size > 1 || !REGISTRATION_ALL_SET.test(visibleText())) return null;
    const pageControls = renderedControlsByText(
      /^(?:Continue|Tiếp tục|ดำเนินการต่อ)$/iu,
      "button,[role=\"button\"]"
    );
    return pageControls.length === 1 ? pageControls[0] : null;
  }

  function registrationStateForPhase(phase) {
    if (registrationOnboardingContinue()) return "registration_onboarding_step";
    if (isRegistrationPasswordErrorPage(phase)) return "registration_password_error_page";
    if (String(phase || "").startsWith("registration_mfa_")) {
      const mfaState = detectRegistrationMfaState();
      if (mfaState !== "unknown") return mfaState;
      if (
        String(phase || "").startsWith("registration_mfa_verifying")
        && registrationMfaToggleIsOn()
        && !registrationMfaSetupInput()
      ) return "logged_in";
    }
    return detectRegistrationState({
      submittedPhase: /_(?:dispatched|submitted)$/u.test(String(phase || "")),
      allowFreshAuthenticatedShell: [
        "registration_profile_dispatched",
        "registration_profile_submitted",
        "registration_otp_dispatched",
        "registration_otp_submitted",
        "registration_onboarding_submitted"
      ].includes(String(phase || ""))
    });
  }

  function registrationPasswordErrorReloadCount() {
    try {
      const value = Number(window.sessionStorage.getItem(REGISTRATION_PASSWORD_ERROR_RELOAD_KEY));
      return Number.isInteger(value) && value >= 0 ? value : 0;
    } catch {
      return 0;
    }
  }

  function setRegistrationPasswordErrorReloadCount(value) {
    try {
      window.sessionStorage.setItem(REGISTRATION_PASSWORD_ERROR_RELOAD_KEY, String(value));
    } catch {
      // A missing storage backend only disables bounded automatic recovery.
    }
  }

  function clearRegistrationPasswordErrorReloadCount() {
    try {
      window.sessionStorage.removeItem(REGISTRATION_PASSWORD_ERROR_RELOAD_KEY);
    } catch {
      // The counter contains no secret and can safely expire with the tab session.
    }
  }

  function isRegistrationPasswordErrorPage(phase) {
    return ["registration_password_dispatched", "registration_password_submitted"].includes(phase)
      && urlKind() === "auth"
      && location.pathname === "/create-account/password"
      && renderedMatches(SELECTORS.registrationPasswordInput).length === 0
      && REGISTRATION_PASSWORD_ERROR_TITLE.test(String(document.title || ""));
  }

  function registrationDomSignature() {
    const safe = (value) => String(value || "")
      .replace(/[^a-z0-9 _./:-]+/gi, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 32);
    const controls = renderedMatches([
      "button",
      "a",
      "input",
      "textarea",
      "[role=\"spinbutton\"]",
      "[role=\"button\"]",
      "[role=\"link\"]"
    ]).slice(0, 8).map((element) => [
      safe(element.tagName),
      safe(element.getAttribute("name")),
      safe(element.getAttribute("type")),
      safe(element.getAttribute("autocomplete")),
      safe(element.getAttribute("data-testid")),
      safe(element.getAttribute("aria-label"))
    ].filter(Boolean).join(":"));
    return `path=${safe(location.pathname)} controls=${controls.join(",")}`.slice(0, 145);
  }

  function redactRegistrationEvidenceText(value) {
    return String(value || "")
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<REDACTED_EMAIL>")
      .replace(/otpauth:\/\/[^\s]+/gi, "<REDACTED_TOTP_URI>")
      .replace(/\b\d{4,}\b/g, "<REDACTED_NUMBER>")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 96);
  }

  function registrationDomEvidence(state, phase) {
    const controls = renderedMatches([
      "input",
      "button",
      "[role=\"button\"]",
      "[role=\"tab\"]",
      "[role=\"switch\"]",
      "[role=\"spinbutton\"]"
    ]).slice(0, 30).map((element) => {
      const tag = String(element.tagName || "").toLowerCase();
      const semanticText = tag === "input"
        ? ""
        : redactRegistrationEvidenceText(elementText(element));
      return {
        tag,
        role: element.getAttribute?.("role") || undefined,
        name: element.getAttribute?.("name") || undefined,
        type: element.getAttribute?.("type") || undefined,
        ariaLabel: redactRegistrationEvidenceText(element.getAttribute?.("aria-label")),
        placeholder: redactRegistrationEvidenceText(element.getAttribute?.("placeholder")),
        autocomplete: element.getAttribute?.("autocomplete") || undefined,
        testId: element.getAttribute?.("data-testid") || undefined,
        text: semanticText || undefined,
        disabled: Boolean(element.disabled || element.getAttribute?.("aria-disabled") === "true"),
        readOnly: Boolean(element.readOnly),
        visible: visible(element)
      };
    });
    const headings = renderedMatches(["h1", "h2", "[role=\"heading\"]"])
      .slice(0, 8)
      .map((element) => redactRegistrationEvidenceText(elementText(element)))
      .filter(Boolean);
    return {
      capture: "GLA_REGISTRATION_DOM_V3",
      state,
      phase: String(phase || "").slice(0, 64),
      page: {
        origin: location.origin,
        pathname: location.pathname,
        language: document.documentElement?.lang || navigator.language || ""
      },
      safety: {
        inputValuesRead: false,
        cookiesRead: false,
        storageValuesIncluded: false,
        secretLikeTextRedacted: true
      },
      headings,
      dialogCount: renderedMatches(["[role=\"dialog\"]", "[aria-modal=\"true\"]"]).length,
      controls
    };
  }

  function logRegistrationDomEvidence(state, phase) {
    const evidence = registrationDomEvidence(state, phase);
    try {
      console.info(`GLA_REGISTRATION_DOM_V3:${JSON.stringify(evidence)}`);
    } catch {
      // Evidence logging is diagnostic-only and must never block registration.
    }
    return evidence;
  }

  const RUNTIME_REQUEST_TIMEOUT_MS = 15_000;

  function sendRuntime(type, payload, bridgePort) {
    const viaServiceWorker = new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type,
        source: SOURCE,
        payload
      }, (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, reason: "runtime_last_error" });
          return;
        }
        resolve(response || { ok: false, reason: "no_response" });
      });
    }).catch(() => ({ ok: false, reason: "runtime_error" }));
    return viaServiceWorker.then((response) => {
      if (["tab_not_owner", "stale_login_attempt"].includes(String(response?.reason || ""))) {
        automationOwnershipLost = true;
        updateMarker({ state: "observer_tab", reason: String(response.reason) });
      }
      if (response?.ok) return response;
      return response || { ok: false, reason: "service_worker_bridge_failed" };
    });
  }

  // A native/debugger callback can be lost when the profile window is being
  // attached or reloaded. Never let a login step wait forever. Callers treat
  // this as an unconfirmed read/dispatch and therefore do not use a DOM
  // fallback or replay an input whose effect is unknown.
  function sendRuntimeBounded(type, payload, bridgePort, timeoutMs = RUNTIME_REQUEST_TIMEOUT_MS) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, reason: "runtime_request_timeout" }), timeoutMs);
    });
    return Promise.race([sendRuntime(type, payload, bridgePort), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function requestNoiOfferRotation(config, shouldRecheck) {
    let requestId = crypto.randomUUID();
    let cooldowns = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (!autoCreateOfferGateOwned(config) || !(await authorizeUntilStoppedAction(config))
        || !autoCreateOfferGateOwned(config)) return false;
      // Authorization or a cooldown may have outlived the unobstructed header.
      // Only a fresh UUID can be deferred. Retries with uncertain acceptance
      // must keep querying the same receipt, even if a modal has appeared.
      if (attempt === 0 && shouldRecheck?.()) return "recheck";
      void sendState(config, "logged_in", "noi_rotation_requested").catch(() => {});
      const response = await sendRuntimeBounded("gla_noi_request_proxy", {
        nonce: config.nonce, loginAttemptId: config.loginAttemptId, bridgePort: config.port, requestId
      }, config.port).catch(() => ({ ok: false, code: "RUNTIME_ERROR" }));
      if (!autoCreateOfferGateOwned(config)) return false;
      if (response?.ok === true && response.code === "APPLIED" && response.acceptance === "ACCEPTED"
        && response.counterCommitted === true && typeof response.receiptRequestId === "string") {
        void sendState(config, "logged_in", "noi_rotation_applied").catch(() => {});
        if (response.receiptNeedsAcknowledgement !== true) return "applied";
        // A newly loaded document must acknowledge the prior receipt before
        // rechecking the page; this acknowledgement cannot dispatch a proxy.
        const acknowledgement = await sendRuntimeBounded("gla_noi_ack_proxy", {
          nonce: config.nonce, loginAttemptId: config.loginAttemptId,
          bridgePort: config.port, requestId: response.receiptRequestId
        }, config.port).catch(() => null);
        return autoCreateOfferGateOwned(config) && acknowledgement?.ok === true
          && acknowledgement.code === "ACKNOWLEDGED" ? "recheck" : false;
      }
      if (response?.code === "PROFILE_RATE_LIMIT" && response.acceptance === "NOT_SENT" && cooldowns < 2) {
        cooldowns += 1;
        updateMarker({ state: "logged_in", reason: "noi_rotation_profile_rate_limit" });
        void sendState(config, "logged_in", "noi_rotation_PROFILE_RATE_LIMIT").catch(() => {});
        const retryAt = Date.now() + 61_000;
        while (Date.now() < retryAt) {
          if (!autoCreateOfferGateOwned(config)) return false;
          await sleep(Math.min(250, retryAt - Date.now()));
        }
        if (!autoCreateOfferGateOwned(config) || !(await authorizeUntilStoppedAction(config))
          || !autoCreateOfferGateOwned(config)) return false;
        // The old UUID stores a proven NOT_SENT refusal. A fresh UUID is safe
        // only after this explicit pre-dispatch rejection and cooldown.
        requestId = crypto.randomUUID();
        attempt = -1;
        continue;
      }
      if (attempt === 2) {
        const code = ["RUNTIME_ERROR", "INVALID_INPUT", "STALE_SESSION", "APP_NOT_READY", "NOT_PAIRED", "UNKNOWN", "PENDING", "BUSY", "PROFILE_RATE_LIMIT"].includes(response?.code)
          ? response.code : "OTHER";
        updateMarker({ state: "logged_in", reason: `noi_rotation_${code.toLowerCase()}` });
        void sendState(config, "logged_in", `noi_rotation_${code}`).catch(() => {});
      }
      // Reusing this UUID queries its existing receipt in NoiProxy. Never mint
      // another UUID for PENDING, UNKNOWN or an unconfirmed accepted effect.
      if (attempt < 2) await sleep(500 * (attempt + 1));
    }
    return false;
  }

  function basePayload(config, state) {
    return {
      source: SOURCE,
      helperVersion: HELPER_VERSION,
      loginInteraction: config.mode === "login",
      nonce: config.nonce,
      loginAttemptId: config.loginAttemptId,
      bridgePort: config.port,
      domain: domain(),
      urlKind: urlKind(),
      hasNonce: Boolean(config.nonce),
      state
    };
  }

  async function sendPresence(config) {
    const type = config.nonce ? "presence" : "presence_no_nonce";
    updateMarker({ state: "presence_sent" });
    sendImageBeacon(config, "boot");
    const response = await sendRuntime("gla_chatgpt_extension_event", {
      ...basePayload(config, config.loginUntilStopped === true ? detectState() : "boot"),
      type
    }, config.port);
    config.loginUrlAfterTotp = response?.ok === true && response.terminal !== true
      && response.mode === "login" && response.loginUrlAfterTotp === true;
    updateMarker({
      state: response?.ok ? "bridge_ok" : "bridge_fail",
      bridge: response?.ok ? (response.transport || "ok") : "fail",
      reason: response?.ok ? "" : String(response?.reason || response?.status || "unreachable").slice(0, 48)
    });
    return response;
  }

  async function sendState(config, state, notes, domEvidence) {
    updateMarker({ state });
    const payload = {
      ...basePayload(config, state),
      type: "state",
      notes
    };
    if (domEvidence) {
      const controls = Array.isArray(domEvidence.controls) ? domEvidence.controls : [];
      const isFormInput = (control) => control.tag === "input" && control.type !== "file";
      payload.domEvidence = {
        ...domEvidence,
        controls: [...controls.filter(isFormInput), ...controls.filter((control) => !isFormInput(control))]
      };
      // The native bridge limits ordinary request bodies to 4096 UTF-8 bytes.
      // Diagnostic snapshots must never prevent delivery of workflow state.
      while (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 4000
        && payload.domEvidence.controls.length) {
        payload.domEvidence.controls.pop();
      }
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > 4000) {
        delete payload.domEvidence;
      }
    }
    const deliver = async () => {
      let ackTimer;
      try {
        return await Promise.race([
          sendRuntime("gla_chatgpt_extension_event", payload, config.port),
          new Promise((resolve) => {
            // Allow the native relay's 10-second timeout to finish before
            // treating a missing Chrome callback as a lost acknowledgement.
            ackTimer = setTimeout(() => resolve({ ok: false, reason: "state_ack_timeout" }), 15_000);
          })
        ]);
      } finally {
        clearTimeout(ackTimer);
      }
    };
    let response = await deliver();
    if (response?.reason === "request_too_large" && payload.domEvidence) {
      delete payload.domEvidence;
      response = await deliver();
    }
    if (state === "launch_ready") {
      if (response?.terminal === true || response?.reason === "unknown_or_expired_nonce") {
        throw new Error("login_launch_hold_cancelled");
      }
      if (Number.isFinite(config.loginExpiresAt) && Date.now() >= config.loginExpiresAt) {
        throw new Error("login_launch_hold_expired");
      }
      if (response?.ok !== true) throw new Error("login_launch_gate_unavailable");
    }
    if (response?.holdState === state) {
      await waitForHoldRelease(config, state);
    }
    return response;
  }

  async function sendAutomationSubmitReceipt(config, state) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const response = await sendRuntime("gla_chatgpt_extension_event", {
        ...basePayload(config, state),
        type: "automation_receipt",
        receipt: "submit_dispatched"
      }, config.port);
      if (response?.ok === true && response.receipt === "submit_dispatched") return true;
      if (attempt < 2) await sleep(150 * (attempt + 1));
    }
    return false;
  }

  async function waitForHoldRelease(config, state) {
    const launchHold = state === "launch_ready";
    const deadline = launchHold
      ? (config.loginUntilStopped === true && Number.isFinite(config.loginExpiresAt)
        ? config.loginExpiresAt
        : Math.min(
          Date.now() + LOGIN_JOB_TIMEOUT_MS,
          Number.isFinite(config.loginExpiresAt) ? config.loginExpiresAt : Date.now() + LOGIN_JOB_TIMEOUT_MS
        ))
      : Date.now() + (5 * 60 * 1000);
    updateMarker({ state: `paused_${state}`, reason: "validation_hold" });
    while (Date.now() < deadline) {
      await sleep(Math.min(1000, Math.max(0, deadline - Date.now())));
      if (launchHold && Date.now() >= deadline) break;
      const response = await sendRuntime("gla_chatgpt_extension_event", {
        ...basePayload(config, state),
        type: "state",
        notes: `paused_${state}`
      }, config.port);
      if (launchHold && (response?.terminal === true || response?.reason === "unknown_or_expired_nonce")) {
        throw new Error("login_launch_hold_cancelled");
      }
      if (response?.holdState !== state && (!launchHold || response?.ok === true)) {
        if (launchHold && Date.now() >= deadline) break;
        if (launchHold && Number.isFinite(response.loginExpiresAt)) config.loginExpiresAt = response.loginExpiresAt;
        updateMarker({ state, reason: "validation_hold_released" });
        return true;
      }
    }
    updateMarker({ state, reason: "validation_hold_timeout" });
    if (launchHold) throw new Error("login_launch_hold_expired");
    return false;
  }

  async function sendResult(config, state, notes) {
    updateMarker({ state });
    const response = await sendRuntime("gla_chatgpt_login_result", {
      ...basePayload(config, state),
      type: "login-result",
      notes
    }, config.port);
    if (response?.terminal === true || response?.reason === "unknown_or_expired_nonce") {
      if (response?.preserveConfig !== true) {
        await clearStoredConfig();
      } else {
        await Promise.allSettled([
          sessionSet(SESSION_KEY, config.nonce),
          sessionSet(SESSION_PORT_KEY, config.port)
        ]);
        const preservedReason = state === "manual_action_required" && typeof notes === "string"
          ? notes.split(";")[0].replace(/[^a-z0-9:_-]/gi, "").replace(":", "_").slice(0, 80)
          : "manual_reopen_recovery_ready";
        updateMarker({ reason: preservedReason || "manual_reopen_recovery_ready" });
      }
      if (config.mode === "login" && config.loginUntilStopped === true && response?.preserveConfig === true) {
        terminalLoginObservation = captureLoginObservation(state);
      }
      return response;
    }
    if (response?.ok && response.retryable === true) return response;
    throw new Error(`login_result_not_accepted:${String(response?.reason || response?.status || "bridge_unreachable").slice(0, 48)}`);
  }

  async function sendRegistrationSuccess(config, accountRecordPersisted) {
    const response = await sendResult(config, "logged_in", "registration_success");
    if (
      accountRecordPersisted === true
      && response?.ok === true
      && response?.terminal === true
    ) {
      showRegistrationSuccessBanner();
    }
    return response;
  }

  async function captureClaimScreenshot(config, state, notes) {
    // GPM 4's DOM transport must never enter the debugger-backed diagnostic
    // path, even while waiting for a public page before the login form appears.
    if (config?.transport === "dom" || await sessionGet(SESSION_TRANSPORT_KEY) === "dom") {
      return { ok: false, reason: "gpm4_dom_transport", skipped: true };
    }
    const response = await sendRuntime("gla_chatgpt_capture_visible_tab", {
      ...basePayload(config, state),
      type: "claim-screenshot",
      notes
    }, config.port);
    updateMarker({
      state,
      reason: response?.ok
        ? "claim_screenshot_saved"
        : String(response?.reason || "claim_screenshot_failed").slice(0, 48)
    });
    return response;
  }

  async function requestAccount(config, state = "email_step") {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await sendRuntimeBounded("gla_chatgpt_credential_request", {
        ...basePayload(config, state),
        type: "credential-request"
      }, config.port);
      if (response?.reason === "validation_hold" && response?.holdState === "launch_ready") {
        await waitForHoldRelease(config, "launch_ready");
        continue;
      }
      if (!response.ok || response.nonce !== config.nonce) return null;
      await sessionSet(SESSION_PHASE_KEY, state);
      updateMarker({ state, reason: "credentials_released" });
      return {
        username: String(response.username || ""),
        password: String(response.password || "")
      };
    }
    return null;
  }

  async function requestRegistrationData(config, state) {
    const response = await sendRuntime("gla_chatgpt_credential_request", {
      ...basePayload(config, state),
      type: "credential-request"
    }, config.port);
    if (!response.ok || response.nonce !== config.nonce || response.mode !== "registration") {
      return null;
    }
    await sessionSet(SESSION_PHASE_KEY, state);
    return {
      email: String(response.email || ""),
      password: String(response.password || ""),
      fullName: String(response.fullName || ""),
      birthdate: String(response.birthdate || ""),
      maxRetries: Number.isInteger(Number(response.maxRetries))
        ? Math.max(0, Math.min(5, Number(response.maxRetries)))
        : 0
    };
  }

  async function requestTotpCode(config) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await sendRuntimeBounded("gla_chatgpt_totp_request", {
        ...basePayload(config, "totp_step"),
        type: "totp-request"
      }, config.port);
      if (response?.reason === "validation_hold" && response?.holdState === "launch_ready") {
        await waitForHoldRelease(config, "launch_ready");
        continue;
      }
      if (!response.ok || response.nonce !== config.nonce) {
        if (["unknown_or_expired_nonce", "totp_limit_reached", "account_unavailable", "stale_login_attempt"].includes(response?.reason)) return "";
        // A disconnected local bridge is not an invalid OTP. Retry through the
        // normal presence handshake instead of deleting a still-live login job.
        throw new Error("totp_bridge_temporarily_unavailable");
      }
      await sessionSet(SESSION_PHASE_KEY, "totp_step");
      updateMarker({ state: "totp_step", reason: "credentials_released" });
      return String(response.code || "");
    }
    return "";
  }

  async function requestRegistrationOtp(config, state = "registration_otp_step") {
    const response = await sendRuntime("gla_chatgpt_totp_request", {
      ...basePayload(config, state),
      type: "totp-request"
    }, config.port);
    if (response?.ok && response.nonce === config.nonce && response.mode === "registration") {
      if (state === "registration_otp_step") {
        await sessionSet(SESSION_PHASE_KEY, state);
      }
      return {
        kind: "available",
        code: String(response.code || ""),
        receiptId: String(response.receiptId || "")
      };
    }
    const reason = String(response?.reason || response?.status || "bridge_unavailable").slice(0, 80);
    if (response?.terminal === true && response?.mode === "registration") {
      return { kind: "terminal", reason, state: String(response?.state || "PROVIDER_ERROR") };
    }
    if (reason === "registration_otp_pending") {
      return { kind: "pending", reason };
    }
    if (["unknown_or_expired_nonce", "totp_limit_reached", "registration_unavailable", "extension_not_reloaded"].includes(reason)) {
      return { kind: "job_unavailable", reason };
    }
    if (response?.retryable === true) {
      return { kind: "retrying", reason };
    }
    return { kind: "unavailable", reason };
  }

  async function requestRegistrationMfaEnrollment(config, secret) {
    const response = await sendRuntime("gla_chatgpt_mfa_enrollment", {
      ...basePayload(config, "registration_mfa_setup"),
      type: "mfa-enrollment",
      secret
    }, config.port);
    if (!response.ok || response.nonce !== config.nonce || response.mode !== "registration") return null;
    return {
      code: String(response.code || ""),
      validForMs: Math.max(0, Math.min(30_000, Number(response.validForMs) || 0))
    };
  }

  async function completeRegistrationMfaEnrollment(config) {
    const response = await sendRuntime("gla_chatgpt_mfa_enrollment_complete", {
      ...basePayload(config, "registration_mfa_setup"),
      type: "mfa-enrollment-complete"
    }, config.port);
    return {
      ok: Boolean(
        response?.ok
        && response.nonce === config.nonce
        && response.mode === "registration"
      ),
      accountRecordPersisted: response?.accountRecordPersisted === true
    };
  }

  async function waitForState(states, timeoutMs, options = {}) {
    const wanted = new Set(states);
    const deadline = Date.now() + timeoutMs;
    let lastState = "unknown";
    while (Date.now() < deadline) {
      if (typeof automationOwnershipLost !== "undefined" && automationOwnershipLost) return "unknown";
      const observed = typeof options.beforeObserve === "function"
        ? await options.beforeObserve()
        : detectState();
      const state = typeof observed === "string" ? observed : detectState();
      lastState = state;
      if (wanted.has(state)) return state;
      if (state === "manual_action_required" || state === "invalid_credentials" || state === "invalid_totp") return state;
      if (typeof activeConfig !== "undefined" && activeConfig?.mode === "login") {
        await waitForLoginUpdate(Math.min(TIMEOUTS.pollMs, Math.max(0, deadline - Date.now())));
      } else await sleep(TIMEOUTS.pollMs);
    }
    return options.returnLastOnTimeout ? lastState : "proxy_or_page_slow";
  }

  async function performTrustedInput(element, action, parameters = {}, beforeDispatch) {
    if (automationOwnershipLost || !element?.isConnected || !rendered(element)) {
      return { ok: false, fallbackAllowed: false, inputDispatched: false };
    }
    const nonce = await sessionGet(SESSION_KEY);
    if (!nonce) return { ok: false, fallbackAllowed: false, inputDispatched: false };
    if (await sessionGet(SESSION_TRANSPORT_KEY) === "dom") {
      return { ok: false, reason: "gpm4_dom_transport", fallbackAllowed: true, inputDispatched: false };
    }
    if (beforeDispatch && !beforeDispatch()) return { ok: false, inputDispatched: false, fallbackAllowed: false };
    const token = crypto.randomUUID();
    const attribute = "data-gla-trusted-target";
    const previous = element.getAttribute(attribute);
    const guardedTypes = ["keydown", "keypress", "beforeinput", "keyup"];
    const countedTypes = ["keydown", "keypress", "beforeinput", "input", "keyup", "click", "change"];
    const counts = { trusted: 0, untrusted: 0, clicks: 0 };
    let focusChanged = false;
    const guard = (event) => {
      if (event.isTrusted && (event.target !== element || !element.isConnected)) {
        // Enter may open a modal/navigate on keyDown. Suppress its trailing
        // keyUp on the new control without treating a completed click as loss.
        if (!(action !== "fill" && event.type === "keyup" && counts.clicks > 0)) focusChanged = true;
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    const count = (event) => {
      if (event.target !== element && !element.contains(event.target)) return;
      counts[event.isTrusted ? "trusted" : "untrusted"] += 1;
      if (event.type === "click") counts.clicks += 1;
    };
    const request = { nonce, domain: domain(), token, action, ...parameters,
      ...(typeof activeConfig !== "undefined" && ["login", "registration"].includes(activeConfig?.mode)
        ? { workflow: activeConfig.mode } : {}),
      ...(typeof activeConfig !== "undefined" && activeConfig?.mode === "login" ? { loginInteraction: true, helperVersion: HELPER_VERSION, loginAttemptId: activeConfig.loginAttemptId } : {}) };
    element.setAttribute(attribute, token);
    guardedTypes.forEach((type) => document.addEventListener(type, guard, true));
    countedTypes.forEach((type) => document.addEventListener(type, count, true));
    try {
      const result = await sendRuntimeBounded("gla_chatgpt_trusted_input", request).then((response) =>
        response?.reason === "runtime_request_timeout"
          ? { ...response, inputDispatched: true, fallbackAllowed: false, reason: "trusted_input_timeout" }
          : response
      );
      const outcome = {
        ...result,
        observedEvents: { trusted: counts.trusted, untrusted: counts.untrusted, clicks: counts.clicks },
        ok: Boolean(result?.ok) && !focusChanged,
        reason: focusChanged ? "target_focus_changed" : result?.reason,
        // A lost runtime response can occur after navigation. Never turn it
        // into a second click or a DOM fallback with unknown side effects.
        inputDispatched: result?.inputDispatched !== false,
        fallbackAllowed: Boolean(result?.fallbackAllowed) && result?.inputDispatched === false && !focusChanged
      };
      const inputTelemetry = {
        action, mode: parameters.mode || "key", ok: outcome.ok,
        inputDispatched: outcome.inputDispatched, publicBootstrap: parameters.publicBootstrap === true,
        transport: outcome.fallbackAllowed ? "dom_fallback" : "browser",
        reason: outcome.reason || "", ...counts,
        elapsedMs: result?.elapsedMs, queueMs: result?.queueMs,
        attachMs: result?.attachMs, commandMs: result?.commandMs,
        waitMs: result?.waitMs, detachMs: result?.detachMs,
        leaseAcquireMs: result?.leaseAcquireMs, leaseValidateMs: result?.leaseValidateMs, leaseReleaseMs: result?.leaseReleaseMs,
        browserBuild: navigator.userAgent.match(/(?:Chrome|Chromium|Edg)\/[\d.]+/)?.[0] || ""
      };
      // Diagnostic-only: never await logging or let its response alter the
      // automation state. No input values, key text or target tokens are sent.
      try {
        console.info(`GLA_TRUSTED_INPUT_V1:${JSON.stringify(inputTelemetry)}`);
        chrome.runtime.sendMessage({
          type: "gla_chatgpt_extension_event", source: SOURCE,
          payload: { type: "input_telemetry", helperVersion: HELPER_VERSION, nonce, domain: domain(), inputTelemetry }
        }, () => { void chrome.runtime.lastError; });
      } catch { /* A closing document must not turn logging into a replay. */ }
      return outcome;
    } finally {
      request.value = "";
      guardedTypes.forEach((type) => document.removeEventListener(type, guard, true));
      countedTypes.forEach((type) => document.removeEventListener(type, count, true));
      if (element.getAttribute(attribute) === token) {
        if (previous === null) element.removeAttribute(attribute);
        else element.setAttribute(attribute, previous);
      }
    }
  }

  async function waitForCommittedInputValue(input, expected, fieldSettleDelayMs) {
    // React and similar controlled-input frameworks may synchronously restore
    // the rendered value from component state after an input event. Yield a
    // task before and after the settle interval so a stale DOM-only write is
    // observed as a failure instead of being submitted.
    await Promise.resolve();
    await sleep(0);
    if (input.isConnected === false || input.value !== expected) return false;
    await sleepRandomDelay(fieldSettleDelayMs);
    await Promise.resolve();
    return input.isConnected !== false && input.value === expected;
  }

  async function fillTrustedInput(input, expected, characterDelayMs, fieldSettleDelayMs, keyboard) {
    input.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
    input.focus({ preventScroll: true });
    const mode = keyboard ? "keyboard" : hasDelay(characterDelayMs) ? "characters" : "insert";
    const delays = mode === "insert" ? [0] : Array.from(expected, () => randomDelayMs(characterDelayMs));
    const result = await performTrustedInput(input, "fill", { value: expected, mode, delays });
    if (result.fallbackAllowed) return null;
    if (!result.ok || !input.isConnected || input.value !== expected) return false;
    // Let the browser commit change/blur instead of dispatching synthetic
    // notifications. Keep the original final focus and settle delay.
    input.blur?.();
    input.focus?.();
    return waitForCommittedInputValue(input, expected, fieldSettleDelayMs);
  }

  async function activateTrustedElement(element, action = "activate", holdMs = 0, metadata = {}) {
    const result = await performTrustedInput(element, action, { holdMs, ...metadata });
    if (result.fallbackAllowed) return null;
    // A sent activation is verified by the existing next-state wait, including
    // when navigation closes the response channel before keyUp/detach returns.
    return result.ok || result.inputDispatched;
  }

  function setNativeInputValue(input, value) {
    const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
    if (!descriptor?.set) return false;
    descriptor.set.call(input, value);
    return true;
  }

  function setNativeValue(input, value) {
    if (!setNativeInputValue(input, value)) return false;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  async function fillInput(input, value, options = {}) {
    if (!input || !rendered(input)) return false;
    const expected = String(value ?? "");
    if (!expected) return false;
    const characterDelayMs = options.characterDelayMs ?? 0;
    const fieldSettleDelayMs = options.fieldSettleDelayMs ?? 350;
    try {
      const trusted = await fillTrustedInput(input, expected, characterDelayMs, fieldSettleDelayMs, false);
      if (trusted !== null) return trusted;
      input.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
      input.focus({ preventScroll: true });
      if (hasDelay(characterDelayMs)) {
        if (!setNativeValue(input, "")) return false;
        let typed = "";
        for (const character of expected) {
          if (!input.isConnected || !rendered(input)) return false;
          typed += character;
          if (!setNativeValue(input, typed)) return false;
          await sleepRandomDelay(characterDelayMs);
        }
      } else if (!setNativeValue(input, expected)) {
        return false;
      }
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      input.blur?.();
      input.focus?.();
      return waitForCommittedInputValue(input, expected, fieldSettleDelayMs);
    } catch {
      return false;
    }
  }

  async function activateElement(element, metadata = {}) {
    if (!element) return false;
    if (element.disabled || element.getAttribute?.("aria-disabled") === "true") return false;
    if (!metadata.preserveScroll) {
      try {
        element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        element.scrollIntoView?.();
      }
    }
    if (!metadata.immediate) await sleep(100);
    try {
      element.focus?.({ preventScroll: true });
    } catch {
      element.focus?.();
    }
    if (element.disabled || element.getAttribute?.("aria-disabled") === "true") return false;
    try {
      // Only explicit DOM login callers use this path. Scrolling/focus update
      // layout synchronously; retain a fresh hit test without debugger input.
      if (metadata.immediate) {
        if (automationOwnershipLost || !element.isConnected || element.closest?.("[inert]") || !interactable(element)) return false;
        if (metadata.beforeDispatch && !metadata.beforeDispatch()) return false;
        element.click();
        return true;
      }
      const trusted = await activateTrustedElement(element, "activate", 0, metadata);
      if (trusted === false) return false;
      if (trusted === null) element.click?.();
      await sleep(750);
      return true;
    } catch {
      return false;
    }
  }

  async function activateLoginPointer(element, captureResult, publicBootstrap = false, beforeDispatch, preserveScroll = false) {
    if (!element || automationOwnershipLost || !element.isConnected
      || element.disabled || element.getAttribute?.("aria-disabled") === "true"
      || element.closest?.("[inert]")) return false;
    const dom = await sessionGet(SESSION_TRANSPORT_KEY) === "dom";
    if (beforeDispatch && !beforeDispatch()) {
      captureResult?.({ ok: false, inputDispatched: false });
      return false;
    }
    if (dom) return activateElement(element, { immediate: true, beforeDispatch, ...(preserveScroll ? { preserveScroll: true } : {}) });
    if (!interactable(element)) return false;
    const result = await performTrustedInput(element, "click", publicBootstrap ? { publicBootstrap: true } : {}, beforeDispatch);
    captureResult?.(result);
    // A navigation may close the response channel after mouse press. Observe
    // the resulting page; never turn an uncertain dispatch into another input.
    return result.ok === true || result.inputDispatched !== false;
  }

  function submitForInput(input) {
    const form = input?.closest?.("form");
    if (form) {
      if (input.matches?.('input[name="current-password"]') && location.hostname === "auth.openai.com"
        && location.pathname === "/log-in/password") {
        const validation = [...form.querySelectorAll('button[type="submit"][name="intent"][value="validate"]')].filter(rendered);
        if (validation.length) return validation.length === 1 ? validation[0] : null;
      }
      for (const selector of SELECTORS.submit) {
        const items = form.querySelectorAll(selector);
        for (const item of items) {
          if (rendered(item)) return item;
        }
      }
      const formContinue = buttonByText(/^Continue$/i, form);
      if (formContinue) return formContinue;
    }
    return firstVisible(SELECTORS.submit) || buttonByText(/^Continue$/i);
  }

  function loginSubmitCandidates(input) {
    const form = input?.closest?.("form");
    if (!form) return [];
    const candidates = [...form.querySelectorAll('button[type="submit"],input[type="submit"],button:not([type])')]
      .filter(element => rendered(element) && !element.disabled
        && element.getAttribute("aria-disabled") !== "true" && !element.closest("[inert]"));
    if (input.matches?.('input[name="current-password"]') && location.hostname === "auth.openai.com"
      && location.pathname === "/log-in/password") {
      const validation = candidates.filter(element => element.matches('button[type="submit"][name="intent"][value="validate"]'));
      if (validation.length) return validation;
    }
    return candidates;
  }

  async function dispatchEnter(input) {
    if (!input) return false;
    input.focus();
    const trusted = await activateTrustedElement(input, "enter");
    if (trusted !== null) return trusted;
    const base = {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: "Enter",
      code: "Enter",
      keyCode: 13,
      which: 13
    };
    input.dispatchEvent(new KeyboardEvent("keydown", base));
    input.dispatchEvent(new KeyboardEvent("keypress", base));
    input.dispatchEvent(new KeyboardEvent("keyup", base));
    return true;
  }

  async function requestSubmit(input, submit) {
    const form = input?.closest?.("form") || submit?.closest?.("form");
    if (!form) return false;
    try {
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit(submit instanceof HTMLButtonElement || submit instanceof HTMLInputElement ? submit : undefined);
        await sleep(750);
        return true;
      }
    } catch {
      // Fall back to regular submit below.
    }
    try {
      form.dispatchEvent(new SubmitEvent("submit", {
        bubbles: true,
        cancelable: true,
        submitter: submit instanceof HTMLElement ? submit : null
      }));
      await sleep(750);
      return true;
    } catch {
      return false;
    }
  }

  async function submitCurrentStep(input, step, loginPointer = false, operationId = "") {
    const submit = submitForInput(input);
    if (loginPointer && await sessionGet(SESSION_TRANSPORT_KEY) === "dom") {
      const actionable = loginSubmitCandidates(input).filter(interactable);
      if (!submit || actionable.length !== 1 || actionable[0] !== submit) return false;
      // A DOM dispatch has no ambiguous response to replay. The next-state
      // observer verifies progress; do not fall through to form/key retries.
      return activateElement(submit, { immediate: true });
    }
    if (loginPointer && await sessionGet(SESSION_TRANSPORT_KEY) !== "dom") {
      const form = input?.closest?.("form");
      if (!form || !submit || !form.contains(submit)) return false;
      const actionable = loginSubmitCandidates(input).filter(interactable);
      if (actionable.length !== 1 || actionable[0] !== submit) return false;
      return activateLoginPointer(submit);
    }
    if (submit && await activateElement(submit, operationId ? { operationId } : {})) {
      updateMarker({ reason: `submit_click_dispatched_${step}` });
      return true;
    }
    if (await requestSubmit(input, submit)) {
      updateMarker({ reason: `submit_form_dispatched_${step}` });
      return true;
    }
    if (await dispatchEnter(input)) {
      updateMarker({ reason: `submit_enter_dispatched_${step}` });
      return true;
    }
    return false;
  }

  function loginEntryCandidates() {
    const candidates = new Set([
      ...renderedMatches(SELECTORS.loggedOutHome),
      ...renderedControlsByText(LOGIN_ENTRY_TEXT, "button,[role=\"button\"]")
    ]);
    return [...candidates].filter((button) => !button.disabled
      && button.getAttribute?.("aria-disabled") !== "true"
      && !button.closest?.("[inert]"));
  }

  function loginButton() {
    if (loginCookieConsentDialogs().length || loginHasUnknownBlockingDialog()) return null;
    const candidates = loginEntryCandidates();
    // The current Thai mobile page keeps an inert sidebar copy alongside the
    // real header button. Never resolve that duplicate by document order.
    const header = candidates.filter((button) => button.closest("header,[role=\"banner\"]") && interactable(button));
    if (header.length) return header.length === 1 ? header[0] : null;
    const actionable = candidates.filter(interactable);
    if (actionable.length) return actionable.length === 1 ? actionable[0] : null;
    // Retain the observed old-layout heading-overlap fallback, but only for
    // its exact app control, never an off-canvas or inert sidebar control.
    const legacyApp = candidates.filter((button) => visible(button)
      && button.matches("button.wm-app-loginButton,[data-testid=\"login-button\"]"));
    return legacyApp.length === 1 ? legacyApp[0] : null;
  }

  function recoverHiddenCookieConsent() {
    // ChatGPT's mobile cookie dialog can be CSS-hidden while still :modal.
    // Reveal only that known consent UI; never close or bypass another modal.
    if (location.hostname !== "chatgpt.com") return false;
    const dialogs = [...document.querySelectorAll("dialog[data-cookie-consent]:modal")];
    if (dialogs.length !== 1) return false;
    const dialog = dialogs[0];
    if (getComputedStyle(dialog).visibility !== "hidden") return false;
    const reject = [...dialog.querySelectorAll("button")].filter((button) =>
      !button.disabled && LOGIN_COOKIE_REJECT.test(button.textContent.trim())
    );
    if (reject.length !== 1) return false;
    const overrides = { visibility: "visible", "max-height": "calc(100dvh - 8px)", overflow: "auto" };
    const original = Object.keys(overrides).map((name) => [
      name, dialog.style.getPropertyValue(name), dialog.style.getPropertyPriority(name)
    ]);
    for (const [name, value] of Object.entries(overrides)) dialog.style.setProperty(name, value, "important");
    const applied = Object.fromEntries(Object.keys(overrides).map((name) => [name, dialog.style.getPropertyValue(name)]));
    const observer = new MutationObserver(() => {
      if (dialog.isConnected && dialog.matches(":modal")) return;
      observer.disconnect();
      for (const [name, value, priority] of original) {
        if (dialog.style.getPropertyValue(name) !== applied[name]) continue;
        if (value) dialog.style.setProperty(name, value, priority);
        else dialog.style.removeProperty(name);
      }
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["open"], childList: true, subtree: true });
    return true;
  }

  function loginCookieConsentDialogs() {
    const legacy = [...document.querySelectorAll("dialog[data-cookie-consent]:modal")];
    // The observed desktop banner is an ARIA dialog rather than the old
    // data-cookie-consent native modal. Match its exact visible consent copy
    // and both choices; unrelated auth/security dialogs remain blockers.
    const banners = [...document.querySelectorAll('dialog[open],[role="dialog"]')].filter(dialog => {
      if (!rendered(dialog) || dialog.closest("[inert]") || dialog.getAttribute("aria-hidden") === "true") return false;
      if (dialog.querySelector('input,select,textarea,iframe,[contenteditable="true"],dialog,[role="dialog"]')) return false;
      const heading = [...dialog.querySelectorAll('h1,h2,h3,[role="heading"],strong,p,span,div')]
        .some(element => rendered(element) && /^(?:We use cookies|เราใช้คุกกี้|Chúng tôi sử dụng cookie)$/iu.test(elementText(element)));
      if (!heading) return false;
      const reject = renderedControlsByText(LOGIN_COOKIE_REJECT, 'button,[role="button"]', dialog);
      const accept = renderedControlsByText(/^(?:Accept all|ยอมรับทั้งหมด|Chấp nhận tất cả)$/iu, 'button,[role="button"]', dialog);
      return reject.length === 1 && accept.length === 1;
    });
    return [...new Set([...legacy, ...banners])];
  }

  function loginConsentContainerActive(dialog) {
    return dialog.isConnected && (dialog.matches(":modal")
      || (rendered(dialog) && dialog.getAttribute("aria-hidden") !== "true"
        && (dialog.tagName !== "DIALOG" || dialog.hasAttribute("open"))));
  }

  function loginHasUnknownBlockingDialog() {
    const known = new Set(loginCookieConsentDialogs());
    const blocking = [
      ...document.querySelectorAll("dialog:modal"),
      ...[...document.querySelectorAll("[role=\"dialog\"][aria-modal=\"true\"]")].filter(rendered)
    ];
    return blocking.some((dialog) => !known.has(dialog));
  }

  function loginCookieRejectControl() {
    if (loginHasUnknownBlockingDialog()) return null;
    const dialogs = loginCookieConsentDialogs();
    if (dialogs.length !== 1) return null;
    const matches = renderedControlsByText(
      LOGIN_COOKIE_REJECT,
      "button,[role=\"button\"]",
      dialogs[0]
    ).filter((button) => !button.disabled && button.getAttribute?.("aria-disabled") !== "true"
      && !button.closest?.("[inert]"));
    return matches.length === 1 ? matches[0] : null;
  }

  function canAttemptLoginCookieRecovery(recovery) {
    return !recovery || (Number(recovery.attempts) || 0) < LOGIN_COOKIE_BOOTSTRAP_MAX_ATTEMPTS;
  }

  function consumeLoginCookieRecoveryAttempt(recovery) {
    if (!recovery) return true;
    if (!canAttemptLoginCookieRecovery(recovery)) return false;
    recovery.attempts = (Number(recovery.attempts) || 0) + 1;
    return true;
  }

  function prepareLoginCookieReject(dialog) {
    const reject = loginCookieRejectControl();
    if (!reject || !dialog.contains(reject)) return null;
    if (!interactable(reject)) {
      reject.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    }
    const fresh = loginCookieRejectControl();
    return fresh === reject && dialog.isConnected && dialog.contains(reject)
      && interactable(reject) && !loginHasUnknownBlockingDialog() ? reject : null;
  }

  async function dismissLoginCookieConsent(config, recovery) {
    // This path is reachable only from an accepted login job. Normal browser
    // tabs must retain their own consent choice without automation action.
    if (!config?.nonce || config.mode !== "login" || automationOwnershipLost
      || !Number.isFinite(config.loginExpiresAt) || Date.now() >= config.loginExpiresAt
      || loginHasUnknownBlockingDialog()) return false;
    if (["manual_action_required", "invalid_credentials", "invalid_totp"].includes(detectState())) return false;
    if (loginCookieConsentDialogs().length !== 1 || !canAttemptLoginCookieRecovery(recovery)) return false;
    const dialog = loginCookieConsentDialogs()[0];
    if (recovery?.attemptedDialogs?.has(dialog)) return false;
    if (recoverHiddenCookieConsent()) {
      updateMarker({ reason: "small_window_cookie_dialog_revealed" });
    }
    const reject = prepareLoginCookieReject(dialog);
    if (!reject || loginCookieConsentDialogs().length !== 1 || loginCookieConsentDialogs()[0] !== dialog) return false;
    if (!consumeLoginCookieRecoveryAttempt(recovery)) return false;
    if (recovery) {
      recovery.attemptedDialogs ||= new WeakSet();
      recovery.attemptedDialogs.add(dialog);
      recovery.pendingDialog = dialog;
    }
    updateMarker({ state: "chatgpt_logged_out_home", reason: "cookie_consent_rejecting" });
    let evidence;
    const dismissed = await activateLoginPointer(reject, result => { evidence = result; }, location.hostname === "chatgpt.com");
    if (evidence?.inputDispatched === false && recovery) {
      recovery.attemptedDialogs.delete(dialog);
      if (recovery.pendingDialog === dialog) recovery.pendingDialog = null;
      // Only a proven pre-dispatch failure releases this container; retain
      // the consumed budget and observe a fresh target before another attempt.
    }
    const rect = reject.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    const hitEnum = hit === reject || reject.contains(hit) ? "target" : dialog.contains(hit) ? "inside_cookie" : "outside_cookie";
    const reason = ["target_occluded", "target_offscreen", "target_changed", "target_focus_changed"].includes(evidence?.reason) ? evidence.reason : evidence?.ok === true ? "ok" : "other";
    await sendState(config, "unknown", `cookie_reject:dispatch=${evidence?.inputDispatched === true ? 1 : evidence?.inputDispatched === false ? 0 : "unknown"};hit=${hitEnum};x=${Math.round(x)};y=${Math.round(y)};vw=${innerWidth};vh=${innerHeight};reason=${reason}`);
    if (dismissed) {
      // Labels can disappear before the overlay during a React transition.
      const deadline = Date.now() + 2000;
      while (loginConsentContainerActive(dialog) && Date.now() < deadline && !automationOwnershipLost) await sleep(50);
      const closed = !loginConsentContainerActive(dialog) && !loginHasUnknownBlockingDialog();
      await sendState(config, "unknown", closed ? "cookie_consent_rejected" : "cookie_consent_reject_dispatched");
    }
    return dismissed && !loginConsentContainerActive(dialog) && !loginHasUnknownBlockingDialog();
  }

  async function revealResponsiveAuthenticatedSidebar(config, recovery) {
    if (!config?.nonce
      || config.mode !== "login"
      || (Number.isFinite(config.loginExpiresAt) && Date.now() >= config.loginExpiresAt)
      || recovery?.responsiveSidebarAttempted
      || location.hostname !== "chatgpt.com"
      || detectState() !== "unknown"
      || hasLoginFormRendered()
      || loginHasUnknownBlockingDialog()
      || hasRendered(SELECTORS.loggedInNegative)
      || !hasRendered(SELECTORS.loggedInComposerControl)) return false;
    const toggle = singleRenderedBySelector(['button[data-testid="open-sidebar-button"]', 'button[aria-label="Show sidebar"]']);
    if (!toggle) return false;
    recovery.responsiveSidebarAttempted = true;
    updateMarker({ state: "chatgpt_sidebar_revealing", reason: "responsive_authenticated_shell" });
    const opened = await activateLoginPointer(toggle);
    if (opened) await sendState(config, "unknown", "responsive_sidebar_revealed");
    return opened;
  }

  async function observeLoginBootstrapState(config, recovery) {
    let initialState = detectState();
    await diagnoseLoginStall(config, recovery, initialState);
    if (config?.nonce && config.mode === "login" && recovery) {
      const surfaces = [...document.querySelectorAll('dialog[data-cookie-consent],[role="dialog"][aria-modal="true"]')]
        .filter(surface => surface.hasAttribute("data-cookie-consent")
          || [...surface.querySelectorAll('h1,h2,h3,[role="heading"]')].some(heading => /^(?:We use cookies|เราใช้คุกกี้|Chúng tôi sử dụng cookie)$/iu.test(elementText(heading))));
      if (surfaces.length === 1) {
        const surface = surfaces[0];
        const signature = `cookie_surface:known=${+loginCookieConsentDialogs().includes(surface)};open=${+surface.hasAttribute("open")};modal=${+surface.matches(":modal")};rendered=${+rendered(surface)};fields=${surface.querySelectorAll('input:not([type="hidden"]),select,textarea,iframe').length};reject=${renderedControlsByText(LOGIN_COOKIE_REJECT,'button,[role="button"]',surface).length}`;
        if (recovery.cookieSurfaceDiagnostic !== signature) {
          recovery.cookieSurfaceDiagnostic = signature;
          await sendState(config, "unknown", signature);
        }
      }
    }
    if (recovery?.pendingDialog) {
      if (loginConsentContainerActive(recovery.pendingDialog)
        && !["manual_action_required", "invalid_credentials", "invalid_totp"].includes(initialState)) return "unknown";
      if (!loginConsentContainerActive(recovery.pendingDialog)) recovery.pendingDialog = null;
    }
    if (config?.mode === "login" && loginHasUnknownBlockingDialog()
      && ["unknown", "logged_out_home", "proxy_or_page_slow"].includes(initialState)) {
      // A modal can leave the public Login control rendered but unreachable.
      // Observe its transition rather than re-entering the missing-CTA loop.
      return "unknown";
    }
    if (initialState === "unknown" && await revealResponsiveAuthenticatedSidebar(config, recovery)) {
      initialState = detectState();
    }
    // A rendered login field can remain underneath the consent modal. Resolve
    // known consent before exposing any login step to its input worker.
    if (!config?.nonce
      || initialState === "manual_action_required"
      || initialState === "invalid_credentials"
      || initialState === "invalid_totp"
      || loginCookieConsentDialogs().length === 0) {
      return initialState;
    }
    await dismissLoginCookieConsent(config, recovery);
    // Never expose a Login CTA that is still behind an active native modal.
    if (loginCookieConsentDialogs().length > 0
      || (recovery?.pendingDialog && loginConsentContainerActive(recovery.pendingDialog))) return "unknown";
    return detectState();
  }

  async function diagnoseLoginWorkerVersion(config, recovery, state) {
    if (recovery.workerVersionSent) return;
    recovery.workerVersionSent = true;
    const worker = await sendRuntime("gla_chatgpt_ping", {});
    const inputBuild = !worker?.ok ? "ping_failed" : !worker.trustedInputBuild ? "missing"
      : worker.trustedInputBuild === "20261117-signup-reliability" ? "current" : "legacy";
    await sendState(config, state, `login_worker:build=${worker?.workerBuild === "20261008-login-pointer" ? "current" : "unknown"};input=${inputBuild};pointer=${worker?.pointerSupported === true ? 1 : 0};focus=${worker?.clickFocus === true ? 1 : 0}`);
  }

  function loginDiagnosticStartupHashAllowed(config) {
    if (!location.hash) return true;
    try {
      const params = new URLSearchParams(location.hash.slice(1));
      const keys = [...params.keys()];
      if (keys.some(key => !["gla_job", "gla_port", "gla_transport"].includes(key))
        || new Set(keys).size !== keys.length || !params.has("gla_job") || !params.has("gla_port")) return false;
      if (params.get("gla_job") !== config.nonce || params.get("gla_port") !== String(config.port)
        || !Number.isInteger(Number(config.port)) || Number(config.port) < 1 || Number(config.port) > 65535) return false;
      const transport = params.get("gla_transport");
      return transport === null || (["dom", "browser"].includes(transport) && transport === (config.transport === "dom" ? "dom" : "browser"));
    } catch { return false; }
  }

  async function diagnoseLoginDocument(config, recovery, state) {
    if (!recovery || recovery.documentDiagnosticSent || config?.mode !== "login" || !config.nonce
      || automationOwnershipLost || loginTransitionTimeout(config, 8000) <= 0
      || !["unknown", "proxy_or_page_slow", "password_step", "logged_out_home"].includes(state)) return;
    const nonce = config.nonce, originalDocument = document;
    recovery.documentDiagnosticSent = true;
    if (!(await authorizeUntilStoppedAction(config)) || automationOwnershipLost || config.nonce !== nonce
      || document !== originalDocument || loginTransitionTimeout(config, 8000) <= 0) return;
    const origin = location.protocol === "https:" && location.hostname === "chatgpt.com" ? "chatgpt"
      : location.protocol === "https:" && location.hostname === "auth.openai.com" ? "auth" : "other";
    const ready = ["loading", "interactive", "complete"].includes(document.readyState) ? document.readyState : "unknown";
    const count = selector => Math.min(99, document.querySelectorAll(selector).length);
    const authInputs = [...new Set(renderedMatches([...SELECTORS.emailInput, ...SELECTORS.passwordInput, ...SELECTORS.totpInput]))];
    await sendState(config, state, `login_document:origin=${origin};ready=${ready};bodyChildren=${Math.min(99, document.body?.children?.length || 0)};forms=${count("form")};authInputs=${Math.min(99, authInputs.length)};scripts=${count("script")};iframes=${count("iframe")};dialogs=${count('[role="dialog"],dialog')}`);
  }

  function loginTopologyDiagnosticAllowed(config, nonce, originalDocument) {
    return config?.mode === "login" && Boolean(nonce) && config.nonce === nonce
      && document === originalDocument && !automationOwnershipLost
      && loginTransitionTimeout(config, 8000) > 0
      && location.protocol === "https:" && location.hostname === "chatgpt.com"
      && (location.pathname === "/" || location.pathname === "") && loginDiagnosticStartupHashAllowed(config)
      && detectState() === "unknown" && !hasRendered(SELECTORS.loggedInProfileControl)
      && !hasLoginFormRendered() && !loginHasUnknownBlockingDialog()
      && !document.querySelector('input[type="password"],input[autocomplete="username"],input[autocomplete="one-time-code"],iframe[src*="stripe.com"],input[autocomplete^="cc-"],input[name="cardnumber"]');
  }

  async function diagnoseLoginControlCandidates(config, recovery, state) {
    if (!recovery || recovery.controlCandidatesDiagnosticSent || state !== "unknown") return;
    const nonce = config?.nonce, originalDocument = document;
    if (!loginTopologyDiagnosticAllowed(config, nonce, originalDocument)) return;
    recovery.controlCandidatesDiagnosticSent = true;
    const labels = ["Open profile menu", "Open account menu", "Account menu", "User menu", "Profile", "Your profile", "Account", "Settings", "Open menu"];
    const candidates = [];
    for (const control of document.querySelectorAll('button,[role="button"]')) {
      if (!rendered(control)) continue;
      const label = labels.indexOf(control.getAttribute("aria-label")) + 1;
      const tokens = [...control.classList].filter(token => {
        const match = /^wm-(?:app|sidebar|header)-(?:profile|account|user|avatar|menu)([A-Za-z-]{0,32})$/.exec(token);
        return match && !/(?:^|-)[a-f]{6,}(?:-|$)/i.test(match[1]);
      });
      if (!label && !tokens.length) continue;
      const roleValue = control.getAttribute("role");
      const role = ["button", "menuitem"].includes(roleValue) ? roleValue : "none";
      const popupValue = control.getAttribute("aria-haspopup");
      const popup = ["menu", "dialog", "true", "false"].includes(popupValue) ? popupValue : "none";
      const selected = [];
      for (const token of tokens) {
        if (selected.length === 2 || [...selected, token].join(",").length > 80) break;
        selected.push(token);
      }
      candidates.push({ label, role, popup, classes: selected.join(",") || "none", truncated: selected.length < tokens.length });
      if (candidates.length === 9) break;
    }
    if (!candidates.length) {
      await sendState(config, state, "login_control_candidates:count=0");
      return;
    }
    for (let index = 0; index < Math.min(8, candidates.length); index++) {
      if (!loginTopologyDiagnosticAllowed(config, nonce, originalDocument)) return;
      const candidate = candidates[index];
      const truncated = candidate.truncated || (index === 7 && candidates.length > 8);
      // Label indices are the fixed enum above; class values are public semantic tokens only.
      await sendState(config, state, `login_control_candidates:i=${index + 1};l=${candidate.label};r=${candidate.role};p=${candidate.popup};c=${candidate.classes};tr=${+truncated}`);
    }
  }

  async function diagnoseResponsiveLoginControls(config, recovery, state) {
    if (!recovery || recovery.responsiveControlsDiagnosticSent || state !== "unknown"
      || !loginTopologyDiagnosticAllowed(config, config?.nonce, document)) return;
    recovery.responsiveControlsDiagnosticSent = true;
    const allowedWords = new Set(["open", "close", "toggle", "show", "hide", "profile", "account", "user", "your", "my", "menu", "sidebar", "side", "bar", "settings", "chatgpt", "chat", "new", "temporary", "model", "choose", "select", "search", "history", "help", "more", "options", "upgrade", "plan", "plus", "free", "voice", "start", "stop", "dictation", "microphone", "attach", "files", "tools", "add", "send", "prompt", "conversation", "navigation", "mobile", "go", "back"]);
    const safeLabel = value => {
      if (!value) return "none";
      const words = value.toLowerCase().trim().split(/\s+/);
      return words.length <= 7 && words.every(word => allowedWords.has(word)) ? words.join("_") : "redacted";
    };
    const controls = [...document.querySelectorAll('button,[role="button"],[aria-haspopup]')].filter(rendered).slice(0, 12);
    for (const [index, control] of controls.entries()) {
      const popup = control.getAttribute("aria-haspopup");
      const role = control.getAttribute("role");
      const tag = ["BUTTON", "DIV", "A", "SPAN"].includes(control.tagName) ? control.tagName.toLowerCase() : "other";
      const classes = [...control.classList].filter(token => /^wm-(?:app|sidebar|header|mobile)-(?:profile|account|user|avatar|menu|settings)[A-Za-z-]{0,24}$/.test(token)).slice(0, 2).join(",") || "none";
      await sendState(config, state, `login_responsive:i=${index};tag=${tag};a=${safeLabel(control.getAttribute("aria-label"))};t=${safeLabel(control.getAttribute("title"))};p=${["menu", "dialog", "true", "false"].includes(popup) ? popup : "none"};r=${["button", "menuitem"].includes(role) ? role : "none"};c=${classes}`);
    }
  }

  async function diagnoseLoginTopology(config, recovery, state) {
    if (!recovery || recovery.topologyDiagnosticSent || state !== "unknown") return;
    const nonce = config?.nonce, originalDocument = document;
    if (!loginTopologyDiagnosticAllowed(config, nonce, originalDocument)) return;
    recovery.topologyDiagnosticSent = true;
    if (!(await authorizeUntilStoppedAction(config)) || !loginTopologyDiagnosticAllowed(config, nonce, originalDocument)) return;
    const count = items => Math.min(99, items.length);
    const ready = ["loading", "interactive", "complete"].includes(document.readyState) ? document.readyState : "unknown";
    const buttons = [...document.querySelectorAll("button")];
    const anchors = [...document.querySelectorAll("a")];
    const loginButtons = buttons.filter(e => LOGIN_ENTRY_TEXT.test(elementText(e)));
    const loginAnchors = anchors.filter(e => LOGIN_ENTRY_TEXT.test(elementText(e)));
    const profiles = [...document.querySelectorAll(SELECTORS.loggedInProfileControl.join(","))];
    const sidebars = [...document.querySelectorAll('button[data-testid="open-sidebar-button"]')];
    // Fixed IDs only: never emit DOM text, attributes, URLs or session values.
    const fixedIds = ["accounts-profile-button", "open-sidebar-button", "login-button", "signup-button"]
      .filter(id => document.querySelector(`[data-testid="${id}"]`));
    await sendState(config, state, `login_topology:ready=${ready};buttons=${count(buttons.filter(rendered))};headers=${count([...document.querySelectorAll("header,[role=banner]")].filter(rendered))};loginButtons=${count(loginButtons)};loginButtonsRendered=${count(loginButtons.filter(rendered))};loginAnchors=${count(loginAnchors)};loginAnchorsRendered=${count(loginAnchors.filter(rendered))};profiles=${count(profiles)};profilesRendered=${count(profiles.filter(rendered))};sidebars=${count(sidebars)};sidebarsRendered=${count(sidebars.filter(rendered))};ids=${fixedIds.join(",") || "none"}`);
    await diagnoseLoginControlCandidates(config, recovery, state);
    await diagnoseResponsiveLoginControls(config, recovery, state);
  }

  async function diagnoseLoginStall(config, recovery, state) {
    if (!config?.nonce || !recovery) return;
    recovery.observationStartedAt ??= Date.now();
    const elapsed = Date.now() - recovery.observationStartedAt;
    if (elapsed >= 30000 && config.mode === "login") await diagnoseLoginDocument(config, recovery, state);
    if (recovery.stallDiagnosticsSent || elapsed < 30000
      || !["unknown", "logged_out_home", "proxy_or_page_slow"].includes(state)) return;
    recovery.stallDiagnosticsSent = true;
    await diagnoseLoginWorkerVersion(config, recovery, state);
    const boundedCount = (items) => Math.min(9, items.length);
    const entries = loginEntryCandidates();
    const phase = await sessionGet(SESSION_PHASE_KEY);
    const safePhase = ["email_step", "email_submitted", "password_step", "password_submitted", "totp_step", "totp_submitted"].includes(phase) ? phase : "none";
    const profile = hasRendered(SELECTORS.loggedInProfileControl);
    const composer = hasRendered(SELECTORS.loggedInComposerControl);
    const form = hasLoginFormRendered();
    const payment = Boolean(document.querySelector('iframe[src*="stripe.com"],input[autocomplete="cc-number"],input[name="cardnumber"]'));
    const fields = `r=${+(location.hostname === "chatgpt.com")};p=${+profile};c=${+composer};f=${+form};m=${+payment};e=${boundedCount(entries)};a=${boundedCount(entries.filter(interactable))};h=${boundedCount(entries.filter(e => e.closest("header,[role=banner]")))};co=${boundedCount(loginCookieConsentDialogs())};u=${+loginHasUnknownBlockingDialog()};si=${boundedCount(renderedMatches(['button[data-testid="open-sidebar-button"]']))};vis=${+(document.visibilityState === "visible")};age=${Math.min(9, Math.floor(elapsed / 30000))};ph=${safePhase}`;
    await sendState(config, state, `login_stall:${fields}`);
    const profilesTotal = document.querySelectorAll(SELECTORS.loggedInProfileControl.join(",")).length;
    const sidebarTotal = document.querySelectorAll('button[data-testid="open-sidebar-button"]').length;
    const sidebarAria = [...document.querySelectorAll("button,[role=button]")].filter(e => /^(Open sidebar|Toggle sidebar|Open menu|Mở thanh bên|เปิดแถบด้านข้าง)$/iu.test(e.getAttribute("aria-label") || ""));
    const testIds = [...document.querySelectorAll("button[data-testid],a[data-testid]")].map(e => e.getAttribute("data-testid"))
      .filter(id => /^[a-z-]{1,48}$/.test(id || "") && /sidebar|profile|account|user-menu|login|signup|menu/.test(id)).slice(0, 8);
    await sendState(config, state, `login_controls:pt=${Math.min(9,profilesTotal)};st=${Math.min(9,sidebarTotal)};sa=${boundedCount(sidebarAria)};sar=${boundedCount(sidebarAria.filter(rendered))};ids=${[...new Set(testIds)].join(",") || "none"}`);
    if (config.mode === "login") await diagnoseLoginTopology(config, recovery, state);
    // Capture only a signed-out home or blank shell; no auth/payment forms,
    // authenticated account control or private conversation route.
    if (location.hostname === "chatgpt.com" && !profile && !form && !payment
      && (location.pathname === "/" || location.pathname === "")
      && (state === "logged_out_home" || !composer)) {
      const capture = await captureClaimScreenshot(config, state, "login_stall_public_shell");
      const reason = ["gpm4_dom_transport", "public_shell_route_rejected", "public_shell_private_state", "public_shell_unverified", "public_shell_changed", "debugger_attach_failed", "debugger_unavailable", "trusted_input_failed", "tab_not_owner", "trusted_nonce_rejected"].includes(capture?.reason) ? capture.reason : "unknown";
      if (!capture?.ok) await sendState(config, state, `login_stall_capture_failed:${reason}`);
    }
  }

  function loginStateWaitOptions(config, recovery, options = {}) {
    return {
      ...options,
      beforeObserve: () => observeLoginBootstrapState(config, recovery)
    };
  }

  function exactThaiFreeOfferButton() {
    const matches = renderedControlsByText(/^ข้อเสนอฟรี$/u, "button");
    return matches.length === 1 ? matches[0] : null;
  }

  function autoCreateHeaderPlanControl() {
    const styledControls = [...document.querySelectorAll('button[class*="text-text-header-upgrade"]')]
      .filter(button => rendered(button) && !button.closest?.("[inert]"));
    const giftControls = [...document.querySelectorAll("button")].filter(button =>
      rendered(button) && !button.closest?.("[inert]")
        && [...button.querySelectorAll?.("svg use[href]") || []].some(use =>
          /(?:^|[#/_-])gift(?:$|[#/_-])/i.test(use.getAttribute("href") || "")));
    const localized = renderedControlsByText(
      /(?:ข้อเสนอฟรี|เปลี่ยนแพ็กเกจ|\bfree\b|\bupgrade\b|nâng cấp)/iu,
      "button"
    );
    const matches = [...new Set([...styledControls, ...giftControls, ...localized])].filter(button =>
      !button.disabled && button.getAttribute?.("aria-disabled") !== "true");
    return matches.length === 1 ? matches[0] : null;
  }

  function autoCreateEligiblePlanControl() {
    const control = autoCreateHeaderPlanControl();
    if (!control) return null;
    const label = elementText(control);
    if (!label.trim()) return null;
    return /(?:เปลี่ยนแพ็กเกจ|อัปเกรด|\bupgrade\b|nâng cấp)/iu.test(label) ? null : control;
  }

  function autoCreateUpgradePlanControl() {
    const control = autoCreateHeaderPlanControl();
    if (!control || hasContextualPaymentSurface() || loginHasUnknownBlockingDialog()) return null;
    return /(?:เปลี่ยนแพ็กเกจ|อัปเกรด|\bupgrade\b|nâng cấp)/iu.test(elementText(control)) ? control : null;
  }

  function exactThaiMemoryNuxDialog(dialogs) {
    const dialog = thaiMemoryCandidate(dialogs);
    if (!dialog || dialog.closest?.('[inert],[aria-hidden="true"]') || dialog.getAttribute("data-state") !== "open") return null;
    if (dialog.querySelector('input,select,textarea,iframe,[contenteditable="true"],[role="dialog"]')) return null;
    const headings = thaiMemoryHeadings(dialog);
    const faqLinks = [...dialog.querySelectorAll("a[href]")].filter(link => {
      const href = link.getAttribute("href") || "";
      return /^https:\/\/help\.openai\.com\/en\/articles\/8590148-memory-faq(?:#|$)/i.test(href);
    });
    const settings = renderedControlsByText(/^การตั้งค่า$/u, "button", dialog)
      .filter(button => !button.disabled && button.getAttribute?.("aria-disabled") !== "true");
    const accepts = renderedControlsByText(/^เข้าใจแล้ว$/u, 'button[type="submit"]', dialog)
      .filter(button => !button.closest?.("[inert]"));
    if (headings.length !== 1 || faqLinks.length !== 1 || settings.length !== 1 || accepts.length !== 1) return null;
    const form = accepts[0].closest?.("form");
    if (!form || !dialog.contains(form)
      || ![headings[0], settings[0], accepts[0], faqLinks[0]].every(node => form.contains(node))
      || accepts[0].form !== form || form.hasAttribute("action") || accepts[0].hasAttribute("formaction")) return null;
    return dialog;
  }

  function thaiMemoryModals() {
    return [...new Set([
      ...document.querySelectorAll('[role="dialog"][aria-modal="true"]'),
      ...document.querySelectorAll('dialog:modal, [role="alertdialog"][aria-modal="true"]')
    ])].filter(rendered);
  }

  // A matching heading only permits waiting for the rest of the form to render.
  // Reload requires the full identity check above, even for a disabled submit.
  function thaiMemoryCandidate(dialogs) {
    return dialogs.length === 1 && resemblesThaiMemory(dialogs[0]) ? dialogs[0] : null;
  }

  function resemblesThaiMemory(dialog) {
    return dialog.getAttribute("role") === "dialog" && dialog.getAttribute("aria-modal") === "true"
      && thaiMemoryHeadings(dialog).length === 1;
  }

  function thaiMemoryHeadings(dialog) {
    return [...dialog.querySelectorAll('h1,h2,h3,[role="heading"]')].filter(element =>
      rendered(element) && /^คำตอบที่ตรงใจและเฉพาะคุณมากขึ้น$/u.test(elementText(element)));
  }

  function thaiMemoryOverlays(dialog) {
    const overlays = [];
    for (const child of [dialog, dialog.parentElement]) {
      for (const sibling of child?.parentElement?.children ?? []) {
        if (sibling !== child && sibling.getAttribute("aria-hidden") === "true"
          && sibling.getAttribute("data-state") === "open" && rendered(sibling)) overlays.push(sibling);
      }
    }
    return overlays;
  }

  function thaiMemoryLayerActive(node) {
    return node?.isConnected && rendered(node)
      && (node.getAttribute("data-state") !== "closed" || getComputedStyle(node).pointerEvents !== "none");
  }

  // The document guard covers concurrent observers. Only the bounded counter
  // survives a same-tab reload. Never persist the raw login nonce in page storage.
  let memoryNuxReloadPending = false;
  const MEMORY_NUX_RELOAD_LIMIT = 3;
  const MEMORY_NUX_CLEAR_MS = 1500;

  function reloadMemoryNux(config) {
    if (memoryNuxReloadPending) return "memory_nux_reloading";
    if (!config.loginTotpMarker) return "manual_action_required";
    try {
      const key = "gla_memory_nux_reload_v1";
      const storage = window.sessionStorage;
      const raw = storage.getItem(key);
      let count = 0;
      if (raw !== null) {
        const previous = JSON.parse(raw);
        if (!previous?.job || typeof previous.job !== "string"
          || !Number.isInteger(previous.count) || previous.count < 1) return "manual_action_required";
        if (previous.job === config.loginTotpMarker) count = previous.count;
      }
      if (count >= MEMORY_NUX_RELOAD_LIMIT) {
        lastManualActionReason = "memory_nux_reload_limit";
        return "manual_action_required";
      }
      const next = JSON.stringify({ job: config.loginTotpMarker, count: count + 1 });
      storage.setItem(key, next);
      if (storage.getItem(key) !== next) return "manual_action_required";
      memoryNuxReloadPending = true;
      location.reload();
      return "memory_nux_reloading";
    } catch {
      memoryNuxReloadPending = false;
      return "manual_action_required";
    }
  }

  function memoryNuxReloadBlocked() {
    const text = visibleText();
    return hasLoginFormRendered() || hasContextualPaymentSurface()
      || loginEntryCandidates().length > 0 || ALTERNATE_AUTH_METHOD.test(text)
      || HARD_MANUAL_CHALLENGES.some(([, pattern]) => pattern.test(text));
  }

  function autoCreateOfferGateBlocked() {
    return automationOwnershipLost || loginHasUnknownBlockingDialog() || memoryNuxReloadBlocked();
  }

  function autoCreateOfferGateOwned(config) {
    return !automationOwnershipLost
      && activeConfig?.nonce === config.nonce
      && activeConfig?.mode === "login"
      && (!Number.isFinite(config.loginExpiresAt) || Date.now() < config.loginExpiresAt);
  }

  async function waitForAutoCreateOfferGate(config, timeoutMs = AUTO_CREATE_OFFER_GATE_MS) {
    const deadline = Date.now() + timeoutMs;
    const layers = new Set();
    let clearSince;
    while (true) {
      if (!autoCreateOfferGateOwned(config)) return "offer_gate_cancelled";
      if (memoryNuxReloadPending) return "memory_nux_reloading";
      const dialogs = thaiMemoryModals();
      const candidate = thaiMemoryCandidate(dialogs);
      for (const layer of layers) {
        if (!layer.isConnected) layers.delete(layer);
      }
      const state = detectState();
      if (state !== "logged_in" && state !== "offer_prompt") return state;
      const now = Date.now();
      if (candidate) {
        clearSince = undefined;
        layers.add(candidate);
        for (const overlay of thaiMemoryOverlays(candidate)) layers.add(overlay);
        if (now >= deadline || memoryNuxReloadBlocked()) return "manual_action_required";
        if (exactThaiMemoryNuxDialog(dialogs)) {
          if (!await authorizeUntilStoppedAction(config) || !autoCreateOfferGateOwned(config)) return "offer_gate_cancelled";
          if (memoryNuxReloadPending) return "memory_nux_reloading";
          if (Date.now() >= deadline) return "manual_action_required";
          const current = detectState();
          if (current !== "logged_in" && current !== "offer_prompt") return current;
          if (exactThaiMemoryNuxDialog(thaiMemoryModals()) === candidate) {
            if (memoryNuxReloadBlocked()) return "manual_action_required";
            return reloadMemoryNux(config);
          }
          // The authorized node disappeared or was replaced. Inspect the new DOM.
          continue;
        }
      } else if (dialogs.length || loginHasUnknownBlockingDialog()) {
        return "manual_action_required";
      } else if (explicitLoginSuccessRoute() === "mweb_fallback" && hasLoginFormRendered()) {
        if (now >= deadline) return "unknown";
        clearSince = undefined;
      } else if (document.readyState !== "complete" || [...layers].some(thaiMemoryLayerActive)) {
        clearSince = undefined;
      } else {
        // A successful URL and the header can precede the onboarding portal.
        clearSince ??= now;
        if (now - clearSince >= MEMORY_NUX_CLEAR_MS) {
          if (autoCreateUpgradePlanControl()) return "offer_upgrade";
          if (autoCreateOfferGateBlocked()) return "manual_action_required";
          if (autoCreateEligiblePlanControl()) return "offer_ready";
          if (now >= deadline) return "offer_unconfirmed";
        }
      }
      if (now >= deadline) return "manual_action_required";
      await waitForLoginUpdate(Math.min(TIMEOUTS.pollMs, Math.max(0, deadline - Date.now())));
    }
  }

  async function requestAutoCreateCtrlShift9(config, timeoutMs = 35_000) {
    const unknown = { ok: false, reason: "handoff_unconfirmed" };
    const requestId = crypto.randomUUID();
    const expiresAt = Math.min(Date.now() + timeoutMs, config.loginExpiresAt ?? Infinity);
    const current = () => autoCreateOfferGateOwned(config) && Date.now() < expiresAt;
    let timer;
    try {
      if (!current() || !await authorizeUntilStoppedAction(config) || !current()) return unknown;
      // Only return to observation before any handoff was sent.
      const dialogs = thaiMemoryModals();
      if (dialogs.some(resemblesThaiMemory)) return { ok: false, reason: "memory_nux_recheck" };
      if (dialogs.length || memoryNuxReloadPending) return unknown;
      // Authorization can outlive the signed-in surface we just observed.
      if (!["logged_in", "offer_prompt"].includes(detectState()) || autoCreateOfferGateBlocked()
        || !autoCreateEligiblePlanControl()) return unknown;
      const response = await Promise.race([
        chrome.runtime.sendMessage({ type: "gla_verified_handoff", source: SOURCE,
          payload: { nonce: config.nonce, loginAttemptId: config.loginAttemptId, requestId, expiresAt } }),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, expiresAt - Date.now())); })
      ]);
      return current() && response?.ok === true && response.requestId === requestId && response.runId
        && ["created", "same_run"].includes(response.code) ? { ok: true, reason: "accepted" } : unknown;
    } catch { return unknown; }
    finally { clearTimeout(timer); }
  }

  async function reconcileNoiRotationReceipt(config) {
    if (!autoCreateOfferGateOwned(config) || !(await authorizeUntilStoppedAction(config))
      || !autoCreateOfferGateOwned(config)) return false;
    const send = (type, requestId) => sendRuntimeBounded(type, { nonce: config.nonce,
      loginAttemptId: config.loginAttemptId, bridgePort: config.port,
      ...(requestId ? { requestId } : {}) }, config.port).catch(() => null);
    const receipt = await send("gla_noi_rotation_receipt");
    if (!autoCreateOfferGateOwned(config)) return false;
    if (receipt?.ok === true && receipt.code === "NONE") return true;
    if (receipt?.ok !== true || receipt.code !== "APPLIED" || receipt.counterCommitted !== true
      || typeof receipt.receiptRequestId !== "string") return false;
    // The effect was applied in this document but its reload never completed.
    // Reload before a new request. Only a new current document can ACK it.
    if (receipt.receiptNeedsAcknowledgement === false) return "reload";
    if (receipt.receiptNeedsAcknowledgement !== true) return false;
    const acknowledged = await send("gla_noi_ack_proxy", receipt.receiptRequestId);
    return autoCreateOfferGateOwned(config) && acknowledged?.ok === true && acknowledged.code === "ACKNOWLEDGED";
  }

  async function finishLoggedIn(config) {
    const beforePhaseState = detectState();
    if (beforePhaseState !== "logged_in" && beforePhaseState !== "offer_prompt") return beforePhaseState;
    const phase = await sessionGet(SESSION_PHASE_KEY);
    const currentState = detectState();
    if (currentState !== "logged_in" && currentState !== "offer_prompt") return currentState;
    if (config.autoCreateOfferGate === true) {
      // Keep the extracted login fixture and older cached workers compatible;
      // the live document receives these helpers from the current bundle.
      const rotationKey = typeof NOI_OFFER_ROTATION_KEY === "string"
        ? NOI_OFFER_ROTATION_KEY : "gla_noi_offer_rotation_count_v1";
      const rotationLimit = typeof NOI_OFFER_ROTATION_LIMIT === "number"
        ? NOI_OFFER_ROTATION_LIMIT : 4;
      const rotateProxy = typeof requestNoiOfferRotation === "function"
        ? requestNoiOfferRotation : async () => false;
      const removeRotation = typeof sessionRemove === "function"
        ? sessionRemove : async () => undefined;
      // Resolve any legacy counter under the current verified owner before
      // querying the journal, which deliberately refuses unmigrated state.
      if (!autoCreateOfferGateOwned(config) || !(await authorizeUntilStoppedAction(config))
        || !autoCreateOfferGateOwned(config)) return "done";
      await sessionGet(rotationKey, config.nonce);
      const recoveryDeadline = Date.now() + 4 * 60_000;
      while (autoCreateOfferGateOwned(config)) {
        if (Date.now() >= recoveryDeadline) {
          await sendResult(config, "manual_action_required", "noi_rotation_receipt_unconfirmed");
          return "done";
        }
        const reconciliation = await reconcileNoiRotationReceipt(config);
        if (reconciliation === "reload") {
          setTimeout(() => { if (autoCreateOfferGateOwned(config)) { try { location.reload(); } catch { /* page is closing */ } } }, 0);
          return "done";
        }
        if (!reconciliation) {
          updateMarker({ state: "logged_in", reason: "noi_rotation_receipt_pending" });
          if (!autoCreateOfferGateOwned(config)) return "done";
          await sleep(2_500);
          continue;
        }
        const offerState = await waitForAutoCreateOfferGate(config);
        if (offerState !== "offer_ready") {
          if (offerState === "offer_gate_cancelled" || offerState === "memory_nux_reloading") return "done";
          if (offerState !== "offer_upgrade" && offerState !== "offer_unconfirmed") return offerState;
          const rotations = Number(await sessionGet(rotationKey, config.nonce)) || 0;
          if (rotations >= rotationLimit) {
            try { await sendState(config, "logged_in", "offer_rotations_exhausted"); } catch { /* The terminal result remains authoritative. */ }
            await sendResult(config, "manual_action_required", "auto_create_ctrl_shift_9_exhausted");
            return "done";
          }
          const rotation = await rotateProxy(config, () => memoryNuxReloadPending || thaiMemoryModals().length > 0);
          if (rotation === "recheck" && autoCreateOfferGateOwned(config)) continue;
          if (rotation !== "applied") {
            // The journal keeps the original UUID after any uncertain dispatch.
            // Recover its receipt before another offer check or proxy request.
            if (!autoCreateOfferGateOwned(config)) return "done";
            await sleep(2_500);
            continue;
          }
          setTimeout(() => { if (autoCreateOfferGateOwned(config)) { try { location.reload(); } catch { /* page is closing */ } } }, 0);
          return "done";
        }
        await removeRotation(rotationKey, config.nonce);
        const graded = await requestAutoCreateCtrlShift9(config);
        if (graded?.reason === "memory_nux_recheck") continue;
        if (!graded?.ok || !autoCreateOfferGateOwned(config)) {
          if (autoCreateOfferGateOwned(config)) {
            await sendResult(config, "manual_action_required", `auto_create_ctrl_shift_9_${graded?.reason || "rejected"}`);
          }
          return "done";
        }
        const accepted = await sendResult(config, "logged_in", phase ? "login_success" : "already_logged_in_preexisting");
        if (accepted?.ok !== true || accepted?.terminal !== true
          || accepted?.reason === "unknown_or_expired_nonce") return "done";
        updateMarker({ state: "offer_prompt", reason: "auto_create_ctrl_shift_9_accepted" });
        return "done";
      }
      return "done";
    }
    // The active login detector already verified the post-TOTP success route.
    // Finish ordinary login here. Auto Create uses the offer gate above.
    await sendResult(config, "logged_in", phase ? "login_success" : "already_logged_in_preexisting");
    return "done";
  }

  async function focusZeroEventLoginStartup(config, recovery, login, originalDocument, evidence) {
    if ((Number.isFinite(config.loginExpiresAt) && Date.now() >= config.loginExpiresAt)
      || recovery.startupFocusAttempted || evidence?.ok !== true || evidence?.inputDispatched !== true
      || evidence?.observedEvents?.trusted !== 0 || evidence?.observedEvents?.untrusted !== 0 || evidence?.observedEvents?.clicks !== 0
      || document !== originalDocument || !login.isConnected || automationOwnershipLost
      || detectState() !== "logged_out_home" || hasLoginFormRendered() || loginHasUnknownBlockingDialog()
      || loginCookieConsentDialogs().length || loginEntryCandidates().length !== 1 || loginButton() !== login) return false;
    if (!(await authorizeUntilStoppedAction(config)) || automationOwnershipLost
      || (Number.isFinite(config.loginExpiresAt) && Date.now() >= config.loginExpiresAt)
      || document !== originalDocument || !login.isConnected || detectState() !== "logged_out_home"
      || hasLoginFormRendered() || loginHasUnknownBlockingDialog() || loginCookieConsentDialogs().length
      || loginEntryCandidates().length !== 1 || loginButton() !== login) return false;
    recovery.startupFocusAttempted = true;
    const response = await sendRuntime("gla_chatgpt_registration_window_activation", {
      ...basePayload(config, "logged_out_home"), type: "registration-window-activation", action: "activate_startup_once",
      focusedBefore: document.hasFocus(), visibilityBefore: document.visibilityState === "visible" ? "visible" : "hidden"
    }, config.port);
    await observeLoginBootstrapState(config, recovery);
    return response?.ok === true;
  }

  async function activateLoginHome(config, recovery) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const beforeActivation = await observeLoginBootstrapState(config, recovery);
      if (beforeActivation !== "logged_out_home") return beforeActivation;
      const login = loginButton();
      if (!login) return "login_button_missing";
      updateMarker({ state: `activating_login_${attempt}`, reason: "" });
      const originalDocument = document;
      let pointerEvidence;
      const clicked = await activateLoginPointer(login, result => { pointerEvidence = result; }, true);
      if (!clicked) return "login_button_missing";
      const state = await waitForState(
        ["email_step", "email_verification_step", "password_step", "totp_step", "manual_action_required"],
        attempt === 3 ? TIMEOUTS.loginButtonMs : 10000,
        loginStateWaitOptions(config, recovery, { returnLastOnTimeout: attempt < 3 })
      );
      await sendState(config, state, `login_activate_attempt_${attempt}`);
      if (state !== "logged_out_home" && state !== "unknown") return state;
      if (attempt < 3) await focusZeroEventLoginStartup(config, recovery, login, originalDocument, pointerEvidence);
    }
    return "proxy_or_page_slow";
  }

  async function authorizeUntilStoppedAction(config, input) {
    if (config.loginUntilStopped !== true) return true;
    try {
      await sendState(config, "launch_ready", "login_action_authorization");
      const presence = await sendPresence(config);
      if (presence?.ok === true && presence?.terminal !== true) {
        config.loginExpiresAt = presence.loginExpiresAt;
        config.loginUntilStopped = presence.loginUntilStopped === true;
        return true;
      }
      if (["unknown_or_expired_nonce", "stale_login_attempt"].includes(String(presence?.reason || ""))) {
        automationOwnershipLost = true;
        if (input) input.value = "";
        await clearStoredConfig();
      }
      return false;
    } catch (error) {
      if (["login_launch_hold_cancelled", "login_launch_hold_expired"].includes(String(error?.message || ""))) {
        automationOwnershipLost = true;
        if (input) input.value = "";
        await clearStoredConfig();
      }
      return false;
    }
  }

  async function prepareLoginSubmitControl(input, timeoutMs = 0) {
    const deadline = Date.now() + timeoutMs;
    const ready = () => {
      const form = input?.closest?.("form");
      if (!form || !input.isConnected || automationOwnershipLost) return null;
      const candidates = loginSubmitCandidates(input);
      const submit = submitForInput(input);
      if (candidates.length !== 1 || candidates[0] !== submit || !form.contains(submit)) return null;
      const rect = submit.getBoundingClientRect();
      const centerOutside = rect.left + rect.width / 2 < 0 || rect.left + rect.width / 2 >= innerWidth
        || rect.top + rect.height / 2 < 0 || rect.top + rect.height / 2 >= innerHeight;
      // Small arranged windows can clip the button inside an inner scroll
      // container even when its center is inside the page viewport.
      if (centerOutside || !interactable(submit)) {
        submit.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
        // Instant scrolling updates layout synchronously. The fresh rectangle
        // and hit test below work even when background-page rAF is suspended.
      }
      if (automationOwnershipLost || !input.isConnected || input.closest("form") !== form || !submit.isConnected) return null;
      const fresh = loginSubmitCandidates(input);
      const finalRect = submit.getBoundingClientRect();
      const x = finalRect.left + finalRect.width / 2, y = finalRect.top + finalRect.height / 2;
      if (fresh.length !== 1 || fresh[0] !== submit || submitForInput(input) !== submit
        || x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !interactable(submit)) return null;
      return submit;
    };
    while (true) {
      if (automationOwnershipLost || !input?.isConnected) return null;
      const submit = ready();
      if (submit || Date.now() >= deadline) return submit;
      await waitForLoginUpdate(Math.min(TIMEOUTS.pollMs, Math.max(0, deadline - Date.now())));
    }
  }

  async function submitClaimedLoginStep(config, input, step, rejectedTotpRetry = false) {
    if (step === "totp_step") config.loginTotpDefinitelyNotDispatched = true;
    const expectedValue = input.value;
    const dom = await sessionGet(SESSION_TRANSPORT_KEY) === "dom";
    config.loginPreDispatchAttempts ||= new WeakMap();
    const attempts = config.loginPreDispatchAttempts.get(input) || 0;
    const trustedInputExhausted = !dom && attempts >= 3;
    config.loginDomFallbackControls ||= new WeakSet();
    if (trustedInputExhausted && config.loginDomFallbackControls.has(input)) return false;
    const submit = await prepareLoginSubmitControl(input, 5_000);
    if (!submit || !(await authorizeUntilStoppedAction(config, input)) || automationOwnershipLost) return false;
    // Recheck after asynchronous ownership authorization, then claim without
    // yielding before dispatch. Unknown/exception outcomes retain the claim.
    const form = input.closest("form");
    const fresh = loginSubmitCandidates(input);
    if (!input.isConnected || input.value !== expectedValue || !submit.isConnected || form !== submit.closest("form")
      || fresh.length !== 1 || fresh[0] !== submit || submitForInput(input) !== submit || !interactable(submit)) return false;
    const newlyClaimed = !config.loginSubmittedControls?.has(input);
    if (!claimLoginSubmit(config, input, rejectedTotpRetry)) return false;
    let checkpoint = null;
    const checkpointNonce = config.nonce;
    let knownDispatch = false;
    if (step === "totp_step" && config.mode === "login") {
      checkpoint = await sendRuntimeBounded("gla_chatgpt_login_totp_progress", {
        nonce: checkpointNonce, action: "prepare", token: crypto.randomUUID(),
        expiresAt: config.loginExpiresAt
      }, config.port);
      if (checkpoint?.ok !== true || !checkpoint.token) {
        if (newlyClaimed) config.loginSubmittedControls.delete(input);
        return false;
      }
      // Storage acknowledgement can outlive the control or its owner.
      if (!await authorizeUntilStoppedAction(config)
        || automationOwnershipLost || activeConfig !== config || config.nonce !== checkpointNonce
        || Number.isFinite(config.loginExpiresAt) && Date.now() >= config.loginExpiresAt
        || loginSubmitCandidates(input).length !== 1 || !input.isConnected
        || input.value !== expectedValue || !submit.isConnected || input.closest("form") !== form
        || submitForInput(input) !== submit || !interactable(submit)) {
        if (!checkpoint.prior) await sendRuntimeBounded("gla_chatgpt_login_totp_progress", {
          nonce: checkpointNonce, action: "rollback", token: checkpoint.token
        }, config.port);
        if (newlyClaimed) config.loginSubmittedControls.delete(input);
        return false;
      }
    }
    try {
      if (dom || trustedInputExhausted) {
        if (trustedInputExhausted) config.loginDomFallbackControls.add(input);
        if (step === "totp_step") config.loginTotpDefinitelyNotDispatched = false;
        const dispatched = await activateElement(submit, { immediate: true });
        knownDispatch = dispatched === true;
        if (!dispatched && step === "totp_step") config.loginTotpDefinitelyNotDispatched = true;
        if (!dispatched && newlyClaimed) config.loginSubmittedControls.delete(input);
        return dispatched;
      }
      // Missing/covered controls and ownership waits are not pointer attempts.
      // Only dispatched transport requests consume this bounded retry budget.
      config.loginPreDispatchAttempts.set(input, attempts + 1);
      try {
        if (step === "totp_step") config.loginTotpDefinitelyNotDispatched = false;
        const result = await performTrustedInput(submit, "click", checkpoint ? { loginTotpToken: checkpoint.token } : {});
        knownDispatch = result?.ok === true && result?.inputDispatched !== false;
        if (result?.inputDispatched === false) {
          if (step === "totp_step") config.loginTotpDefinitelyNotDispatched = true;
          if (newlyClaimed) config.loginSubmittedControls.delete(input);
          return false;
        }
        return result?.ok === true || result?.inputDispatched !== false;
      } catch { return false; }
    } finally {
      if (checkpoint?.ok === true) {
        config.loginUrlAfterTotp = knownDispatch || checkpoint.prior === true;
        if (knownDispatch || config.loginTotpDefinitelyNotDispatched === true && !checkpoint.prior) {
          await sendRuntimeBounded("gla_chatgpt_login_totp_progress", {
            nonce: checkpointNonce, action: knownDispatch ? "commit" : "rollback", token: checkpoint.token
          }, config.port);
        }
      }
    }
  }

  async function loginPreDispatchExhausted(config, input) {
    // submitClaimedLoginStep owns the bounded DOM fallback after three failed
    // trusted dispatches. Reaching the native cap is not a manual terminal.
    void config;
    void input;
    return false;
  }

  function claimLoginSubmit(config, input, rejectedTotpRetry = false) {
    config.loginSubmittedControls ||= new WeakSet();
    if (config.loginSubmittedControls.has(input)) {
      if (!rejectedTotpRetry || config.loginTotpRetryControl !== input
        || config.loginTotpRetryUsed !== true || config.loginTotpRetryClaimed
        || automationOwnershipLost) return false;
      config.loginTotpRetryClaimed = true;
      return true;
    }
    config.loginSubmittedControls.add(input);
    return true;
  }

  async function fillEmailStep(config, recovery) {
    if (loginCookieConsentDialogs().length > 0 || (recovery?.pendingDialog && loginConsentContainerActive(recovery.pendingDialog))) {
      await dismissLoginCookieConsent(config, recovery);
      if (loginCookieConsentDialogs().length > 0 || (recovery?.pendingDialog && loginConsentContainerActive(recovery.pendingDialog))) return "unknown";
      const current = detectState();
      if (current !== "email_step") return current;
    }
    const emailInput = await waitForVisible(SELECTORS.emailInput, TIMEOUTS.emailStepMs);
    if (!emailInput) return "email_input_missing";
    // Consent may appear while waiting for React to render the email field.
    if (loginCookieConsentDialogs().length > 0 || (recovery?.pendingDialog && loginConsentContainerActive(recovery.pendingDialog))) {
      return observeLoginBootstrapState(config, recovery);
    }
    if (config.loginSubmittedControls?.has(emailInput)) {
      return waitForState(
        ["email_verification_step", "password_step", "totp_step", "manual_action_required", "invalid_credentials"],
        30_000,
        loginStateWaitOptions(config, recovery, { returnLastOnTimeout: true })
      );
    }
    if (await loginPreDispatchExhausted(config, emailInput)) return "manual_action_required";
    // Retry pre-submit focus failures without exhausting bridge requests.
    // Cache only the username for this live DOM control, never the password.
    config.loginEmailAccounts ??= new WeakMap();
    const emailAccount = config.loginEmailAccounts.get(emailInput)
      || await requestAccount(config, "email_step");
    if (!emailAccount || !emailAccount.username) return "account_not_available";
    emailAccount.password = "";
    config.loginEmailAccounts.set(emailInput, emailAccount);
    if (loginCookieConsentDialogs().length > 0 || (recovery?.pendingDialog && loginConsentContainerActive(recovery.pendingDialog))) {
      return observeLoginBootstrapState(config, recovery);
    }
    const filled = await fillInput(emailInput, emailAccount.username, { fieldSettleDelayMs: 0 });
    if (!filled || emailInput.value !== emailAccount.username) return "email_input_missing";
    if (!(await authorizeUntilStoppedAction(config, emailInput))) return "account_not_available";
    if (loginCookieConsentDialogs().length > 0 || (recovery?.pendingDialog && loginConsentContainerActive(recovery.pendingDialog))) {
      return observeLoginBootstrapState(config, recovery);
    }
    if (!(await submitClaimedLoginStep(config, emailInput, "email_step"))) {
      await diagnoseLoginSubmit(config, emailInput, "email_step");
      return "email_submit_failed";
    }
    config.loginEmailAccounts.delete(emailInput);
    if (!(await sendAutomationSubmitReceipt(config, "email_step"))) return "automation_receipt_failed";
    const state = await waitForState(["email_verification_step", "password_step", "totp_step", "manual_action_required", "invalid_credentials"], loginTransitionTimeout(config, TIMEOUTS.passwordStepMs));
    await sendState(config, state, "email_step_submitted");
    return state;
  }

  async function diagnoseLoginSubmit(config, input, step) {
    const form = input?.closest?.("form");
    const chosen = submitForInput(input);
    const candidates = form ? [...form.querySelectorAll('button[type="submit"],input[type="submit"],button:not([type])')] : [];
    const actionable = candidates.filter(e => interactable(e) && !e.disabled && e.getAttribute("aria-disabled") !== "true" && !e.closest("[inert]"));
    const intent = chosen?.getAttribute?.("name") === "intent" ? chosen.getAttribute("value") : "none";
    const safeIntent = ["password", "continue", "validate", "login", "send_otp", "email_otp", "show_password"].includes(intent) ? intent : "other";
    const fields = `step=${step};f=${+Boolean(form)};s=${+Boolean(chosen)};own=${+Boolean(form?.contains(chosen))};n=${Math.min(9,candidates.length)};a=${Math.min(9,actionable.length)};unique=${+(actionable.length === 1 && actionable[0] === chosen)};connected=${+Boolean(chosen?.isConnected)};rendered=${+rendered(chosen)};visible=${+visible(chosen)};hit=${+interactable(chosen)};disabled=${+Boolean(chosen?.disabled)};inert=${+Boolean(chosen?.closest?.("[inert]"))};intent=${safeIntent}`;
    await sendState(config, "unknown", `login_submit_guard:${fields}`);
  }

  function passwordSubmitSnapshot(input) {
    const form = input?.closest?.("form");
    const chosen = submitForInput(input);
    const buttons = form ? [...form.querySelectorAll('button[type="submit"],button[name="intent"]')].filter(rendered) : [];
    const safeIntents = new Set(["password", "continue", "validate", "login", "send_otp", "email_otp", "show_password"]);
    return {
      passwordRendered: Boolean(input && rendered(input)),
      passwordInvalid: input?.getAttribute?.("aria-invalid") === "true",
      alertCount: [...document.querySelectorAll('[role="alert"],[aria-live="assertive"],[data-error]')].filter(rendered).length,
      buttonCount: buttons.length,
      buttons: buttons.slice(0, 8).map(button => ({
        chosen: button === chosen, intent: safeIntents.has(button.value) ? button.value : "other",
        disabled: Boolean(button.disabled), busy: button.getAttribute?.("aria-busy") === "true",
        inert: Boolean(button.closest?.("[inert]"))
      }))
    };
  }

  function compactPasswordSnapshot(input) {
    const snapshot = passwordSubmitSnapshot(input);
    const chosen = snapshot.buttons.find(button => button.chosen);
    return `shown=${+snapshot.passwordRendered};invalid=${+snapshot.passwordInvalid};alerts=${snapshot.alertCount};buttons=${snapshot.buttonCount};intent=${chosen?.intent || "none"};disabled=${+Boolean(chosen?.disabled)};busy=${+Boolean(chosen?.busy)};inert=${+Boolean(chosen?.inert)}`;
  }

  function loginTransitionSnapshot() {
    const dialog = [...document.querySelectorAll('[role="dialog"],dialog')].some(rendered);
    const payment = [...document.querySelectorAll('input[autocomplete^="cc-"],input[name*="card" i],iframe[src*="stripe" i]')].some(rendered);
    return `root=${+(location.hostname === "chatgpt.com")};profile=${+hasRendered(SELECTORS.loggedInProfileControl)};composer=${+hasRendered(SELECTORS.loggedInComposerControl)};form=${+hasLoginFormRendered()};login=${+hasRendered(SELECTORS.loggedInNegative)};dialog=${+dialog};payment=${+payment}`;
  }

  async function fillPasswordStep(config, recovery) {
    const passwordInput = await waitForVisible(SELECTORS.passwordInput, TIMEOUTS.passwordStepMs);
    if (!passwordInput) return "password_input_missing";
    if (config.loginSubmittedControls?.has(passwordInput)) {
      return waitForState(
        ["totp_step", "logged_in", "offer_prompt", "manual_action_required", "invalid_credentials", "invalid_totp"],
        30_000,
        loginStateWaitOptions(config, recovery, { returnLastOnTimeout: true })
      );
    }
    if (await loginPreDispatchExhausted(config, passwordInput)) return "manual_action_required";
    const account = await requestAccount(config, "password_step");
    if (!account || !account.password) return "password_not_available";
    const expectedPassword = account.password;
    const filled = await fillInput(passwordInput, expectedPassword, { fieldSettleDelayMs: 0 });
    account.password = "";
    if (!filled || passwordInput.value !== expectedPassword) return "password_input_missing";
    if (!(await authorizeUntilStoppedAction(config, passwordInput))) return "password_not_available";
    if (!(await submitClaimedLoginStep(config, passwordInput, "password_step"))) {
      await diagnoseLoginSubmit(config, passwordInput, "password_step");
      return "password_submit_failed";
    }
    if (!(await sendAutomationSubmitReceipt(config, "password_step"))) return "automation_receipt_failed";
    await sendState(config, "password_step", `password_submit_snapshot:${compactPasswordSnapshot(passwordInput)}`);
    const watchStartedAt = Date.now();
    let watchingPassword = true;
    let pendingReported = false;
    const state = await waitForState([
      "totp_step",
      "logged_in",
      "offer_prompt",
      "manual_action_required",
      "invalid_credentials",
      "invalid_totp"
    ], loginTransitionTimeout(config, TIMEOUTS.totpStepMs), {
      beforeObserve: async () => {
        const observed = await observeLoginBootstrapState(config, recovery);
        if (observed === "password_step" && Date.now() - watchStartedAt >= 3_000
          && !config.loginPostPasswordFocusAttempted && !automationOwnershipLost) {
          // Normal navigation must not wait behind other windows' native focus
          // work. Retain one recovery pulse only for a stalled password page.
          config.loginPostPasswordFocusAttempted = true;
          const nonce = config.nonce;
          void (async () => {
            if (!(await authorizeUntilStoppedAction(config, passwordInput)) || !watchingPassword
              || automationOwnershipLost || config.nonce !== nonce || !passwordInput.isConnected
              || detectState() !== "password_step") return;
            const focusedOnce = await focusProfileBrowserWindowOnce(config);
            if (watchingPassword && !automationOwnershipLost && config.nonce === nonce) {
              await sendState(config, detectState(), focusedOnce ? "post_password_focus_once" : "post_password_focus_failed_continuing");
            }
          })().catch(() => {});
        }
        if (!pendingReported && observed === "password_step" && Date.now() - watchStartedAt >= 10000) {
          pendingReported = true;
          await sendState(config, "password_step", `password_transition_pending:${compactPasswordSnapshot(passwordInput)}`);
        }
        return observed;
      }
    });
    watchingPassword = false;
    await sendState(config, state, "password_step_submitted");
    return state;
  }

  async function fillTotpStep(config, retry, recovery) {
    const currentState = detectState();
    if (!["totp_step", "invalid_totp"].includes(currentState)) return currentState;
    const totpInput = await waitForVisible(SELECTORS.totpInput, TIMEOUTS.totpStepMs);
    if (!totpInput) return "totp_input_missing";
    const readyState = detectState();
    if (!["totp_step", "invalid_totp"].includes(readyState)) return readyState;
    const retryNonce = config.nonce;
    const ownsRetryControl = () => !automationOwnershipLost && config.nonce === retryNonce
      && totpInput.isConnected && writableRenderedMatches(SELECTORS.totpInput).length === 1
      && writableRenderedMatches(SELECTORS.totpInput)[0] === totpInput
      && (!Number.isFinite(config.loginExpiresAt) || Date.now() < config.loginExpiresAt);
    const rejectedRetry = retry === true && config.loginSubmittedControls?.has(totpInput)
      && !config.loginTotpRetryUsed && ownsRetryControl() && detectState() === "invalid_totp";
    if (retry === true && !rejectedRetry) {
      return waitForState(
        ["logged_in", "offer_prompt", "manual_action_required", "invalid_totp"],
        30_000,
        loginStateWaitOptions(config, recovery, { returnLastOnTimeout: true })
      );
    }
    if (rejectedRetry) {
      // Consume the one retry before any await. The original submit claim
      // stays held while waiting for a fresh TOTP time window.
      config.loginTotpRetryUsed = true;
      config.loginTotpRetryControl = totpInput;
      await sleep(31000);
      if (!ownsRetryControl() || detectState() !== "invalid_totp") return "unknown";
    }
    if (config.loginSubmittedControls?.has(totpInput) && !rejectedRetry) {
      return waitForState(
        ["logged_in", "offer_prompt", "manual_action_required", "invalid_totp"],
        30_000,
        loginStateWaitOptions(config, recovery, { returnLastOnTimeout: true })
      );
    }
    if (await loginPreDispatchExhausted(config, totpInput)) return "manual_action_required";
    // A readiness refusal sent no submit. Reuse the code already in this live
    // input within its time window instead of exhausting the bridge's two
    // generation requests on repeated polls. Keep no extra copy of the code.
    config.loginTotpFillWindows ??= new WeakMap();
    const codeWindow = Math.floor(Date.now() / 30000);
    const reuseCode = !rejectedRetry && config.loginTotpFillWindows.get(totpInput) === codeWindow
      && /^\d{6}$/.test(totpInput.value);
    let code = reuseCode ? totpInput.value : await requestTotpCode(config);
    if (rejectedRetry && (!ownsRetryControl() || detectState() !== "invalid_totp")) {
      code = "";
      return "unknown";
    }
    if (!/^\d{6}$/.test(code)) return "totp_code_unavailable";
    const filled = await fillInput(totpInput, code, { fieldSettleDelayMs: 0 });
    const valueMatches = totpInput.value === code;
    if (filled && valueMatches) config.loginTotpFillWindows.set(totpInput, codeWindow);
    code = "";
    if (!filled || !valueMatches) return "totp_input_missing";
    if (!(await authorizeUntilStoppedAction(config, totpInput))) return "totp_code_unavailable";
    if (rejectedRetry && (!ownsRetryControl() || !["invalid_totp", "totp_step"].includes(detectState()))) return "unknown";
    // Record before dispatch, since submitting may navigate and tear down this document.
    let newTotpMarker = "";
    let priorTotpMarker = false;
    if (config.mode === "login" && config.nonce) {
      const marker = config.loginTotpMarker || await loginTotpMarkerFor(config.nonce);
      let stored = false;
      try {
        if (marker) {
          priorTotpMarker = window.sessionStorage.getItem("gla_login_totp_submitted_marker") === marker;
          window.sessionStorage.setItem("gla_login_totp_submitted_marker", marker);
          stored = window.sessionStorage.getItem("gla_login_totp_submitted_marker") === marker;
          newTotpMarker = marker;
        }
      } catch { /* Do not submit if the post-navigation state cannot be tracked. */ }
      if (!stored) {
        lastManualActionReason = "totp_tracking_unavailable";
        return "manual_action_required";
      }
      config.loginTotpSubmitted = true;
    }
    if (!(await submitClaimedLoginStep(config, totpInput, "totp_step", rejectedRetry))) {
      // Clear only an unambiguously unsubmitted marker from this attempt.
      if (config.loginTotpDefinitelyNotDispatched === true && newTotpMarker && !priorTotpMarker) {
        try {
          if (window.sessionStorage.getItem("gla_login_totp_submitted_marker") === newTotpMarker) {
            window.sessionStorage.removeItem("gla_login_totp_submitted_marker");
            config.loginTotpSubmitted = false;
          }
        } catch { /* Preserve the conservative marker on storage uncertainty. */ }
      }
      await diagnoseLoginSubmit(config, totpInput, "totp_step");
      return "totp_submit_failed";
    }
    config.loginTotpFillWindows.delete(totpInput);
    if (!(await sendAutomationSubmitReceipt(config, "totp_step"))) return "automation_receipt_failed";
    const watchStartedAt = Date.now();
    let pendingReported = false;
    const state = await waitForState(["logged_in", "offer_prompt", "manual_action_required", "invalid_totp"], loginTransitionTimeout(config, TIMEOUTS.finalSuccessMs), {
      beforeObserve: async () => {
        const observed = await observeLoginBootstrapState(config, recovery);
        if (!pendingReported && Date.now() - watchStartedAt >= 10000) {
          pendingReported = true;
          await sendState(config, observed, `totp_transition_pending:${loginTransitionSnapshot()}`);
        }
        return observed;
      }
    });
    await sendState(config, state, retry ? "totp_step_retried" : "totp_step_submitted");
    return state;
  }

  function createRegistrationTransitionWatch(config, action, timeoutMs) {
    const startedAt = Date.now();
    const resumable = config?.mode === "registration" && Number.isFinite(config.registrationExpiresAt);
    const deadline = resumable ? config.registrationExpiresAt : startedAt + timeoutMs;
    let nextReportAt = startedAt + timeoutMs;
    let evidenceCaptured = false;
    return {
      deadline,
      checkpointAt: Math.min(deadline, startedAt + Math.max(0, timeoutMs)),
      async check(state, phase) {
        const now = Date.now();
        if (!resumable || now < nextReportAt || now >= deadline || automationOwnershipLost) return;
        nextReportAt = now + Math.max(timeoutMs, 30_000);
        // MFA controls can contain the enrollment secret. Keep these periodic
        // diagnostics metadata-only rather than snapshotting that dialog.
        const evidence = evidenceCaptured || action.startsWith("mfa_")
          ? undefined : logRegistrationDomEvidence(state, phase);
        evidenceCaptured = true;
        await sendState(config, "proxy_or_page_slow",
          `registration_${action}_pending:observed=${state};elapsed_ms=${now - startedAt};action_replay=blocked`, evidence);
      }
    };
  }

  function registrationTransitionRegressed(action, state) {
    const regressiveStates = {
      email_submit: new Set(["registration_signup_home"]),
      password_choice: new Set(["registration_signup_home", "registration_email_step"]),
      password_submit: new Set(["registration_signup_home", "registration_email_step", "registration_password_choice"]),
      otp_submit: new Set([
        "registration_signup_home",
        "registration_email_step",
        "registration_password_choice",
        "registration_password_step"
      ]),
      profile_submit: new Set([
        "registration_signup_home",
        "registration_email_step",
        "registration_password_choice",
        "registration_password_step",
        "registration_otp_step"
      ])
    };
    return Boolean(regressiveStates[action]?.has(state));
  }

  async function waitForRegistrationState(states, timeoutMs, options = {}) {
    const wanted = new Set(states);
    const watch = createRegistrationTransitionWatch(options.config, options.action || "transition", timeoutMs);
    let lastState = "unknown";
    while (Date.now() < watch.deadline && !automationOwnershipLost) {
      const phase = String(await sessionGet(SESSION_PHASE_KEY) || "");
      const state = registrationStateForPhase(phase);
      lastState = state;
      if (wanted.has(state)) return state;
      if ([
        "manual_action_required",
        "registration_account_exists",
        "registration_invalid_input",
        "registration_otp_expired",
        "invalid_totp"
      ].includes(state)) return state;
      // A late onboarding overlay or explicit password error must interrupt
      // the pending operation, rather than consuming the whole recovery lease.
      if (options.config && ["registration_onboarding_step", "registration_password_error_page"].includes(state)) return state;
      if (
        options.config
        && Date.now() >= watch.checkpointAt
        && registrationTransitionRegressed(options.action || "transition", state)
      ) {
        lastManualActionReason = `registration_${options.action || "transition"}_regressed_to_${state}`;
        return "manual_action_required";
      }
      await watch.check(state, phase);
      await sleep(TIMEOUTS.pollMs);
    }
    // Never return the submitted form to the action dispatcher at a checkpoint:
    // the request may still be in flight. Keep observing without replaying it.
    if (options.config || automationOwnershipLost) return "proxy_or_page_slow";
    return options.returnLastOnTimeout ? lastState : "proxy_or_page_slow";
  }

  function registrationSubmitIn(root) {
    if (!root?.querySelectorAll) return null;
    return singleRenderedBySelector([
      "button[type=\"submit\"]",
      "button[name=\"intent\"]"
    ], root) || singleRenderedControlByText(
      /^(?:Continue|Tiếp tục|ดำเนินการต่อ)$/iu,
      "button,[role=\"button\"]",
      root
    ) || singleRenderedControlByText(
      /^(?:Complete account creation|Hoàn tất tạo tài khoản)$/i,
      "button,[role=\"button\"]",
      root
    );
  }

  function registrationContinueButton(input) {
    if (!input) return null;
    const associatedForm = input.form || input.closest?.("form");
    if (
      location.origin === "https://auth.openai.com"
      && location.pathname === "/email-verification"
      && input.matches?.('input[name="code"][autocomplete="one-time-code"]')
      && associatedForm
    ) {
      // Email verification can render both Send code and Resend email as
      // submit buttons. Resolve the primary action inside this input's form.
      // Returning null here keeps polling until an unambiguous action mounts.
      const controls = renderedMatches([
        'button[type="submit"]',
        'button[name="intent"]'
      ], associatedForm).filter((control) =>
        !/resend|send again|gửi lại|ส่ง.*ซ้ำ|ส่ง.*อีกครั้ง/iu.test(
          `${elementText(control)} ${control.textContent || ""}`
        )
      );
      const primary = controls.filter((control) =>
        /^(?:Continue|Submit code|Send code|Verify|Confirm|Tiếp tục|Gửi mã|Xác minh|ดำเนินการต่อ|ส่งรหัส|ยืนยัน|ตรวจสอบ)$/iu.test(elementText(control))
      );
      return primary.length === 1 ? primary[0] : null;
    }
    const formSubmit = registrationSubmitIn(associatedForm);
    if (formSubmit) return formSubmit;

    let scope = input.parentElement;
    while (scope) {
      const submit = registrationSubmitIn(scope);
      if (submit) return submit;
      scope = scope.parentElement;
    }
    return registrationSubmitIn(input.ownerDocument);
  }

  async function activateRegistrationElement(
    element,
    buttonDelayMs = REGISTRATION_BUTTON_DELAY_RANGE_MS,
    resolveCurrent = null,
    beforeTrustedActivation = null,
    operationId = ""
  ) {
    if (!element || element.isConnected === false || !rendered(element)) return false;
    if (element.disabled || element.getAttribute?.("aria-disabled") === "true") return false;
    try {
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {
      element.scrollIntoView?.();
    }
    try {
      element.focus?.({ preventScroll: true });
    } catch {
      element.focus?.();
    }
    await sleepRandomDelay(buttonDelayMs);
    if (typeof beforeTrustedActivation === "function") {
      let clearToActivate = false;
      try {
        clearToActivate = await beforeTrustedActivation();
      } catch {
        return false;
      }
      // Do not re-resolve or activate a stale control through a dialog that
      // appeared during the humanized delay.
      if (!clearToActivate) return false;
    }
    if (typeof resolveCurrent === "function") {
      const current = resolveCurrent();
      if (!current) return false;
      element = current;
      try {
        element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      } catch {
        element.scrollIntoView?.();
      }
      try {
        element.focus?.({ preventScroll: true });
      } catch {
        element.focus?.();
      }
    }
    if (
      element.isConnected === false
      || !rendered(element)
      || element.disabled
      || element.getAttribute?.("aria-disabled") === "true"
    ) {
      return false;
    }
    try {
      const trusted = await activateTrustedElement(
        element,
        "activate",
        0,
        operationId ? { operationId } : {}
      );
      if (trusted !== null) return trusted;
      element.click();
      return true;
    } catch {
      return false;
    }
  }

  function registrationCookieConsentDialogs() {
    const legacy = [...document.querySelectorAll("dialog[data-cookie-consent]")];
    const thaiBanner = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')]
      .filter((dialog) => rendered(dialog)
        && [...(dialog.querySelectorAll?.("h1,h2,[role=\"heading\"]") || [])]
          .some((heading) => elementText(heading) === "เราใช้คุกกี้")
        && singleRenderedControlByText(LOGIN_COOKIE_REJECT, "button,[role=\"button\"]", dialog));
    return [...new Set([...legacy, ...thaiBanner])];
  }

  function registrationCookieConsentModalCount() {
    return registrationCookieConsentDialogs()
      .filter((dialog) => dialog.matches?.(":modal") === true
        || (dialog.getAttribute?.("aria-modal") === "true" && rendered(dialog)))
      .length;
  }

  function registrationActiveCookieConsentDialogs() {
    const modalCount = registrationCookieConsentModalCount();
    return registrationCookieConsentDialogs().filter((dialog) =>
      (modalCount > 0 && (dialog.matches?.(":modal") === true
        || dialog.getAttribute?.("aria-modal") === "true")) || rendered(dialog)
    );
  }

  function registrationHasUnknownBlockingDialog() {
    const known = new Set(registrationCookieConsentDialogs());
    const blocking = [
      ...document.querySelectorAll("dialog:modal"),
      ...[...document.querySelectorAll("[role=\"dialog\"][aria-modal=\"true\"]")]
        .filter(rendered)
    ];
    return blocking.some((dialog) => !known.has(dialog));
  }

  function registrationCookieRejectControl() {
    // Do not reveal or target a known consent control behind an unrelated
    // security/auth dialog. Native :modal dialogs block even when CSS-hidden;
    // aria-modal dialogs only block while rendered.
    if (registrationHasUnknownBlockingDialog()) return null;
    recoverHiddenCookieConsent();
    const dialogs = registrationActiveCookieConsentDialogs();
    if (dialogs.length === 1) {
      return singleRenderedControlByText(
        LOGIN_COOKIE_REJECT,
        "button,[role=\"button\"]",
        dialogs[0]
      );
    }
    return null;
  }

  function registrationSignupControl() {
    if (registrationHasUnknownBlockingDialog() || registrationCookieConsentModalCount() > 0) return null;
    return singleRenderedBySelector(SELECTORS.registrationSignup)
      || singleRenderedControlByText(
        /^(?:Sign up for free|Đăng ký miễn phí|สร้างบัญชีฟรี)$/iu,
        "button,[role=\"button\"]"
      )
      || singleInteractableBySelector(SELECTORS.loggedOutHome)
      // The mobile home can render its heading over the entry's hit-test
      // area. The exact native button still supports focus-verified keyboard
      // activation; never broaden this to arbitrary text or coordinate clicks.
      || (location.hostname === "chatgpt.com" ? singleRenderedBySelector([
        "button.wm-app-loginButton",
        "button[data-testid=\"login-button\"]"
      ]) : null);
  }

  async function waitForRegistrationSignupEntry(timeoutMs) {
    const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
    let state = detectRegistrationState();
    while (Date.now() < deadline && !automationOwnershipLost) {
      state = detectRegistrationState();
      if (["registration_email_step", "manual_action_required"].includes(state)) return state;
      await sleep(TIMEOUTS.pollMs);
    }
    return state;
  }

  async function dismissRegistrationCookieConsent() {
    const initialDialogs = registrationActiveCookieConsentDialogs();
    // A known consent dialog may safely be dismissed only when it is singular
    // and exposes the exact reject action we recognize. Do not click behind an
    // ambiguous or changed modal.
    if (initialDialogs.length > 1) return false;
    const reject = registrationCookieRejectControl();
    // With no active known cookie UI and no exact reject control, leave the
    // current document alone. detectRegistrationState() owns classification of
    // ordinary auth dialogs and security challenges in that case.
    if (!reject) return initialDialogs.length === 0;
    if (registrationHasUnknownBlockingDialog()) return false;
    await activateRegistrationElement(reject, REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS);
    const trustedDeadline = Date.now() + 2_500;
    while (Date.now() < trustedDeadline && registrationCookieRejectControl()) {
      await sleep(100);
    }
    if (!registrationCookieRejectControl()) {
      return !registrationHasUnknownBlockingDialog()
        && registrationActiveCookieConsentDialogs().length === 0;
    }
    const remaining = registrationCookieRejectControl();
    if (!remaining) return false;
    // A foreign modal can appear after the trusted activation attempt. Never
    // use the DOM fallback through that newly-blocking UI.
    if (registrationHasUnknownBlockingDialog()) return false;
    try {
      console.info("GLA_REGISTRATION_RECOVERY_V1:cookie_reject_dom_fallback");
      remaining.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
      remaining.click();
    } catch {
      return false;
    }
    const fallbackDeadline = Date.now() + 2_500;
    while (Date.now() < fallbackDeadline && registrationCookieRejectControl()) {
      await sleep(100);
    }
    return !registrationHasUnknownBlockingDialog()
      && registrationActiveCookieConsentDialogs().length === 0;
  }

  async function registrationStateAfterCookieConsent(expectedState) {
    const dismissed = await dismissRegistrationCookieConsent();
    const observed = detectRegistrationState();
    if (!dismissed) {
      if (observed !== "manual_action_required") {
        lastManualActionReason = "registration_cookie_consent_not_dismissed";
      }
      return "manual_action_required";
    }
    return observed === expectedState ? expectedState : observed;
  }

  async function activateRegistrationSignupEntry(config) {
    const consentState = await registrationStateAfterCookieConsent("registration_signup_home");
    if (consentState !== "registration_signup_home") {
      if (["registration_email_step", "manual_action_required"].includes(consentState)) {
        await sessionSet(SESSION_PHASE_KEY, consentState);
      }
      return consentState;
    }
    let signup = registrationSignupControl();
    if (!signup) {
      await sendState(config, "unknown", "registration_signup_control_unavailable");
      return "unknown";
    }

    await activateRegistrationElement(signup, REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS);
    let state = await waitForRegistrationSignupEntry(8_000);
    if (["registration_email_step", "manual_action_required"].includes(state)) {
      await sessionSet(SESSION_PHASE_KEY, state);
      return state;
    }

    const fallbackConsentState = await registrationStateAfterCookieConsent("registration_signup_home");
    if (fallbackConsentState !== "registration_signup_home") {
      if (["registration_email_step", "manual_action_required"].includes(fallbackConsentState)) {
        await sessionSet(SESSION_PHASE_KEY, fallbackConsentState);
      }
      return fallbackConsentState;
    }
    signup = registrationSignupControl();
    if (!signup) return state;
    // A keyboard attempt on a layout-covered button must not turn into a
    // forced DOM click through an overlay. Leave recovery to the state loop.
    if (!interactable(signup)) return state;
    try {
      console.info("GLA_REGISTRATION_RECOVERY_V1:registration_signup_dom_fallback");
      signup.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
      signup.click();
    } catch {
      await sendState(config, "unknown", "registration_signup_dom_fallback_failed");
      return "unknown";
    }
    state = await waitForRegistrationSignupEntry(10_000);
    if (["registration_email_step", "manual_action_required"].includes(state)) {
      await sessionSet(SESSION_PHASE_KEY, state);
      return state;
    }
    await sendState(config, "unknown", "registration_signup_no_transition_after_dom_fallback");
    return "unknown";
  }

  async function waitForSingleRegistrationControl(pattern, selector, timeoutMs, pollMs = TIMEOUTS.pollMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const control = singleRenderedControlByText(pattern, selector);
      if (control) return control;
      await sleep(pollMs);
    }
    return null;
  }

  async function waitForSingleRegistrationSelector(selectors, timeoutMs, pollMs = TIMEOUTS.pollMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const control = singleRenderedBySelector(selectors);
      if (control) return control;
      await sleep(pollMs);
    }
    return null;
  }

  function registrationMfaSecurityControl() {
    return singleRenderedBySelector(["[data-testid=\"security-tab\"]"])
      || singleRenderedControlByText(
        /^(?:Security|Bảo mật và đăng nhập|ความปลอดภัยและการเข้าสู่ระบบ|ความปลอดภัยและการลงชื่อเข้าใช้)$/iu,
        "button,[role=\"button\"],[role=\"tab\"]"
      );
  }

  function registrationMfaBlockingDialogs() {
    const dialogs = new Set([
      ...document.querySelectorAll("dialog:modal"),
      ...[...document.querySelectorAll("[role=\"dialog\"]")]
        .filter(rendered),
      ...[...document.querySelectorAll("[aria-modal=\"true\"]")]
        .filter(rendered)
    ]);
    return [...dialogs].filter((dialog) => dialog.matches?.(":modal") === true || rendered(dialog));
  }

  function registrationMfaDialogContains(dialog, target) {
    return Boolean(target && (dialog === target || dialog?.contains?.(target)));
  }

  function registrationMfaPromotionHasEvidence(dialog) {
    if (!dialog?.querySelectorAll) return false;
    const hasKnownTestId = [dialog, ...dialog.querySelectorAll("[data-testid]")].some((element) => {
      const testId = String(element.getAttribute?.("data-testid") || "").trim().toLowerCase();
      return [
        "pricing-modal-plan-grid",
        "select-plan-button-plus-upgrade",
        "select-plan-button-pro-upgrade"
      ].includes(testId);
    });
    return hasKnownTestId || MFA_PROMOTION_TEXT.test(elementText(dialog));
  }

  function registrationMfaPromotionDismissControl(dialog) {
    if (!registrationMfaPromotionHasEvidence(dialog)) return null;
    const candidates = new Set(
      [...(dialog.querySelectorAll?.("button,[role=\"button\"]") || [])]
        .filter(rendered)
        .filter((control) => {
          const testId = String(control.getAttribute?.("data-testid") || "").trim().toLowerCase();
          const ariaLabel = String(control.getAttribute?.("aria-label") || "").trim();
          return MFA_PROMOTION_DISMISS_TEST_IDS.has(testId)
            || MFA_PROMOTION_DISMISS_LABEL.test(ariaLabel)
            || MFA_PROMOTION_DISMISS_LABEL.test(elementText(control));
        })
    );
    return candidates.size === 1 ? [...candidates][0] : null;
  }

  function registrationMfaOverlaySnapshot(options = {}) {
    const dialogs = registrationMfaBlockingDialogs();
    if (!dialogs.length) return { reason: "mfa_overlay_clear" };

    const target = registrationMfaAuthenticatorToggle()
      || (options.allowSecurityTab === true ? registrationMfaSecurityControl() : null);
    const allowedSecurityDialogs = target
      ? dialogs.filter((dialog) => registrationMfaDialogContains(dialog, target))
      : [];
    const allowedSecurityDialogsAreNested = allowedSecurityDialogs.every((dialog, index) => (
      allowedSecurityDialogs.every((other, otherIndex) => (
        index === otherIndex
        || registrationMfaDialogContains(dialog, other)
        || registrationMfaDialogContains(other, dialog)
      ))
    ));
    if (!allowedSecurityDialogsAreNested) {
      return { reason: "mfa_overlay_unknown_blocking_dialog" };
    }

    const blocking = dialogs.filter((dialog) => !allowedSecurityDialogs.includes(dialog));
    if (!blocking.length) return { reason: "mfa_overlay_clear" };
    if (blocking.length !== 1 || !registrationMfaPromotionHasEvidence(blocking[0])) {
      return { reason: "mfa_overlay_unknown_blocking_dialog" };
    }

    const dismiss = registrationMfaPromotionDismissControl(blocking[0]);
    if (!dismiss) return { reason: "mfa_promotion_dismiss_control_unavailable" };
    return { reason: "mfa_promotion_detected", dialog: blocking[0], dismiss };
  }

  async function dismissRegistrationMfaPromotionOverlay(options = {}) {
    const initial = registrationMfaOverlaySnapshot(options);
    if (initial.reason !== "mfa_promotion_detected") return initial.reason;
    const dismissed = await activateRegistrationElement(
      initial.dismiss,
      REGISTRATION_PRE_EMAIL_BUTTON_DELAY_MS,
      () => {
        const current = registrationMfaOverlaySnapshot(options);
        return current.reason === "mfa_promotion_detected" ? current.dismiss : null;
      }
    );
    if (!dismissed) {
      const current = registrationMfaOverlaySnapshot(options);
      return current.reason === "mfa_promotion_detected"
        ? "mfa_promotion_dismiss_not_activated"
        : current.reason;
    }

    const deadline = Date.now() + 2_500;
    while (Date.now() < deadline) {
      const current = registrationMfaOverlaySnapshot(options);
      if (current.reason === "mfa_overlay_clear") return "mfa_promotion_dismissed";
      if (current.reason !== "mfa_promotion_detected") return current.reason;
      await sleep(100);
    }
    return "mfa_promotion_dismiss_not_accepted";
  }

  async function ensureRegistrationMfaOverlayClear(config, options = {}) {
    const reason = await dismissRegistrationMfaPromotionOverlay(options);
    if (reason === "mfa_promotion_dismissed") {
      await sendState(config, "registration_waiting_auth", "mfa_promotion_dismissed");
      return { clear: true, recovered: true, reason };
    }
    return { clear: reason === "mfa_overlay_clear", recovered: false, reason };
  }

  async function waitForRegistrationMfaControlCommit(isCommitted, timeoutMs = 1_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (isCommitted()) return true;
      } catch {
        return false;
      }
      await sleep(100);
    }
    try {
      return Boolean(isCommitted());
    } catch {
      return false;
    }
  }

  async function activateRegistrationMfaControl(config, {
    resolveCurrent,
    isCommitted = () => false,
    allowSecurityTab = false
  }) {
    let retries = 0;
    let recoveredPromotion = false;
    while (retries <= REGISTRATION_MFA_OVERLAY_RECOVERY_ATTEMPTS) {
      const beforeActivation = await ensureRegistrationMfaOverlayClear(config, { allowSecurityTab });
      recoveredPromotion ||= beforeActivation.recovered;
      if (!beforeActivation.clear) {
        return { ok: false, reason: beforeActivation.reason, recoveredPromotion };
      }
      if (await waitForRegistrationMfaControlCommit(isCommitted, 0)) {
        return { ok: true, reason: "mfa_control_committed", recoveredPromotion };
      }

      const target = resolveCurrent();
      if (!target) return { ok: false, reason: "mfa_control_unavailable", recoveredPromotion };

      let delayedOverlayReason = "mfa_overlay_clear";
      const activated = await activateRegistrationElement(
        target,
        REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
        () => {
          // A dialog can mount after the async guard. Inspect again before
          // resolving the control so no stale target is clicked through it.
          const snapshot = registrationMfaOverlaySnapshot({ allowSecurityTab });
          delayedOverlayReason = snapshot.reason;
          return snapshot.reason === "mfa_overlay_clear" ? resolveCurrent() : null;
        },
        async () => {
          const delayed = await ensureRegistrationMfaOverlayClear(config, { allowSecurityTab });
          delayedOverlayReason = delayed.reason;
          recoveredPromotion ||= delayed.recovered;
          return delayed.clear;
        }
      );
      if (activated) return { ok: true, reason: "mfa_control_activated", recoveredPromotion };

      // A trusted transport reports false only before it dispatches input.
      // Check state first so a late committed toggle can never be toggled back.
      if (await waitForRegistrationMfaControlCommit(isCommitted)) {
        return { ok: true, reason: "mfa_control_committed", recoveredPromotion };
      }

      const afterFailure = await ensureRegistrationMfaOverlayClear(config, { allowSecurityTab });
      recoveredPromotion ||= afterFailure.recovered;
      if (!afterFailure.clear) {
        return { ok: false, reason: afterFailure.reason, recoveredPromotion };
      }
      if (retries >= REGISTRATION_MFA_OVERLAY_RECOVERY_ATTEMPTS) {
        return {
          ok: false,
          reason: delayedOverlayReason === "mfa_overlay_clear"
            ? "mfa_control_not_activated"
            : delayedOverlayReason,
          recoveredPromotion
        };
      }
      retries += 1;
    }
    return { ok: false, reason: "mfa_control_not_activated", recoveredPromotion };
  }

  function registrationMfaAuthenticatorToggle() {
    const semanticMatches = renderedMatches([
      "button[role=\"switch\"]",
      "[role=\"switch\"]",
      "button[aria-checked]"
    ]).filter((element) => MFA_AUTHENTICATOR_NAME.test(elementText(element)));
    if (semanticMatches.length === 1) return semanticMatches[0];
    if (semanticMatches.length > 1) return null;
    const testIdMatches = renderedMatches([
      "button[role=\"switch\"][data-testid^=\"mfa-\"]",
      "[role=\"switch\"][data-testid^=\"mfa-\"]"
    ]).filter(rendered);
    if (testIdMatches.length === 1) return testIdMatches[0];
    if (testIdMatches.length > 1) return null;
    const exactButtons = renderedMatches(["button"])
      .filter((element) => MFA_AUTHENTICATOR_NAME.test(elementText(element)));
    return exactButtons.length === 1 ? exactButtons[0] : null;
  }

  async function waitForRegistrationMfaToggle(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const toggle = registrationMfaAuthenticatorToggle();
      if (toggle) return toggle;
      await sleep(100);
    }
    return null;
  }

  async function activateRegistrationMenuTrigger(element) {
    if (!element || !rendered(element)) return false;
    if (element.disabled || element.getAttribute?.("aria-disabled") === "true") return false;
    try {
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      element.focus({ preventScroll: true });
      await sleepRandomDelay(REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS);
      if (!rendered(element) || element.disabled || element.getAttribute?.("aria-disabled") === "true") {
        return false;
      }
      const trusted = await activateTrustedElement(element, "activate", 75);
      if (trusted !== null) return trusted;
      const down = {
        bubbles: true,
        cancelable: true,
        composed: true,
        button: 0,
        buttons: 1,
        clientX: Math.max(0, element.getBoundingClientRect().left + 1),
        clientY: Math.max(0, element.getBoundingClientRect().top + 1),
        pointerId: 1,
        pointerType: "mouse",
        isPrimary: true
      };
      element.dispatchEvent(new PointerEvent("pointerdown", down));
      element.dispatchEvent(new MouseEvent("mousedown", down));
      await sleep(75);
      const up = { ...down, buttons: 0 };
      element.dispatchEvent(new PointerEvent("pointerup", up));
      element.dispatchEvent(new MouseEvent("mouseup", up));
      if (element.getAttribute?.("aria-expanded") !== "true") element.click();
      return true;
    } catch {
      return false;
    }
  }

  async function openRegistrationMfaSettings(config, authenticatedAt) {
    if (registrationOnboardingContinue()) return "onboarding";
    let toggle = registrationMfaAuthenticatorToggle();
    let directRouteRequested = location.hash.toLowerCase() === "#settings/security";
    let profileMenuAttempted = false;
    let securityAttempted = false;
    const entryWatch = createRegistrationTransitionWatch(
      config,
      "mfa_entry",
      registrationTransitionTimeout(config, REGISTRATION_MFA_ENTRY_TIMEOUT_MS)
    );
    while (!toggle && Date.now() < entryWatch.deadline && !automationOwnershipLost) {
      const phase = String(await sessionGet(SESSION_PHASE_KEY) || "");
      const observed = registrationStateForPhase(phase);
      if (observed === "registration_onboarding_step") return "onboarding";

      const overlay = await ensureRegistrationMfaOverlayClear(config, { allowSecurityTab: true });
      if (!overlay.clear) {
        await sendResult(config, "manual_action_required", overlay.reason);
        return "failed";
      }
      if (overlay.recovered) {
        await sleep(100);
        continue;
      }

      toggle = registrationMfaAuthenticatorToggle();
      if (toggle) break;

      if (!directRouteRequested && location.href.startsWith("https://chatgpt.com")) {
        directRouteRequested = true;
        location.hash = "#settings/Security";
        await sendState(
          config,
          "registration_waiting_auth",
          `mfa_security_route_requested_post_auth_ms_${Math.max(0, Date.now() - authenticatedAt)}`
        );
        await sleep(250);
        continue;
      }

      const security = registrationMfaSecurityControl();
      if (!securityAttempted && security) {
        securityAttempted = true;
        const securityActivation = await activateRegistrationMfaControl(config, {
          resolveCurrent: registrationMfaSecurityControl,
          isCommitted: () => Boolean(registrationMfaAuthenticatorToggle()),
          allowSecurityTab: true
        });
        if (securityActivation.ok) {
          await sleep(250);
          continue;
        }
        if (![
          "mfa_control_not_activated",
          "mfa_control_unavailable"
        ].includes(securityActivation.reason)) {
          await sendResult(config, "manual_action_required", securityActivation.reason);
          return "failed";
        }
      }

      if (!profileMenuAttempted) {
        const profileMenu = singleInteractableBySelector([
          "[aria-label*=\"mở menu hồ sơ\" i]",
          "[aria-label*=\"open profile menu\" i]",
          "[data-testid=\"accounts-profile-button\"]",
          "[data-testid=\"profile-button\"]"
        ]);
        if (profileMenu) {
          profileMenuAttempted = true;
          if (await activateRegistrationMenuTrigger(profileMenu)) {
            const settings = await waitForSingleRegistrationControl(
              /^(?:Settings|Cài đặt|การตั้งค่า)$/iu,
              "button,[role=\"button\"],[role=\"menuitem\"]",
              6_000,
              100
            );
            if (settings) {
              await activateRegistrationElement(
                settings,
                REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
                () => singleRenderedControlByText(
                  /^(?:Settings|Cài đặt|การตั้งค่า)$/iu,
                  "button,[role=\"button\"],[role=\"menuitem\"]"
                )
              );
            }
          }
        }
      }
      await entryWatch.check(observed, phase);
      await sleep(100);
    }
    if (!toggle) {
      await captureClaimScreenshot(config, "registration_mfa_settings", "mfa_settings_entry_timeout");
      await sendResult(config, "manual_action_required", "mfa_settings_entry_timeout");
      return "failed";
    }

    const toggleOverlay = await ensureRegistrationMfaOverlayClear(config);
    if (!toggleOverlay.clear) {
      await sendResult(config, "manual_action_required", toggleOverlay.reason);
      return "failed";
    }
    toggle = registrationMfaAuthenticatorToggle();
    if (!toggle) {
      await sendResult(config, "manual_action_required", "mfa_authenticator_toggle_not_activated");
      return "failed";
    }
    if (toggle.getAttribute?.("aria-checked") === "true" || toggle.getAttribute?.("data-state") === "checked") {
      const phase = String(await sessionGet(SESSION_PHASE_KEY) || "");
      if (phase.startsWith("registration_mfa_verifying") && !registrationMfaSetupInput()) {
        let stableChecks = 0;
        const recoveryDeadline = Date.now() + 2_000;
        while (Date.now() < recoveryDeadline) {
          if (registrationOnboardingContinue()) return "onboarding";
          if (registrationMfaToggleIsOn() && !registrationMfaSetupInput()) {
            stableChecks += 1;
            if (stableChecks >= 3) break;
          } else {
            stableChecks = 0;
          }
          await sleep(100);
        }
        const completion = stableChecks >= 3
          ? await completeRegistrationMfaEnrollment(config)
          : null;
        if (completion?.ok) {
          await sessionSet(SESSION_PHASE_KEY, "registration_mfa_verified");
          await sendState(config, "registration_mfa_setup", "mfa_verified_after_onboarding_interruption");
          await sendRegistrationSuccess(config, completion.accountRecordPersisted);
          return "complete";
        }
      }
      await sendResult(config, "manual_action_required", "mfa_already_enabled_without_recovery_capture");
      return "failed";
    }

    if (registrationOnboardingContinue()) return "onboarding";
    const activatedAt = Date.now();
    await sessionSet(SESSION_PHASE_KEY, `registration_mfa_toggle_activated:${activatedAt}`);
    const toggleActivation = await activateRegistrationMfaControl(config, {
      resolveCurrent: registrationMfaAuthenticatorToggle,
      isCommitted: () => (
        registrationMfaToggleIsOn()
        || ["registration_mfa_email_otp_step", "registration_mfa_setup"].includes(detectRegistrationMfaState())
      )
    });
    if (!toggleActivation.ok) {
      const reason = ["mfa_control_not_activated", "mfa_control_unavailable"].includes(toggleActivation.reason)
        ? "mfa_authenticator_toggle_not_activated"
        : toggleActivation.reason;
      await sendResult(config, "manual_action_required", reason);
      return "failed";
    }
    await sendState(
      config,
      "registration_mfa_settings",
      `mfa_toggle_activated_post_auth_ms_${Math.max(0, activatedAt - authenticatedAt)}`
    );
    updateMarker({
      state: "registration_mfa_settings",
      reason: `mfa_toggle_post_auth_ms_${Math.max(0, activatedAt - authenticatedAt)}`
    });

    const watch = createRegistrationTransitionWatch(
      config,
      "mfa_toggle",
      registrationTransitionTimeout(config, REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS)
    );
    while (Date.now() < watch.deadline && !automationOwnershipLost) {
      const phase = String(await sessionGet(SESSION_PHASE_KEY) || "");
      const state = registrationStateForPhase(phase);
      if (state === "registration_onboarding_step") return "onboarding";
      if (state === "registration_mfa_email_otp_step" || state === "registration_mfa_setup") {
        return "continuing";
      }
      await watch.check(state, phase);
      await sleep(TIMEOUTS.pollMs);
    }
    if (automationOwnershipLost) return "failed";
    await captureClaimScreenshot(config, "registration_mfa_settings", "mfa_post_toggle_state_timeout");
    await sendResult(config, "manual_action_required", "mfa_post_toggle_state_timeout");
    return "failed";
  }

  function registrationMfaSetupControls() {
    const legacy = renderedMatches([
      "#totp_otp",
      "input[name=\"totp_otp\"]"
    ]);
    if (legacy.length) {
      return legacy.length === 1
        ? {
            recognized: true,
            stage: "code",
            root: legacy[0].closest?.("[role=\"dialog\"],dialog[open]")
              || legacy[0].closest?.("form")?.parentElement
              || (typeof document !== "undefined" ? document : null),
            inputs: legacy
          }
        : { recognized: true, stage: "ambiguous", inputs: [] };
    }

    // auth.openai.com also exposes a generic one-time-code input for the email
    // challenge. Only classify the multi-screen authenticator flow while the
    // ChatGPT security surface is present.
    const settingsContext = typeof location !== "undefined"
      && location.origin === "https://chatgpt.com"
      && (
        location.pathname === "/settings/security"
        || Boolean(registrationMfaAuthenticatorToggle())
      );
    if (!settingsContext) {
      if (typeof document === "undefined") {
        return { recognized: false, stage: "none", inputs: [] };
      }
      const headingPatterns = [
        MFA_SETUP_INTRO_HEADING,
        MFA_SETUP_METHOD_HEADING,
        MFA_SETUP_CONNECT_HEADING,
        MFA_SETUP_COMPLETE_HEADING
      ];
      const authenticatorHeading = renderedMatches(["h1", "h2", "h3", "[role=\"heading\"]"])
        .some((heading) => headingPatterns.some((pattern) => pattern.test(elementText(heading))));
      return authenticatorHeading
        ? { recognized: true, stage: "ambiguous", inputs: [] }
        : { recognized: false, stage: "none", inputs: [] };
    }

    const dialogForHeading = (pattern) => {
      const roots = new Set();
      for (const heading of renderedMatches(["h1", "h2", "h3", "[role=\"heading\"]"])) {
        if (!pattern.test(elementText(heading))) continue;
        const root = heading.closest?.("[role=\"dialog\"],dialog[open]");
        if (root && rendered(root)) roots.add(root);
      }
      return [...roots];
    };
    const markers = [];
    const candidates = [];
    const addHeadingStage = (stage, pattern, actionPattern, extraCheck = () => true) => {
      const roots = dialogForHeading(pattern);
      markers.push(...roots);
      if (roots.length !== 1) return;
      const root = roots[0];
      const actions = renderedControlsByText(actionPattern, "button,[role=\"button\"]", root);
      if (actions.length === 1 && extraCheck(root)) {
        candidates.push({ recognized: true, stage, root, inputs: [], action: actions[0] });
      }
    };

    addHeadingStage("intro", MFA_SETUP_INTRO_HEADING, MFA_SETUP_CONTINUE);
    addHeadingStage("method", MFA_SETUP_METHOD_HEADING, MFA_SETUP_CONTINUE, (root) => (
      renderedControlsByText(MFA_SETUP_KEY, "button,[role=\"button\"]", root).length === 1
      && renderedControlsByText(MFA_SETUP_QR, "button,[role=\"button\"]", root).length === 1
    ));
    addHeadingStage("complete", MFA_SETUP_COMPLETE_HEADING, MFA_SETUP_FINISH);
    markers.push(...dialogForHeading(MFA_SETUP_CODE_HEADING));

    const backupAdd = renderedControlsByText(
      MFA_SETUP_BACKUP_ADD,
      "button,[role=\"button\"]"
    );
    const backupSkip = renderedControlsByText(
      MFA_SETUP_BACKUP_SKIP,
      "button,[role=\"button\"]"
    );
    if (backupAdd.length || backupSkip.length) {
      markers.push(...backupAdd, ...backupSkip);
      if (backupAdd.length === 1 && backupSkip.length === 1) {
        const surfaceFor = (element) => element.closest?.(
          "[role=\"dialog\"],dialog[open],main,[role=\"main\"],form"
        ) || document;
        const addRoot = surfaceFor(backupAdd[0]);
        const skipRoot = surfaceFor(backupSkip[0]);
        if (addRoot === skipRoot) {
          candidates.push({
            recognized: true,
            stage: "backup",
            root: skipRoot,
            inputs: [],
            action: backupSkip[0]
          });
        }
      }
    }

    const codeInputs = writableRenderedMatches([
      "input[name=\"verification-code\"][autocomplete=\"one-time-code\"]"
    ]);
    if (codeInputs.length) {
      const roots = new Set(codeInputs.map((input) =>
        input.closest?.("[role=\"dialog\"],dialog[open]")
        || input.closest?.("form")?.parentElement
      ).filter(Boolean));
      markers.push(...roots);
      if (codeInputs.length === 1 && roots.size === 1) {
        candidates.push({
          recognized: true,
          stage: "code",
          root: [...roots][0],
          inputs: codeInputs
        });
      }
    }

    if (!markers.length) return { recognized: false, stage: "none", inputs: [] };
    const unique = candidates.filter((candidate, index) => candidates.findIndex((other) =>
      other.stage === candidate.stage && other.root === candidate.root
    ) === index);
    return unique.length === 1
      ? unique[0]
      : { recognized: true, stage: "ambiguous", inputs: [] };
  }

  function registrationMfaSetupInput() {
    const { inputs } = registrationMfaSetupControls();
    return inputs.length === 1 && writableInput(inputs[0]) ? inputs[0] : null;
  }

  function registrationMfaSetupRoot(input) {
    // Use the same scoped dialog that identified this input. A native dialog
    // can contain a nested form whose parent excludes the heading/help button.
    const setup = registrationMfaSetupControls();
    if (setup.root && (!input || (setup.inputs.length === 1 && setup.inputs[0] === input))) return setup.root;
    return input?.closest?.("[role=\"dialog\"],dialog[open]")
      || input?.closest?.("form")?.parentElement
      || document;
  }

  function normalizedRegistrationMfaSecret(value) {
    const raw = String(value || "").trim();
    if (!/^[A-Z2-7][A-Z2-7\s-]{14,255}$/i.test(raw)) return "";
    const normalized = raw.replace(/[\s-]+/g, "").toUpperCase();
    return normalized.length >= 16 && normalized.length <= 256 && /^[A-Z2-7]+$/.test(normalized)
      ? normalized
      : "";
  }

  function registrationMfaSecret(root) {
    const candidates = new Set();
    const setup = registrationMfaSetupControls();
    const selectors = [
      "button[aria-label]",
      "[role=\"button\"][aria-label]",
      "code",
      "[data-testid*=\"secret\" i]"
    ];
    // The observed Key tab renders the setup key as one leaf span. Limit this
    // fallback to the uniquely classified method dialog; never scan page text.
    if (setup.stage === "method" && setup.root === root) selectors.push("span");
    for (const element of renderedMatches(selectors, root)) {
      if (element.tagName?.toLowerCase() === "span" && element.children?.length) continue;
      const secret = normalizedRegistrationMfaSecret(element.textContent || element.innerText || "");
      if (secret) candidates.add(secret);
    }
    return candidates.size === 1 ? [...candidates][0] : "";
  }

  async function waitForRegistrationMfaSecret(root, timeoutMs, config) {
    const watch = createRegistrationTransitionWatch(config, "mfa_secret", timeoutMs);
    while (Date.now() < watch.deadline && !automationOwnershipLost) {
      if (registrationOnboardingContinue()) return "";
      const currentInput = registrationMfaSetupInput();
      const currentRoot = currentInput ? registrationMfaSetupRoot(currentInput) : root;
      const secret = registrationMfaSecret(currentRoot);
      if (secret) return secret;
      await watch.check("registration_mfa_setup", "registration_mfa_secret_pending");
      await sleep(100);
    }
    return "";
  }

  function registrationMfaToggleIsOn() {
    const toggle = registrationMfaAuthenticatorToggle();
    return Boolean(
      toggle
      && (
        toggle.getAttribute?.("aria-checked") === "true"
        || toggle.getAttribute?.("data-state") === "checked"
      )
    );
  }

  function registrationMfaSecretRevealControl(root, diagnostic = null) {
    const observed = diagnostic || {};
    observed.reason = "root_unavailable";
    if (!root?.querySelectorAll) return null;
    const setup = registrationMfaSetupControls();
    if (setup.stage === "method" && setup.root === root) {
      const matches = renderedControlsByText(MFA_SETUP_KEY, "button,[role=\"button\"]", root);
      observed.scanMatches = matches.length;
      observed.routeAllowed = location.origin === "https://chatgpt.com";
      observed.rootMatches = true;
      observed.reason = matches.length === 1
        ? "method_key_match"
        : matches.length > 1
          ? "ambiguous_control"
          : "control_missing";
      return matches.length === 1 ? matches[0] : null;
    }
    const exact = renderedControlsByText(
      MFA_SETUP_MANUAL_KEY,
      "button,[role=\"button\"]",
      root
    );
    observed.legacyMatches = exact.length;
    if (exact.length === 1) {
      observed.reason = "legacy_match";
      return exact[0];
    }
    // The supplied console snapshot reports exactly one scan-help button.
    // Its kind is a semantic category, not a data-testid. Accept that category
    // only in the confirmed authenticator dialog, never on the whole page.
    const input = registrationMfaSetupInput();
    observed.inputAvailable = Boolean(input);
    observed.documentRoot = root === document;
    observed.rootMatches = Boolean(input && root === registrationMfaSetupRoot(input));
    observed.routeAllowed = location.origin === "https://chatgpt.com" && location.pathname === "/settings/security";
    observed.headingCount = renderedControlsByText(
        /^Connect your authenticator app$/iu,
        "h1,h2,h3,[role=\"heading\"]",
        root
      ).length;
    if (!observed.inputAvailable || observed.documentRoot || !observed.rootMatches
      || !observed.routeAllowed || observed.headingCount !== 1) {
      observed.reason = "context_not_ready";
      return null;
    }
    const matches = renderedControlsByText(/scan|quét|สแกน/iu, "button,[role=\"button\"]", root);
    observed.scanMatches = matches.length;
    observed.reason = matches.length === 1 ? "scoped_match" : matches.length > 1 ? "ambiguous_control" : "control_missing";
    return matches.length === 1 ? matches[0] : null;
  }

  function logRegistrationMfaRevealDiagnostic(config, stage, diagnostic = {}) {
    // Allowlisted enums, counts and booleans only. Never include DOM text,
    // attributes, input values, setup keys, raw exceptions or target tokens.
    const stages = ["waiting", "ready", "timeout", "onboarding", "ownership_lost", "key_visible", "activation_finished"];
    const reasons = ["root_unavailable", "legacy_match", "context_not_ready", "scoped_match",
      "ambiguous_control", "control_missing", "control_disabled", "control_unavailable",
      "already_revealed", "activation_refused", "activation_issued", "deadline_expired",
      "method_key_match"];
    const record = {
      helperVersion: HELPER_VERSION,
      stage: stages.includes(stage) ? stage : "unknown",
      reason: reasons.includes(diagnostic.reason) ? diagnostic.reason : "unknown"
    };
    for (const key of ["legacyMatches", "scanMatches", "headingCount", "elapsedMs", "polls"]) {
      if (Number.isFinite(diagnostic[key])) record[key] = Math.max(0, Math.min(60000, Math.round(diagnostic[key])));
    }
    for (const key of ["inputAvailable", "documentRoot", "rootMatches", "routeAllowed", "connected", "rendered", "disabled", "ariaDisabled"]) {
      if (typeof diagnostic[key] === "boolean") record[key] = diagnostic[key];
    }
    try { console.info(`GLA_MFA_REVEAL_V1:${JSON.stringify(record)}`); } catch { /* Diagnostics are optional. */ }
    const notes = `mfa_reveal:${Object.entries(record).filter(([key]) => key !== "helperVersion")
      .map(([key, value]) => `${key}=${value}`).join(";")}`;
    try { void sendState(config, "registration_mfa_setup", notes).catch(() => undefined); }
    catch { /* Reporting cannot change readiness or cause a second dispatch. */ }
  }

  async function waitForRegistrationMfaReveal(config, initialRoot) {
    const startedAt = Date.now();
    const deadline = startedAt + registrationTransitionTimeout(
      config,
      REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS
    );
    let polls = 0, diagnostic = { reason: "root_unavailable" };
    while (true) {
      if (automationOwnershipLost) return { stage: "ownership_lost", diagnostic };
      if (registrationOnboardingContinue()) return { stage: "onboarding", diagnostic };
      if (Date.now() >= deadline) return { stage: "timeout", diagnostic: {
        ...diagnostic, reason: polls ? diagnostic.reason : "deadline_expired",
        elapsedMs: Date.now() - startedAt, polls
      } };
      const input = registrationMfaSetupInput();
      const root = input ? registrationMfaSetupRoot(input) : initialRoot;
      // A manual reveal or rerender may have committed while waiting. Do not
      // activate a QR toggle again if the key is already displayed.
      const secret = registrationMfaSecret(root);
      if (secret && input) return { stage: "key_visible", secret, input, root,
        diagnostic: { reason: "already_revealed", elapsedMs: Date.now() - startedAt, polls } };
      diagnostic = {};
      const control = registrationMfaSecretRevealControl(root, diagnostic);
      Object.assign(diagnostic, {
        connected: Boolean(control?.isConnected), rendered: Boolean(control && rendered(control)),
        disabled: Boolean(control?.disabled), ariaDisabled: control?.getAttribute?.("aria-disabled") === "true",
        elapsedMs: Date.now() - startedAt, polls: ++polls
      });
      if (control) {
        if (!diagnostic.connected || !diagnostic.rendered) diagnostic.reason = "control_unavailable";
        else if (diagnostic.disabled || diagnostic.ariaDisabled) diagnostic.reason = "control_disabled";
        else return { stage: "ready", control, input, root, diagnostic };
      }
      if (polls === 1) logRegistrationMfaRevealDiagnostic(config, "waiting", diagnostic);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { stage: "timeout", diagnostic };
      await sleep(Math.min(100, remaining));
    }
  }

  function registrationMfaSetupAction(stage) {
    const setup = registrationMfaSetupControls();
    return setup.stage === stage && setup.action?.isConnected !== false && rendered(setup.action)
      ? setup.action
      : null;
  }

  async function waitForRegistrationMfaSetupStage(stages, timeoutMs, config) {
    const wanted = new Set(stages);
    const watch = createRegistrationTransitionWatch(config, "mfa_setup_stage", timeoutMs);
    while (Date.now() < watch.deadline && !automationOwnershipLost) {
      if (registrationOnboardingContinue()) return { stage: "onboarding", inputs: [] };
      const setup = registrationMfaSetupControls();
      if (setup.recognized && wanted.has(setup.stage)) return setup;
      await watch.check("registration_mfa_setup", `registration_mfa_setup_${setup.stage || "unknown"}`);
      await sleep(100);
    }
    return null;
  }

  async function prepareRegistrationMfaMultiStep(config) {
    let setup = registrationMfaSetupControls();
    let secret = "";
    const stillAuthorized = () => !automationOwnershipLost && !registrationOnboardingContinue()
      && (!Number.isFinite(config.registrationExpiresAt) || Date.now() < config.registrationExpiresAt);

    if (setup.stage === "intro") {
      await sessionSet(SESSION_PHASE_KEY, "registration_mfa_setup_intro_dispatched");
      const activated = await activateRegistrationElement(
        setup.action,
        REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
        () => registrationMfaSetupAction("intro"),
        stillAuthorized,
        "registration_mfa_setup_intro_continue"
      );
      if (!activated) {
        await sendResult(config, "manual_action_required", "mfa_setup_intro_continue_unavailable");
        return null;
      }
      setup = await waitForRegistrationMfaSetupStage(
        ["method", "code"],
        registrationTransitionTimeout(config, REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS),
        config
      );
      if (setup?.stage === "onboarding") return { stage: "onboarding" };
    }

    if (setup?.stage === "method") {
      let root = setup.root;
      secret = registrationMfaSecret(root);
      if (!secret) {
        const reveal = registrationMfaSecretRevealControl(root);
        await sessionSet(SESSION_PHASE_KEY, "registration_mfa_setup_key_dispatched");
        const activated = await activateRegistrationElement(
          reveal,
          REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
          () => {
            const current = registrationMfaSetupControls();
            return current.stage === "method"
              ? registrationMfaSecretRevealControl(current.root)
              : null;
          },
          stillAuthorized,
          "registration_mfa_setup_key"
        );
        if (!activated) {
          await sendResult(config, "manual_action_required", "mfa_setup_key_control_unavailable");
          return null;
        }
        secret = await waitForRegistrationMfaSecret(
          root,
          registrationTransitionTimeout(config, REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS),
          config
        );
      }
      if (!secret) {
        await sendResult(config, "manual_action_required", "mfa_setup_key_unavailable");
        return null;
      }

      setup = registrationMfaSetupControls();
      root = setup.stage === "method" ? setup.root : root;
      await sessionSet(SESSION_PHASE_KEY, "registration_mfa_setup_method_dispatched");
      const activated = await activateRegistrationElement(
        registrationMfaSetupAction("method"),
        REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
        () => registrationMfaSetupAction("method"),
        stillAuthorized,
        "registration_mfa_setup_method_continue"
      );
      if (!activated) {
        secret = "";
        await sendResult(config, "manual_action_required", "mfa_setup_method_continue_unavailable");
        return null;
      }
      setup = await waitForRegistrationMfaSetupStage(
        ["code"],
        registrationTransitionTimeout(config, REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS),
        config
      );
      if (setup?.stage === "onboarding") {
        secret = "";
        return { stage: "onboarding" };
      }
    }

    if (setup?.stage !== "code" || setup.inputs.length !== 1 || !secret) {
      secret = "";
      await sendResult(config, "manual_action_required", "mfa_setup_multistep_transition_unavailable");
      return null;
    }
    return { stage: "code", input: setup.inputs[0], root: setup.root, secret, multiStep: true };
  }

  async function skipRegistrationMfaBackupMethod(config) {
    const setup = registrationMfaSetupControls();
    if (setup.stage !== "backup") return false;
    await sessionSet(SESSION_PHASE_KEY, "registration_mfa_backup_method_dispatched");
    const activated = await activateRegistrationElement(
      setup.action,
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
      () => registrationMfaSetupAction("backup"),
      () => !automationOwnershipLost,
      "registration_mfa_backup_method_skip"
    );
    if (!activated) {
      await sendResult(config, "manual_action_required", "mfa_backup_method_skip_unavailable");
      return false;
    }
    const watch = createRegistrationTransitionWatch(
      config,
      "mfa_backup_method",
      registrationTransitionTimeout(config, REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS)
    );
    while (Date.now() < watch.deadline && !automationOwnershipLost) {
      const current = registrationMfaSetupControls();
      if (current.stage !== "backup") {
        await sessionSet(SESSION_PHASE_KEY, "registration_mfa_verifying");
        return true;
      }
      await watch.check("registration_mfa_setup", "registration_mfa_backup_method_pending");
      await sleep(100);
    }
    if (!automationOwnershipLost) {
      await sendResult(config, "manual_action_required", "mfa_backup_method_transition_timeout");
    }
    return false;
  }

  async function finishRegistrationMfaProviderDialog(config) {
    const setup = registrationMfaSetupControls();
    if (setup.stage !== "complete") return false;
    await sessionSet(SESSION_PHASE_KEY, "registration_mfa_finish_dispatched");
    const activated = await activateRegistrationElement(
      setup.action,
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
      () => registrationMfaSetupAction("complete"),
      () => !automationOwnershipLost,
      "registration_mfa_finish"
    );
    if (!activated) {
      await sendResult(config, "manual_action_required", "mfa_finish_control_unavailable");
      return false;
    }
    const watch = createRegistrationTransitionWatch(config, "mfa_finish", registrationTransitionTimeout(config, 8_000));
    while (Date.now() < watch.deadline && !automationOwnershipLost) {
      const current = registrationMfaSetupControls();
      if (current.stage !== "complete") {
        await sessionSet(SESSION_PHASE_KEY, "registration_mfa_verifying_multistep");
        return true;
      }
      await watch.check("registration_mfa_setup", "registration_mfa_finish_pending");
      await sleep(100);
    }
    if (!automationOwnershipLost) {
      await sendResult(config, "manual_action_required", "mfa_finish_transition_timeout");
    }
    return false;
  }

  async function submitRegistrationMfaSetup(config) {
    if (registrationOnboardingContinue()) return "onboarding";
    let initialSetup = registrationMfaSetupControls();
    if (["backup", "complete"].includes(initialSetup.stage)) {
      const recoveryStage = initialSetup.stage;
      const transitionCompleted = initialSetup.stage === "backup"
        ? await skipRegistrationMfaBackupMethod(config)
        : await finishRegistrationMfaProviderDialog(config);
      if (!transitionCompleted) return false;
      let stableChecks = 0;
      const deadline = Date.now() + registrationTransitionTimeout(config, 5_000);
      while (Date.now() < deadline && !automationOwnershipLost) {
        stableChecks = registrationMfaToggleIsOn() ? stableChecks + 1 : 0;
        if (stableChecks >= 3) break;
        await sleep(100);
      }
      if (stableChecks < 3) {
        await sendResult(config, "manual_action_required", "mfa_completion_toggle_not_stable");
        return false;
      }
      const completion = await completeRegistrationMfaEnrollment(config);
      if (!completion.ok) {
        await sendResult(config, "manual_action_required", "mfa_completion_bridge_rejected");
        return false;
      }
      await sessionSet(SESSION_PHASE_KEY, "registration_mfa_verified");
      await sendState(
        config,
        "registration_mfa_setup",
        recoveryStage === "backup"
          ? "mfa_verified_after_backup_recovery"
          : "mfa_verified_after_finish_recovery"
      );
      await sendRegistrationSuccess(config, completion.accountRecordPersisted);
      return true;
    }

    let prepared = null;
    if (["intro", "method"].includes(initialSetup.stage)) {
      prepared = await prepareRegistrationMfaMultiStep(config);
      if (prepared?.stage === "onboarding") return "onboarding";
      if (!prepared) return false;
    }
    let input = prepared?.input || registrationMfaSetupInput();
    if (!input) {
      await sendResult(config, "manual_action_required", "mfa_setup_input_unavailable");
      return false;
    }
    let root = prepared?.root || registrationMfaSetupRoot(input);
    let secret = prepared?.secret || registrationMfaSecret(root);
    if (!secret) {
      const readiness = await waitForRegistrationMfaReveal(config, root);
      logRegistrationMfaRevealDiagnostic(config, readiness.stage, readiness.diagnostic);
      if (readiness.stage === "onboarding") return "onboarding";
      if (readiness.stage === "ownership_lost") return false;
      if (readiness.secret) secret = readiness.secret;
      if (!secret && readiness.stage !== "ready") {
        await sendResult(config, "manual_action_required", "mfa_manual_secret_control_not_ready");
        return false;
      }
      if (!secret) {
        const activated = await activateRegistrationElement(
          readiness.control,
          REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
          () => {
            const currentInput = registrationMfaSetupInput();
            const currentRoot = registrationMfaSetupRoot(currentInput);
            const diagnostic = {};
            const current = registrationMfaSecretRevealControl(currentRoot, diagnostic);
            logRegistrationMfaRevealDiagnostic(config, "ready", diagnostic);
            return current;
          },
          () => !automationOwnershipLost && !registrationOnboardingContinue()
            && (!Number.isFinite(config.registrationExpiresAt) || Date.now() < config.registrationExpiresAt)
        );
        logRegistrationMfaRevealDiagnostic(config, "activation_finished", {
          reason: activated ? "activation_issued" : "activation_refused"
        });
        if (!activated) {
          await sendResult(config, "manual_action_required", "mfa_manual_secret_activation_refused");
          return false;
        }
        secret = await waitForRegistrationMfaSecret(
          readiness.root,
          registrationTransitionTimeout(config, REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS),
          config
        );
      }
    }
    if (automationOwnershipLost) return false;
    if (registrationOnboardingContinue()) {
      secret = "";
      return "onboarding";
    }
    input = registrationMfaSetupInput();
    root = registrationMfaSetupRoot(input);
    if (!secret || !input) {
      secret = "";
      await sendResult(config, "manual_action_required", "mfa_setup_controls_unavailable");
      return false;
    }

    const minimumMfaValidityMs = (6 * maximumDelayMs(REGISTRATION_MFA_CHARACTER_DELAY_RANGE_MS))
      + maximumDelayMs(REGISTRATION_MFA_FIELD_SETTLE_DELAY_RANGE_MS)
      + maximumDelayMs(REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS)
      + 3_000;
    let enrollmentRequests = 1;
    let enrollmentReceivedAt = Date.now();
    let enrollment = await requestRegistrationMfaEnrollment(config, secret);
    if (enrollment?.validForMs > 0 && enrollment.validForMs < minimumMfaValidityMs) {
      await sleep(enrollment.validForMs + 150);
      enrollment.code = "";
      enrollmentRequests += 1;
      enrollmentReceivedAt = Date.now();
      enrollment = await requestRegistrationMfaEnrollment(config, secret);
    }
    if (!enrollment || !/^\d{6}$/.test(enrollment.code)
      || enrollment.validForMs < minimumMfaValidityMs) {
      if (enrollment) enrollment.code = "";
      secret = "";
      await sendResult(config, "manual_action_required", "mfa_totp_generation_unavailable");
      return false;
    }
    // Diagnostics are not on the critical path of a 30-second TOTP window.
    void sendState(config, "registration_mfa_setup", "mfa_totp_ready").catch(() => undefined);
    if (registrationOnboardingContinue()) {
      enrollment.code = "";
      return "onboarding";
    }
    input = registrationMfaSetupInput();
    if (!input) {
      enrollment.code = "";
      await sendResult(config, "manual_action_required", "mfa_setup_input_replaced_before_totp");
      return false;
    }
    const verificationBudgetMs = maximumDelayMs(REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS) + 3_000;
    while (true) {
      if (!(await fillRegistrationInput(input, enrollment.code, {
        characterDelayMs: REGISTRATION_MFA_CHARACTER_DELAY_RANGE_MS,
        fieldSettleDelayMs: REGISTRATION_MFA_FIELD_SETTLE_DELAY_RANGE_MS
      }))) {
        enrollment.code = "";
        secret = "";
        await sendResult(config, "manual_action_required", "mfa_totp_input_unavailable");
        return false;
      }
      const remainingMs = enrollment.validForMs - Math.max(0, Date.now() - enrollmentReceivedAt);
      if (remainingMs >= verificationBudgetMs) break;
      enrollment.code = "";
      if (enrollmentRequests >= 2) {
        secret = "";
        await sendResult(config, "manual_action_required", "mfa_totp_window_expired_before_submit");
        return false;
      }
      await sleep(Math.max(0, remainingMs) + 150);
      enrollmentRequests += 1;
      enrollmentReceivedAt = Date.now();
      enrollment = await requestRegistrationMfaEnrollment(config, secret);
      if (!enrollment || !/^\d{6}$/.test(enrollment.code)
        || enrollment.validForMs < minimumMfaValidityMs) {
        if (enrollment) enrollment.code = "";
        secret = "";
        await sendResult(config, "manual_action_required", "mfa_totp_generation_unavailable");
        return false;
      }
      input = registrationMfaSetupInput();
      if (!input) {
        enrollment.code = "";
        secret = "";
        await sendResult(config, "manual_action_required", "mfa_setup_input_replaced_before_totp");
        return false;
      }
    }
    secret = "";
    enrollment.code = "";
    const multiStepSetup = prepared?.multiStep === true;
    await sessionSet(
      SESSION_PHASE_KEY,
      multiStepSetup ? "registration_mfa_verifying_multistep" : "registration_mfa_verifying"
    );
    void sendState(config, "registration_mfa_setup", "mfa_totp_entered").catch(() => undefined);
    const currentVerify = () => {
      const currentInput = registrationMfaSetupInput();
      const currentRoot = registrationMfaSetupRoot(currentInput);
      return registrationSubmitIn(currentInput?.form || currentInput?.closest?.("form") || currentRoot)
        || singleRenderedControlByText(
          /^(?:Verify|Xác minh|ตรวจสอบ)$/iu,
          "button,[role=\"button\"]",
          currentRoot
        );
    };
    const verify = currentVerify();
    if (!(await activateRegistrationElement(
      verify,
      REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
      currentVerify
    ))) {
      await sendResult(config, "manual_action_required", "mfa_verify_control_unavailable");
      return false;
    }
    await sendState(config, "registration_mfa_setup", "mfa_totp_submitted");

    const watch = createRegistrationTransitionWatch(
      config,
      "mfa_verify",
      registrationTransitionTimeout(config, REGISTRATION_MFA_NETWORK_READY_TIMEOUT_MS)
    );
    let stableVerifiedChecks = 0;
    let providerFinishCompleted = !multiStepSetup;
    while (Date.now() < watch.deadline && !automationOwnershipLost) {
      if (registrationOnboardingContinue()) return "onboarding";
      const activeSetup = registrationMfaSetupControls();
      if (activeSetup.stage === "backup") {
        if (!(await skipRegistrationMfaBackupMethod(config))) return false;
        providerFinishCompleted = true;
        stableVerifiedChecks = 0;
        continue;
      }
      if (activeSetup.stage === "complete") {
        if (!(await finishRegistrationMfaProviderDialog(config))) return false;
        providerFinishCompleted = true;
        stableVerifiedChecks = 0;
        continue;
      }
      const setupInputGone = !registrationMfaSetupInput();
      const toggleOn = registrationMfaToggleIsOn();
      const setupDialogGone = !activeSetup.recognized;
      stableVerifiedChecks = setupInputGone && setupDialogGone && toggleOn && providerFinishCompleted
        ? stableVerifiedChecks + 1
        : 0;
      if (stableVerifiedChecks >= 3) {
        const completion = await completeRegistrationMfaEnrollment(config);
        if (!completion.ok) {
          await sendResult(config, "manual_action_required", "mfa_completion_bridge_rejected");
          return false;
        }
        await sessionSet(SESSION_PHASE_KEY, "registration_mfa_verified");
        await sendState(config, "registration_mfa_setup", "mfa_verified");
        await sendRegistrationSuccess(config, completion.accountRecordPersisted);
        return true;
      }
      if (!setupInputGone && INVALID_TOTP.test(visibleErrorText())) {
        await sendResult(config, "invalid_totp", "mfa_totp_rejected");
        return false;
      }
      await watch.check("registration_mfa_setup", "registration_mfa_verifying");
      await sleep(100);
    }
    if (automationOwnershipLost) return false;
    await sendResult(config, "manual_action_required", "mfa_verification_timeout");
    return false;
  }

  function registrationKeyEvent(type, character) {
    const keyCode = character.codePointAt(0) || 0;
    return new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      key: character,
      keyCode,
      which: keyCode,
      charCode: type === "keypress" ? keyCode : 0
    });
  }

  async function fillRegistrationInput(input, value, options = {}) {
    if (!writableInput(input)) return false;
    const expected = String(value ?? "");
    if (!expected) return false;
    const characterDelayMs = options.characterDelayMs ?? REGISTRATION_CHARACTER_DELAY_RANGE_MS;
    const fieldSettleDelayMs = options.fieldSettleDelayMs ?? REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS;
    try {
      const trusted = await fillTrustedInput(input, expected, characterDelayMs, fieldSettleDelayMs, true);
      if (trusted !== null) return trusted;
      input.scrollIntoView?.({ block: "center", inline: "center", behavior: "instant" });
      input.focus({ preventScroll: true });
      if (!setNativeInputValue(input, "")) return false;
      input.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        composed: true,
        data: null,
        inputType: "deleteContentBackward"
      }));
      const nativeDateInput = String(input.getAttribute?.("type") || "").toLowerCase() === "date";
      let typed = "";
      for (const character of expected) {
        if (!writableInput(input)) return false;
        input.dispatchEvent(registrationKeyEvent("keydown", character));
        input.dispatchEvent(registrationKeyEvent("keypress", character));
        const beforeInput = new InputEvent("beforeinput", {
          bubbles: true,
          cancelable: true,
          composed: true,
          data: character,
          inputType: "insertText"
        });
        if (!input.dispatchEvent(beforeInput)) {
          input.dispatchEvent(registrationKeyEvent("keyup", character));
          return false;
        }
        typed += character;
        if (!nativeDateInput || typed === expected) {
          if (!setNativeInputValue(input, typed)) return false;
        }
        input.dispatchEvent(new InputEvent("input", {
          bubbles: true,
          composed: true,
          data: character,
          inputType: "insertText"
        }));
        input.dispatchEvent(registrationKeyEvent("keyup", character));
        await Promise.resolve();
        if (!writableInput(input) || (!nativeDateInput && input.value !== typed)) return false;
        await sleepRandomDelay(characterDelayMs);
      }
      input.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      input.blur?.();
      input.focus?.();
      return await waitForCommittedInputValue(input, expected, fieldSettleDelayMs)
        && writableInput(input);
    } catch {
      return false;
    }
  }

  function formattedRegistrationBirthdate(input, isoBirthdate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoBirthdate);
    if (!match) return "";
    const [, year, month, day] = match;
    const type = String(input?.getAttribute?.("type") || "").toLowerCase();
    const placeholder = String(input?.getAttribute?.("placeholder") || "").toLowerCase();
    if (type === "date") return `${year}-${month}-${day}`;
    if (placeholder.includes("mm") && placeholder.includes("dd")) {
      return placeholder.indexOf("mm") < placeholder.indexOf("dd")
        ? `${month}/${day}/${year}`
        : `${day}/${month}/${year}`;
    }
    return `${year}-${month}-${day}`;
  }

  function formattedRegistrationAge(isoBirthdate, now = new Date()) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoBirthdate);
    if (!match) return "";
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    let age = now.getUTCFullYear() - year;
    const currentMonth = now.getUTCMonth() + 1;
    const currentDay = now.getUTCDate();
    if (currentMonth < month || (currentMonth === month && currentDay < day)) age -= 1;
    return Number.isInteger(age) && age >= 0 && age <= 130 ? String(age) : "";
  }

  function registrationDateSegmentKind(element) {
    const explicitType = [
      element?.getAttribute?.("data-type"),
      element?.getAttribute?.("data-segment"),
      element?.getAttribute?.("data-segment-type")
    ].map((value) => String(value || "").trim().toLowerCase()).find(Boolean);
    if (["day", "month", "year"].includes(explicitType)) return explicitType;

    const accessibleName = String(element?.getAttribute?.("aria-label") || "")
      .split(/[,，]/u, 1)[0]
      .trim();
    if (/^(?:day|ngày|วัน)$/iu.test(accessibleName)) return "day";
    if (/^(?:month|tháng|เดือน)$/iu.test(accessibleName)) return "month";
    if (/^(?:year|năm|ปี)$/iu.test(accessibleName)) return "year";

    const maximum = Number(element?.getAttribute?.("aria-valuemax"));
    if (maximum === 12) return "month";
    if (maximum >= 28 && maximum <= 31) return "day";
    if (maximum > 31) return "year";
    return "";
  }

  function registrationDateSegments() {
    const groups = { day: [], month: [], year: [] };
    for (const element of renderedMatches(SELECTORS.registrationDateSegment)) {
      const kind = registrationDateSegmentKind(element);
      if (kind) groups[kind].push(element);
    }
    const recognizedCount = groups.day.length + groups.month.length + groups.year.length;
    const complete = groups.day.length === 1
      && groups.month.length === 1
      && groups.year.length === 1;
    const ambiguous = groups.day.length > 1
      || groups.month.length > 1
      || groups.year.length > 1
      || (recognizedCount > 0 && !complete);
    return {
      day: complete ? groups.day[0] : null,
      month: complete ? groups.month[0] : null,
      year: complete ? groups.year[0] : null,
      complete,
      ambiguous
    };
  }

  function registrationSegmentedDateValues(segments, isoBirthdate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoBirthdate);
    if (!match || !segments.complete) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (
      !Number.isInteger(year)
      || !Number.isInteger(month)
      || !Number.isInteger(day)
      || year < 1
      || year > 9999
      || month < 1
      || month > 12
      || day < 1
      || day > 31
    ) return null;
    return { day: String(day), month: String(month), year: String(year) };
  }

  function registrationSegmentValue(element) {
    const ariaValueRaw = element?.getAttribute?.("aria-valuenow");
    if (ariaValueRaw !== null && ariaValueRaw !== undefined && String(ariaValueRaw).trim()) {
      const ariaValue = Number(ariaValueRaw);
      if (Number.isFinite(ariaValue)) return ariaValue;
    }
    const textValueRaw = String(element?.textContent || "").replace(/[^0-9]/g, "");
    if (!textValueRaw) return NaN;
    const textValue = Number(textValueRaw);
    return Number.isFinite(textValue) ? textValue : NaN;
  }

  async function fillRegistrationSegmentedBirthdate(config, isoBirthdate) {
    const segments = registrationDateSegments();
    const values = registrationSegmentedDateValues(segments, isoBirthdate);
    if (!values) return false;
    const alreadyMatches = registrationSegmentValue(segments.day) === Number(values.day)
      && registrationSegmentValue(segments.month) === Number(values.month)
      && registrationSegmentValue(segments.year) === Number(values.year);
    if (!alreadyMatches) {
      const response = await sendRuntime("gla_chatgpt_registration_birthdate_input", {
        ...basePayload(config, "registration_profile_step"),
        type: "registration-birthdate-input"
      }, config.port);
      if (response?.ok !== true) return false;
    }
    const deadline = Date.now() + 2_000;
    do {
      const refreshed = registrationDateSegments();
      if (
        refreshed.complete
        && registrationSegmentValue(refreshed.day) === Number(values.day)
        && registrationSegmentValue(refreshed.month) === Number(values.month)
        && registrationSegmentValue(refreshed.year) === Number(values.year)
      ) return true;
      await sleep(50);
    } while (Date.now() < deadline);
    return false;
  }

  async function focusProfileBrowserWindowOnce(config) {
    const response = await sendRuntime("gla_chatgpt_registration_window_activation", {
      ...basePayload(config, "password_step"),
      type: "registration-window-activation",
      action: "activate_once",
      focusedBefore: document.hasFocus(),
      visibilityBefore: document.visibilityState === "visible" ? "visible" : "hidden"
    }, config.port);
    return response?.ok === true;
  }

  function normalizeRegistrationAction(value) {
    if (!value || typeof value !== "object") return null;
    const action = {
      id: String(value.id || ""),
      step: String(value.step || ""),
      status: String(value.status || ""),
      sourceState: String(value.sourceState || ""),
      createdAt: Number(value.createdAt)
    };
    const spec = registrationActionSpec(action.step);
    if (!/^[a-f0-9-]{36}$/i.test(action.id)
      || !spec
      || !["intent", "dispatched"].includes(action.status)
      || action.sourceState !== spec.sourceState
      || !Number.isFinite(action.createdAt)
      || action.createdAt <= 0) return null;
    return action;
  }

  function registrationActionSpec(step) {
    const specs = {
      email_submit: {
        sourceState: "registration_email_step",
        dispatchedPhase: "registration_email_dispatched",
        submittedPhase: "registration_email_submitted",
        expectedStates: [
          "registration_password_choice", "registration_password_step", "registration_otp_step",
          "manual_action_required", "registration_account_exists", "registration_invalid_input"
        ],
        timeoutMs: TIMEOUTS.passwordStepMs
      },
      password_submit: {
        sourceState: "registration_password_step",
        dispatchedPhase: "registration_password_dispatched",
        submittedPhase: "registration_password_submitted",
        expectedStates: [
          "registration_otp_step", "registration_password_error_page", "manual_action_required",
          "registration_account_exists", "registration_invalid_input"
        ],
        timeoutMs: TIMEOUTS.totpStepMs
      },
      otp_submit: {
        sourceState: "registration_otp_step",
        dispatchedPhase: "registration_otp_dispatched",
        submittedPhase: "registration_otp_submitted",
        expectedStates: [
          "registration_profile_step", "logged_in", "manual_action_required",
          "registration_otp_expired", "invalid_totp"
        ],
        timeoutMs: TIMEOUTS.finalSuccessMs
      },
      profile_submit: {
        sourceState: "registration_profile_step",
        dispatchedPhase: "registration_profile_dispatched",
        submittedPhase: "registration_profile_submitted",
        expectedStates: [
          "registration_onboarding_step", "logged_in", "manual_action_required",
          "registration_invalid_input"
        ],
        timeoutMs: TIMEOUTS.finalSuccessMs
      }
    };
    return specs[step] || null;
  }

  async function storedRegistrationAction() {
    const raw = await sessionGet(SESSION_REGISTRATION_ACTION_KEY);
    if (raw === undefined || raw === null) return null;
    const action = normalizeRegistrationAction(raw);
    if (!action) await sessionRemove(SESSION_REGISTRATION_ACTION_KEY);
    return action;
  }

  async function persistRegistrationAction(action) {
    const normalized = normalizeRegistrationAction(action);
    if (!normalized) return false;
    await sessionSet(SESSION_REGISTRATION_ACTION_KEY, normalized);
    const stored = normalizeRegistrationAction(await sessionGet(SESSION_REGISTRATION_ACTION_KEY));
    return stored?.id === normalized.id && stored.status === normalized.status;
  }

  async function beginRegistrationAction(step) {
    if (await storedRegistrationAction()) return null;
    const spec = registrationActionSpec(step);
    if (!spec) return null;
    const action = {
      id: crypto.randomUUID(), step, status: "intent",
      sourceState: spec.sourceState, createdAt: Date.now()
    };
    return await persistRegistrationAction(action) ? action : null;
  }

  async function clearRegistrationAction(action) {
    const current = await storedRegistrationAction();
    if (!current || current.id !== action.id) return false;
    await sessionRemove(SESSION_REGISTRATION_ACTION_KEY);
    return !(await storedRegistrationAction());
  }

  async function markRegistrationActionDispatched(action) {
    const spec = registrationActionSpec(action.step);
    if (!spec) return false;
    const dispatched = { ...action, status: "dispatched" };
    const persisted = await persistRegistrationAction(dispatched);
    await sessionSet(SESSION_PHASE_KEY, spec.dispatchedPhase);
    return persisted;
  }

  async function confirmRegistrationAction(action, state) {
    const spec = registrationActionSpec(action.step);
    if (!spec || !spec.expectedStates.includes(state)) return false;
    await sessionSet(SESSION_PHASE_KEY, spec.submittedPhase);
    const confirmedPhase = await sessionGet(SESSION_PHASE_KEY);
    if (confirmedPhase !== spec.submittedPhase) return false;
    return clearRegistrationAction(action);
  }

  async function reconcileRegistrationAction(config, action) {
    const spec = registrationActionSpec(action.step);
    if (!spec) return "manual_action_required";
    let phase = String(await sessionGet(SESSION_PHASE_KEY) || "");
    if (action.status === "dispatched" && phase !== spec.dispatchedPhase && phase !== spec.submittedPhase) {
      await sessionSet(SESSION_PHASE_KEY, spec.dispatchedPhase);
      phase = spec.dispatchedPhase;
    }
    let state = registrationStateForPhase(phase);
    if (!spec.expectedStates.includes(state)) {
      state = await waitForRegistrationState(
        spec.expectedStates,
        registrationTransitionTimeout(config, spec.timeoutMs),
        { config, action: action.step, returnLastOnTimeout: true }
      );
    }
    if (spec.expectedStates.includes(state)) {
      const confirmed = await confirmRegistrationAction(action, state);
      await sendState(
        config,
        state,
        confirmed
          ? `registration_${action.step}_confirmed:${action.id.slice(-8)}`
          : `registration_${action.step}_confirmation_persist_failed:${action.id.slice(-8)}`
      );
    }
    return state;
  }

  async function runRegistration(config) {
    const deadline = Number.isFinite(config.registrationExpiresAt)
      ? config.registrationExpiresAt
      : Date.now() + REGISTRATION_JOB_TIMEOUT_MS;
    config.registrationExpiresAt = deadline;
    let phase = String(await sessionGet(SESSION_PHASE_KEY) || "");
    let state = registrationStateForPhase(phase);
    let lastStateSent = "";
    let otpRetries = Number.isInteger(Number(config.registrationOtpRetryCount))
      ? Math.max(0, Number(config.registrationOtpRetryCount))
      : 0;
    let maxRetries = Number.isInteger(Number(config.registrationMaxRetries))
      ? Math.max(0, Math.min(5, Number(config.registrationMaxRetries)))
      : 0;
    let waitingForResentOtp = false;
    let lastControlUnavailableState = "";
    let unknownSince = state === "unknown" ? Date.now() : 0;
    let unknownDiagnosticCaptured = false;
    let onboardingClicks = 0;

    while (Date.now() < deadline && !automationOwnershipLost) {
      phase = String(await sessionGet(SESSION_PHASE_KEY) || phase || "");
      const pendingAction = typeof storedRegistrationAction === "function"
        ? await storedRegistrationAction()
        : null;
      if (pendingAction) {
        state = await reconcileRegistrationAction(config, pendingAction);
        phase = String(await sessionGet(SESSION_PHASE_KEY) || phase || "");
        continue;
      }
      if (waitingForResentOtp && (state === "invalid_totp" || state === "registration_otp_expired")) {
        state = "registration_otp_step";
      }
      if (state === "registration_password_error_page") {
        await sleep(REGISTRATION_PASSWORD_ERROR_RECOVERY_DELAY_MS);
        phase = String(await sessionGet(SESSION_PHASE_KEY) || phase || "");
        if (!isRegistrationPasswordErrorPage(phase)) {
          state = registrationStateForPhase(phase);
          continue;
        }
        const reloadCount = registrationPasswordErrorReloadCount();
        if (reloadCount >= REGISTRATION_PASSWORD_ERROR_MAX_RELOADS) {
          lastManualActionReason = "registration_password_error_page_repeated";
          state = "manual_action_required";
          continue;
        }
        const nextReloadCount = reloadCount + 1;
        setRegistrationPasswordErrorReloadCount(nextReloadCount);
        await sendState(
          config,
          "proxy_or_page_slow",
          `registration_password_error_reload_${nextReloadCount}`
        );
        location.reload();
        return;
      }
      if (state === "unknown" || state === "proxy_or_page_slow") {
        const observed = registrationStateForPhase(phase);
        if (observed !== "unknown") {
          unknownSince = 0;
          unknownDiagnosticCaptured = false;
          state = observed;
          continue;
        }
        if (!unknownSince) unknownSince = Date.now();
        if (!unknownDiagnosticCaptured && Date.now() - unknownSince >= 10_000) {
          unknownDiagnosticCaptured = true;
          const screenshot = await captureClaimScreenshot(config, "unknown", "registration_unknown_dom");
          await sendState(
            config,
            "unknown",
            screenshot?.ok
              ? `registration_unknown_screenshot:${String(screenshot.screenshotPath || "").slice(-96)}`
              : `registration_unknown_screenshot_failed:${String(screenshot?.reason || "unknown").slice(0, 64)}`
          );
          await sendState(config, "unknown", `registration_unknown_dom:${registrationDomSignature()}`);
        }
        if ([
          "registration_profile_submitted",
          "registration_otp_submitted",
          "registration_onboarding_submitted"
        ].includes(phase)) {
          if (lastStateSent !== "registration_waiting_auth") {
            await sendState(config, "registration_waiting_auth", "waiting_for_authenticated_dom");
            lastStateSent = "registration_waiting_auth";
          }
        } else if (lastStateSent !== "unknown") {
          await sendState(config, "unknown", "waiting_for_registration_dom");
          lastStateSent = "unknown";
        }
        await sleep(TIMEOUTS.pollMs);
        state = registrationStateForPhase(phase);
        continue;
      }

      if (
        state === "logged_in"
        && ![
          "registration_profile_submitted",
          "registration_otp_submitted",
          "registration_onboarding_submitted"
        ].includes(phase)
        && !phase.startsWith("registration_mfa_")
      ) {
        const stableUntil = Date.now() + REGISTRATION_FRESH_PROFILE_AUTH_STABILITY_MS;
        while (Date.now() < stableUntil && !automationOwnershipLost) {
          await sleep(250);
          const observed = registrationStateForPhase(phase);
          if (observed !== "logged_in") {
            state = observed;
            break;
          }
        }
        if (state !== "logged_in") continue;
      }

      if (lastStateSent !== state) {
        const domEvidence = logRegistrationDomEvidence(state, phase);
        const stateDelivery = await sendState(
          config,
          state,
          state === "manual_action_required"
            ? `manual_action:${lastManualActionReason || "unknown"}`
            : "registration_state_detected",
          domEvidence
        );
        if (stateDelivery?.ok !== true) {
          await sleep(TIMEOUTS.pollMs);
          state = registrationStateForPhase(phase);
          continue;
        }
        lastStateSent = state;
      }

      if (state === "logged_in") {
        const isMfaResumePhase = phase.startsWith("registration_mfa_");
        if (![
          "registration_profile_submitted",
          "registration_otp_submitted",
          "registration_onboarding_submitted"
        ].includes(phase) && !isMfaResumePhase) {
          await sendResult(config, "manual_action_required", "registration_profile_not_fresh");
          return;
        }
        const authenticatedAt = Date.now();
        if (phase !== "registration_onboarding_submitted" && !isMfaResumePhase) {
          const stabilityDeadline = Date.now() + REGISTRATION_ONBOARDING_STABILITY_MS;
          while (Date.now() < stabilityDeadline) {
            await sleep(100);
            const stabilized = registrationStateForPhase(phase);
            if (stabilized === "registration_onboarding_step") {
              state = stabilized;
              await sendState(
                config,
                state,
                `registration_onboarding_detected_post_auth_ms_${Math.max(0, Date.now() - authenticatedAt)}`
              );
              lastStateSent = state;
              break;
            }
            if (stabilized === "manual_action_required" || stabilized === "registration_invalid_input") {
              state = stabilized;
              break;
            }
          }
          if (state !== "logged_in") continue;
          await sendState(
            config,
            "registration_waiting_auth",
            `registration_onboarding_not_observed_post_auth_ms_${Math.max(0, Date.now() - authenticatedAt)}`
          );
          lastStateSent = "registration_waiting_auth";
        }
        const mfaEntry = await openRegistrationMfaSettings(config, authenticatedAt);
        if (mfaEntry === "onboarding") {
          state = "registration_onboarding_step";
          continue;
        }
        if (mfaEntry === "complete") return;
        if (mfaEntry !== "continuing") return;
        phase = String(await sessionGet(SESSION_PHASE_KEY) || phase || "");
        state = registrationStateForPhase(phase);
        continue;
      }
      if (state === "manual_action_required") {
        await captureClaimScreenshot(config, state, `manual_action:${lastManualActionReason || "unknown"}`);
        await sendResult(config, state, `manual_action:${lastManualActionReason || "unknown"}`);
        return;
      }
      if (state === "registration_onboarding_step") {
        if (onboardingClicks >= REGISTRATION_ONBOARDING_MAX_CLICKS) {
          await sendResult(config, "manual_action_required", "registration_onboarding_repeat_limit");
          return;
        }
        const onboardingContinue = registrationOnboardingContinue()
          || singleRenderedControlByText(
          /^(?:Continue|Tiếp tục|ดำเนินการต่อ)$/iu,
          "button,[role=\"button\"]"
        );
        if (!onboardingContinue) {
          if (lastControlUnavailableState !== state) {
            await sendState(config, "unknown", "registration_onboarding_controls_unavailable");
            lastControlUnavailableState = state;
          }
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        lastControlUnavailableState = "";
        onboardingClicks += 1;
        const resumePhase = phase.startsWith("registration_mfa_")
          ? phase
          : "registration_onboarding_submitted";
        await sessionSet(SESSION_PHASE_KEY, resumePhase);
        phase = resumePhase;
        if (!(await activateRegistrationElement(
          onboardingContinue,
          REGISTRATION_BUTTON_DELAY_RANGE_MS,
          registrationOnboardingContinue
        ))) {
          state = "unknown";
          continue;
        }
        await sendState(config, "registration_waiting_auth", "registration_onboarding_submitted");
        const sameControlDeadline = Date.now() + 5_000;
        while (
          Date.now() < sameControlDeadline
          && onboardingContinue.isConnected
          && rendered(onboardingContinue)
        ) {
          await sleep(100);
        }
        if (onboardingContinue.isConnected && rendered(onboardingContinue)) {
          await sendState(config, "registration_onboarding_step", "registration_onboarding_click_not_committed");
          state = "registration_onboarding_step";
          await sleep(TIMEOUTS.pollMs);
          continue;
        }
        state = await waitForRegistrationState(
          [
            "registration_onboarding_step",
            "registration_mfa_email_otp_step",
            "registration_mfa_setup",
            "logged_in",
            "manual_action_required",
            "registration_invalid_input"
          ],
          REGISTRATION_ONBOARDING_DRAIN_MS,
          { returnLastOnTimeout: true }
        );
        continue;
      }
      if (state === "registration_mfa_email_otp_step") {
        const input = singleWritableBySelector([
          "input[name=\"code\"]",
          "input[autocomplete=\"one-time-code\"]"
        ]);
        const submit = registrationContinueButton(input);
        if (!input || !submit) {
          if (lastControlUnavailableState !== state) {
            await sendState(config, "unknown", "mfa_email_otp_controls_unavailable");
            lastControlUnavailableState = state;
          }
          await sleep(TIMEOUTS.pollMs);
          phase = String(await sessionGet(SESSION_PHASE_KEY) || phase || "");
          state = registrationStateForPhase(phase);
          continue;
        }
        lastControlUnavailableState = "";
        if (phase === "registration_mfa_email_otp_submitted") {
          state = await waitForRegistrationState(
            ["registration_mfa_setup", "logged_in"],
            registrationTransitionTimeout(config, TIMEOUTS.totpStepMs),
            { config, action: "mfa_email_otp_submit" }
          );
          continue;
        }
        if (phase !== "registration_mfa_email_otp_requested") {
          await sessionSet(SESSION_PHASE_KEY, "registration_mfa_email_otp_requested");
          phase = "registration_mfa_email_otp_requested";
          await sendState(config, state, "mfa_email_otp_requested");
        }
        const otp = await requestRegistrationOtp(config, state);
        if (otp.kind === "terminal" || otp.kind === "job_unavailable") {
          await sessionSet(
            SESSION_PHASE_KEY,
            otp.kind === "terminal" ? "registration_provider_terminal" : "registration_job_unavailable"
          );
          updateMarker({
            state: otp.kind === "terminal" ? "provider_error" : "registration_job_unavailable",
            reason: otp.reason
          });
          return;
        }
        if (otp.kind === "retrying" || otp.kind === "unavailable") {
          updateMarker({
            state: otp.kind === "retrying" ? "registration_waiting_otp" : "waiting_for_bridge_or_nonce",
            reason: otp.reason
          });
        }
        if (otp.kind !== "available" || !/^\d{4,12}$/.test(otp.code)) {
          await sleep(TIMEOUTS.pollMs);
          phase = String(await sessionGet(SESSION_PHASE_KEY) || phase || "");
          state = registrationStateForPhase(phase);
          continue;
        }
        if (!(await fillRegistrationInput(input, otp.code, {
          characterDelayMs: REGISTRATION_MFA_CHARACTER_DELAY_RANGE_MS,
          fieldSettleDelayMs: REGISTRATION_MFA_FIELD_SETTLE_DELAY_RANGE_MS
        }))) {
          otp.code = "";
          state = "unknown";
          continue;
        }
        otp.code = "";
        await sessionSet(SESSION_PHASE_KEY, "registration_mfa_email_otp_submitted");
        phase = "registration_mfa_email_otp_submitted";
        if (!(await activateRegistrationElement(
          submit,
          REGISTRATION_MFA_BUTTON_DELAY_RANGE_MS,
          () => registrationContinueButton(singleWritableBySelector([
            "input[name=\"code\"]",
            "input[autocomplete=\"one-time-code\"]"
          ]))
        ))) {
          state = "unknown";
          continue;
        }
        state = await waitForRegistrationState(
          ["registration_mfa_setup", "logged_in"],
          registrationTransitionTimeout(config, TIMEOUTS.totpStepMs),
          { config, action: "mfa_email_otp_submit" }
        );
        continue;
      }
      if (state === "registration_mfa_setup") {
        const mfaSetup = await submitRegistrationMfaSetup(config);
        if (mfaSetup === "onboarding") {
          state = "registration_onboarding_step";
          continue;
        }
        return;
      }
      if (state === "registration_account_exists" || state === "registration_invalid_input") {
        await sendResult(config, state, "registration_form_rejected");
        return;
      }
      if (state === "registration_signup_home") {
        state = await activateRegistrationSignupEntry(config);
        continue;
      }
      if (state === "registration_email_step") {
        if (["registration_email_dispatched", "registration_email_submitted"].includes(phase)) {
          state = await waitForRegistrationState(
            registrationActionSpec("email_submit").expectedStates,
            registrationTransitionTimeout(config, TIMEOUTS.passwordStepMs),
            { config, action: "email_submit", returnLastOnTimeout: true }
          );
          continue;
        }
        // A resumed auth document can restore its email input while ChatGPT's
        // known cookie dialog still owns the modal focus. Recheck only when
        // that exact consent dialog is present, before requesting any data.
        const hasRegistrationCookieConsent = typeof document !== "undefined"
          && document.querySelectorAll("dialog[data-cookie-consent]:modal").length > 0;
        if (hasRegistrationCookieConsent) {
          const consentDismissed = await dismissRegistrationCookieConsent();
          const consentState = detectRegistrationState();
          if (!consentDismissed) {
            if (consentState !== "manual_action_required") {
              lastManualActionReason = "registration_cookie_consent_not_dismissed";
            }
            state = "manual_action_required";
            continue;
          }
          if (consentState !== "registration_email_step") {
            state = consentState;
            continue;
          }
        }
        const input = singleWritableBySelector(SELECTORS.registrationEmailInput);
        const submit = registrationContinueButton(input);
        if (!input || !submit) {
          if (lastControlUnavailableState !== state) {
            await sendState(config, "unknown", "registration_email_controls_unavailable");
            lastControlUnavailableState = state;
          }
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        lastControlUnavailableState = "";
        const data = await requestRegistrationData(config, state);
        if (!data?.email) {
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        maxRetries = data.maxRetries;
        if (!(await fillRegistrationInput(input, data.email))) {
          data.password = "";
          await sendState(config, "unknown", "registration_email_controls_unavailable");
          state = "unknown";
          continue;
        }
        data.password = "";
        const emailAction = await beginRegistrationAction("email_submit");
        if (!emailAction) {
          await sendState(config, "unknown", "registration_email_action_not_persisted");
          state = "unknown";
          continue;
        }
        if (!(await activateRegistrationElement(
          submit,
          REGISTRATION_BUTTON_DELAY_RANGE_MS,
          () => registrationContinueButton(singleWritableBySelector(SELECTORS.registrationEmailInput)),
          null,
          emailAction.id
        ))) {
          await clearRegistrationAction(emailAction);
          state = "unknown";
          continue;
        }
        await markRegistrationActionDispatched(emailAction);
        state = await reconcileRegistrationAction(config, { ...emailAction, status: "dispatched" });
        continue;
      }
      if (state === "registration_password_choice") {
        const currentPasswordBranch = () => singleRenderedControlByText(
          REGISTRATION_PASSWORD_CHOICE,
          "button,[role=\"button\"],a,[role=\"link\"]"
        );
        const branch = currentPasswordBranch();
        if (!branch || !(await activateRegistrationElement(
          branch,
          REGISTRATION_BUTTON_DELAY_RANGE_MS,
          currentPasswordBranch
        ))) {
          await sendState(config, "unknown", "registration_password_branch_unavailable");
          state = "unknown";
          continue;
        }
        state = await waitForRegistrationState(
          ["registration_password_step", "manual_action_required", "registration_invalid_input"],
          registrationTransitionTimeout(config, TIMEOUTS.passwordStepMs),
          { config, action: "password_choice", returnLastOnTimeout: true }
        );
        continue;
      }
      if (state === "registration_password_step") {
        const input = singleWritableBySelector(SELECTORS.registrationPasswordInput);
        if (!input) {
          if (lastControlUnavailableState !== state) {
            await sendState(config, "unknown", "registration_password_controls_unavailable");
            lastControlUnavailableState = state;
          }
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        lastControlUnavailableState = "";
        // This form may render long AFTER a reopened document boots. Persisted
        // phase alone does not prove this new document has submitted its form.
        if (phase === "registration_password_submitted" && !registrationPasswordSubmittedInDocument && input.value === "") {
          phase = "registration_password_step";
          await sessionSet(SESSION_PHASE_KEY, phase);
        }
        if (["registration_password_dispatched", "registration_password_submitted"].includes(phase)) {
          state = await waitForRegistrationState([
            "registration_otp_step",
            "registration_password_error_page",
            "manual_action_required",
            "registration_account_exists",
            "registration_invalid_input"
          ], registrationTransitionTimeout(config, TIMEOUTS.totpStepMs), { config, action: "password_submit", returnLastOnTimeout: true });
          if (state === "registration_password_step") {
            lastManualActionReason = "registration_password_submit_no_transition";
            state = "manual_action_required";
          }
          continue;
        }
        const data = await requestRegistrationData(config, state);
        if (!data?.password) {
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        maxRetries = data.maxRetries;
        if (!["registration_password_dispatched", "registration_password_submitted"].includes(phase)) {
          clearRegistrationPasswordErrorReloadCount();
        }
        let password = data.password;
        data.password = "";
        const filled = await fillInput(input, password, {
          characterDelayMs: REGISTRATION_CHARACTER_DELAY_RANGE_MS,
          fieldSettleDelayMs: REGISTRATION_FIELD_SETTLE_DELAY_RANGE_MS
        });
        if (!filled) {
          password = "";
          await sendState(config, "unknown", "registration_password_controls_unavailable");
          state = "unknown";
          continue;
        }
        const refreshedInput = singleWritableBySelector(SELECTORS.registrationPasswordInput);
        if (!refreshedInput || refreshedInput.value !== password) {
          password = "";
          await sendState(config, "unknown", "registration_password_controls_changed_before_submit");
          state = "unknown";
          continue;
        }
        await sleepRandomDelay(REGISTRATION_BUTTON_DELAY_RANGE_MS);
        const delayedInput = singleWritableBySelector(SELECTORS.registrationPasswordInput);
        if (!delayedInput || delayedInput.value !== password) {
          password = "";
          await sendState(config, "unknown", "registration_password_controls_changed_before_submit");
          state = "unknown";
          continue;
        }
        const passwordAction = await beginRegistrationAction("password_submit");
        if (!passwordAction) {
          password = "";
          await sendState(config, "unknown", "registration_password_action_not_persisted");
          state = "unknown";
          continue;
        }
        password = "";
        if (!(await submitCurrentStep(delayedInput, "password_step", false, passwordAction.id))) {
          await clearRegistrationAction(passwordAction);
          lastManualActionReason = "registration_password_submit_control_unavailable";
          state = "manual_action_required";
          continue;
        }
        registrationPasswordSubmittedInDocument = true;
        await markRegistrationActionDispatched(passwordAction);
        state = await reconcileRegistrationAction(config, { ...passwordAction, status: "dispatched" });
        continue;
      }
      if (state === "registration_otp_step") {
        clearRegistrationPasswordErrorReloadCount();
        const input = singleWritableBySelector(SELECTORS.registrationOtpInput);
        const submit = registrationContinueButton(input);
        if (!input || !submit) {
          if (lastControlUnavailableState !== state) {
            await sendState(
              config,
              "unknown",
              `registration_otp_controls_unavailable:${registrationDomSignature()}`
            );
            lastControlUnavailableState = state;
          }
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        lastControlUnavailableState = "";
        if (["registration_otp_dispatched", "registration_otp_submitted"].includes(phase)) {
          state = await waitForRegistrationState([
            "registration_profile_step",
            "logged_in",
            "manual_action_required",
            "registration_otp_expired",
            "invalid_totp"
          ], registrationTransitionTimeout(config, TIMEOUTS.finalSuccessMs), { config, action: "otp_submit" });
          continue;
        }
        if (phase === "registration_waiting_resent_otp") {
          const resendState = await sendState(config, state, "otp_resend_requested");
          if (!resendState?.ok) {
            await sleep(TIMEOUTS.pollMs);
            continue;
          }
          otpRetries = Number.isInteger(Number(resendState.registrationOtpRetryCount))
            ? Math.max(otpRetries, Number(resendState.registrationOtpRetryCount))
            : otpRetries;
          await sessionSet(SESSION_PHASE_KEY, "registration_waiting_resent_otp_acknowledged");
          phase = "registration_waiting_resent_otp_acknowledged";
        }
        const otp = await requestRegistrationOtp(config);
        if (otp.kind === "terminal" || otp.kind === "job_unavailable") {
          await sessionSet(
            SESSION_PHASE_KEY,
            otp.kind === "terminal" ? "registration_provider_terminal" : "registration_job_unavailable"
          );
          updateMarker({
            state: otp.kind === "terminal" ? "provider_error" : "registration_job_unavailable",
            reason: otp.reason
          });
          return;
        }
        if (otp.kind === "retrying" || otp.kind === "unavailable") {
          updateMarker({
            state: otp.kind === "retrying" ? "registration_waiting_otp" : "waiting_for_bridge_or_nonce",
            reason: otp.reason
          });
        }
        if (otp.kind !== "available" || !/^\d{4,12}$/.test(otp.code)) {
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        waitingForResentOtp = false;
        const filled = await fillRegistrationInput(input, otp.code);
        otp.code = "";
        if (!filled) {
          await sendState(
            config,
            "unknown",
            `registration_otp_controls_unavailable:${registrationDomSignature()}`
          );
          state = "unknown";
          continue;
        }
        const otpAction = await beginRegistrationAction("otp_submit");
        if (!otpAction) {
          await sendState(config, "unknown", "registration_otp_action_not_persisted");
          state = "unknown";
          continue;
        }
        if (!(await activateRegistrationElement(
          submit,
          REGISTRATION_BUTTON_DELAY_RANGE_MS,
          () => registrationContinueButton(singleWritableBySelector(SELECTORS.registrationOtpInput)),
          null,
          otpAction.id
        ))) {
          await clearRegistrationAction(otpAction);
          state = "unknown";
          continue;
        }
        await markRegistrationActionDispatched(otpAction);
        state = await reconcileRegistrationAction(config, { ...otpAction, status: "dispatched" });
        continue;
      }
      if (state === "invalid_totp" || state === "registration_otp_expired") {
        if (otpRetries >= maxRetries) {
          await sendResult(config, state, "registration_otp_retries_exhausted");
          return;
        }
        const currentResend = () => singleRenderedControlByText(
          /^(?:Resend email|ส่งอีเมลซ้ำ)$/iu,
          "button,[role=\"button\"]"
        );
        const resend = currentResend();
        if (!resend || !(await activateRegistrationElement(
          resend,
          REGISTRATION_BUTTON_DELAY_RANGE_MS,
          currentResend
        ))) {
          await sendResult(config, state, "registration_otp_resend_unavailable");
          return;
        }
        otpRetries += 1;
        waitingForResentOtp = true;
        await sessionSet(SESSION_PHASE_KEY, "registration_waiting_resent_otp");
        const resendState = await sendState(config, "registration_otp_step", "otp_resend_requested");
        if (!resendState?.ok) {
          state = "unknown";
          continue;
        }
        otpRetries = Number.isInteger(Number(resendState.registrationOtpRetryCount))
          ? Math.max(otpRetries, Number(resendState.registrationOtpRetryCount))
          : otpRetries;
        await sessionSet(SESSION_PHASE_KEY, "registration_waiting_resent_otp_acknowledged");
        state = "registration_otp_step";
        continue;
      }
      if (state === "registration_profile_step") {
        if (["registration_profile_dispatched", "registration_profile_submitted"].includes(phase)) {
          state = await waitForRegistrationState(
            registrationActionSpec("profile_submit").expectedStates,
            registrationTransitionTimeout(config, TIMEOUTS.finalSuccessMs),
            { config, action: "profile_submit", returnLastOnTimeout: true }
          );
          continue;
        }
        const nameInput = singleWritableBySelector(SELECTORS.registrationProfileNameInput);
        const birthdateInput = singleWritableBySelector(SELECTORS.registrationBirthdateInput);
        const ageInput = singleWritableBySelector(SELECTORS.registrationAgeInput);
        const segmentedDate = registrationDateSegments();
        const profileDateVariantCount = Number(Boolean(birthdateInput))
          + Number(Boolean(ageInput))
          + Number(segmentedDate.complete);
        const submit = registrationContinueButton(nameInput);
        if (
          !nameInput
          || profileDateVariantCount !== 1
          || segmentedDate.ambiguous
          || !submit
        ) {
          if (lastControlUnavailableState !== state) {
            await sendState(config, "unknown", "registration_profile_controls_unavailable");
            lastControlUnavailableState = state;
          }
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        lastControlUnavailableState = "";
        const data = await requestRegistrationData(config, state);
        if (!data?.fullName || !data.birthdate) {
          if (data) data.password = "";
          await sleep(TIMEOUTS.pollMs);
          state = detectRegistrationState();
          continue;
        }
        const profileDateValue = birthdateInput
          ? formattedRegistrationBirthdate(birthdateInput, data.birthdate)
          : ageInput
            ? formattedRegistrationAge(data.birthdate)
            : "";
        const profileDateInput = birthdateInput || ageInput;
        const filledName = await fillRegistrationInput(nameInput, data.fullName);
        const filledDate = segmentedDate.complete
          ? await fillRegistrationSegmentedBirthdate(config, data.birthdate)
          : Boolean(
            profileDateValue
            && profileDateInput
            && await fillRegistrationInput(profileDateInput, profileDateValue)
          );
        const filled = filledName && filledDate;
        data.password = "";
        if (!filled) {
          await sendState(config, "unknown", "registration_profile_controls_unavailable");
          state = "unknown";
          continue;
        }
        const profileAction = await beginRegistrationAction("profile_submit");
        if (!profileAction) {
          await sendState(config, "unknown", "registration_profile_action_not_persisted");
          state = "unknown";
          continue;
        }
        if (!(await activateRegistrationElement(
          submit,
          REGISTRATION_BUTTON_DELAY_RANGE_MS,
          () => registrationContinueButton(singleWritableBySelector(SELECTORS.registrationProfileNameInput)),
          null,
          profileAction.id
        ))) {
          await clearRegistrationAction(profileAction);
          state = "unknown";
          continue;
        }
        await markRegistrationActionDispatched(profileAction);
        state = await reconcileRegistrationAction(config, { ...profileAction, status: "dispatched" });
        continue;
      }

      await sleep(TIMEOUTS.pollMs);
      state = detectRegistrationState();
    }

    if (automationOwnershipLost) return;
    await captureClaimScreenshot(config, "proxy_or_page_slow", "registration_deadline_exceeded");
    return sendResult(config, "proxy_or_page_slow", "registration_recovery_window_elapsed");
  }

  async function runLogin(config) {
    const deadline = Number.isFinite(config.loginExpiresAt)
      ? config.loginExpiresAt
      : Date.now() + LOGIN_JOB_TIMEOUT_MS;
    config.loginExpiresAt = deadline;
    const cookieRecovery = { attempts: 0 };
    await diagnoseLoginWorkerVersion(config, cookieRecovery, "unknown");
    let state = await waitForState([
      "logged_in",
      "logged_out_home",
      "email_step",
      "email_verification_step",
      "password_step",
      "totp_step",
      "offer_prompt",
      "manual_action_required",
      "invalid_credentials",
      "invalid_totp"
    ], TIMEOUTS.extensionBootMs, loginStateWaitOptions(config, cookieRecovery, { returnLastOnTimeout: true }));
    let totpRetryUsed = false;
    let lastStateSent = "";

    while (Date.now() < deadline && (config.loginUntilStopped !== true || !automationOwnershipLost)) {
      if (!state || state === "unknown" || state === "proxy_or_page_slow") {
        state = await waitForState([
          "logged_in",
          "logged_out_home",
          "email_step",
          "email_verification_step",
          "password_step",
          "totp_step",
          "offer_prompt",
          "manual_action_required",
          "invalid_credentials",
          "invalid_totp"
        ], 30000, loginStateWaitOptions(config, cookieRecovery, { returnLastOnTimeout: true }));
        if (state === "unknown" || state === "proxy_or_page_slow") {
          if (lastStateSent !== state) {
            await sendState(config, state, "waiting_for_actionable_page");
            lastStateSent = state;
          }
          await sleep(TIMEOUTS.pollMs);
          continue;
        }
      }

      if (state === "manual_action_required") {
        const authLoginRoute = typeof location !== "undefined"
          && ((location.hostname === "chatgpt.com" && location.pathname === "/auth/login")
            || (location.hostname === "auth.openai.com" && /^\/log-in(?:\/|$)/.test(location.pathname)));
        if (authLoginRoute) {
          const currentText = typeof visibleText === "function" ? visibleText() : "";
          const hard = typeof HARD_MANUAL_CHALLENGES !== "undefined"
            ? HARD_MANUAL_CHALLENGES.find(([reason, pattern]) =>
                ["human_verification", "security_review", "email_verification"].includes(reason)
                && pattern.test(currentText))
            : undefined;
          if (hard) {
            lastManualActionReason = hard[0];
          } else if (!lastManualActionReason || lastManualActionReason === "unknown"
            || lastManualActionReason === "alternate_auth_method_without_login_field") {
            const suppressed = String(lastManualActionReason || "unknown").replace(/[^a-z0-9_-]/gi, "").slice(0, 64) || "unknown";
            await sendState(config, "unknown", `auth_login_manual_suppressed:${suppressed}`);
            state = "unknown";
            lastStateSent = "";
            await sleep(TIMEOUTS.pollMs);
            continue;
          }
        }
      }

      const observedManualReason = state === "manual_action_required"
        ? (lastManualActionReason || "unknown")
        : "";

      if (lastStateSent !== state) {
        await sendState(
          config,
          state,
          state === "manual_action_required"
            ? `manual_action:${observedManualReason}${observedManualReason === "payment_confirmation" ? `;${loginTransitionSnapshot()}` : ""}`
            : "resume_detected_current_page"
        );
        lastStateSent = state;
      }

      if (state === "logged_in") {
        const nextState = await finishLoggedIn(config);
        if (nextState === "done") return;
        state = nextState || "unknown";
        continue;
      }
      if (state === "offer_prompt") {
        if (!config.loginLaunchReady) {
          await sendState(config, "launch_ready", "login_launch_ready");
          config.loginLaunchReady = true;
        }
        const nextState = await finishLoggedIn(config);
        if (nextState === "done") return;
        state = nextState || "unknown";
        continue;
      }
      if (state === "manual_action_required" || state === "invalid_credentials") {
        await sendResult(
          config,
          state,
          state === "manual_action_required"
            ? `manual_action:${observedManualReason}${observedManualReason === "payment_confirmation" ? `;${loginTransitionSnapshot()}` : ""}`
            : undefined
        );
        return;
      }
      if (state === "invalid_totp") {
        if (!totpRetryUsed) {
          totpRetryUsed = true;
          state = "totp_step";
          continue;
        }
        await sendResult(config, "invalid_totp");
        return;
      }
      if (state === "logged_out_home") {
        if (!config.loginLaunchReady) {
          await sendState(config, "launch_ready", "login_launch_ready");
          config.loginLaunchReady = true;
        }
        state = await activateLoginHome(config, cookieRecovery);
        if (state === "login_button_missing") {
          await sendState(config, "unknown", `${state}_retrying`);
          state = "unknown";
          await sleep(TIMEOUTS.pollMs);
        }
        continue;
      }
      if (state === "email_step") {
        if (!config.loginLaunchReady) {
          await sendState(config, "launch_ready", "login_launch_ready");
          config.loginLaunchReady = true;
        }
        state = await fillEmailStep(config, cookieRecovery);
        if (["account_not_available", "email_input_missing", "email_submit_failed", "automation_receipt_failed"].includes(state)) {
          await sendState(config, "unknown", `${state}_retrying`);
          state = "unknown";
          await sleep(TIMEOUTS.pollMs);
        }
        continue;
      }
      if (state === "email_verification_step") {
        state = await continueLoginWithPassword(config, cookieRecovery);
        if (state === "unknown") await sleep(TIMEOUTS.pollMs);
        continue;
      }
      if (state === "password_step") {
        if (!config.loginLaunchReady) {
          await sendState(config, "launch_ready", "login_launch_ready");
          config.loginLaunchReady = true;
        }
        state = await fillPasswordStep(config, cookieRecovery);
        if (["password_not_available", "password_input_missing", "password_submit_failed", "automation_receipt_failed"].includes(state)) {
          await sendState(config, "unknown", `${state}_retrying`);
          state = "unknown";
          await sleep(TIMEOUTS.pollMs);
        }
        continue;
      }
      if (state === "totp_step") {
        if (!config.loginLaunchReady) {
          await sendState(config, "launch_ready", "login_launch_ready");
          config.loginLaunchReady = true;
        }
        state = await fillTotpStep(config, totpRetryUsed, cookieRecovery);
        if (["totp_input_missing", "totp_submit_failed", "automation_receipt_failed"].includes(state)) {
          await sendState(config, "unknown", `${state}_retrying`);
          state = "unknown";
          await sleep(TIMEOUTS.pollMs);
        }
        if (state === "totp_code_unavailable") {
          await sendResult(config, "invalid_totp", state);
          return;
        }
        continue;
      }

      await sleep(TIMEOUTS.pollMs);
      state = detectState();
    }

    if (config.loginUntilStopped === true && automationOwnershipLost) return;
    return sendResult(config, "proxy_or_page_slow", "login_recovery_window_elapsed");
  }

  let runInProgress = false;
  let runCompleted = false;
  let staleNonceAwaitingReplacement = "";
  let scheduled = false;
  let scheduledRunTimer = null;
  let triggersDisposed = false;
  let disposeTriggers = null;
  let lastHref = location.href;
  let lastBridgeRetryAt = 0;
  let activeConfig = null;
  let terminalLoginObservation = null;
  let presencePollInProgress = false;
  let loginWatchObservedHref = location.href;
  let loginWatchObservedState = "";
  let loginWatchProgressAt = Date.now();
  let loginReloadInProgress = false;
  let loginWatchJobKey = "";

  function resetLoginUrlWatchProgress() {
    loginWatchObservedHref = location.href;
    loginWatchObservedState = activeConfig?.mode === "login" ? detectState() : "";
    loginWatchProgressAt = Date.now();
  }

  function loginUrlReloadStillValid({ active, currentNonce, scheduledNonce, href, scheduledHref,
    state, scheduledState, terminal }) {
    return active
      && currentNonce === scheduledNonce
      && href === scheduledHref
      && state === scheduledState
      && !terminal;
  }

  function loginUrlReloadBudgetShouldClear({ jobEnded, previousJobKey, currentJobKey }) {
    return jobEnded || Boolean(previousJobKey && currentJobKey && previousJobKey !== currentJobKey);
  }

  function maybeReloadStalledLoginUrl() {
    if (loginReloadInProgress) return;
    const active = Boolean(
      activeConfig?.mode === "login"
      && activeConfig?.nonce
      && activeConfig.loginLaunchHeld !== true
      && !runCompleted
      && !automationOwnershipLost
    );
    const state = active ? detectState() : "";
    const terminal = ["logged_in", "offer_prompt", "manual_action_required", "invalid_credentials", "invalid_totp"].includes(state);
    const jobKey = active ? opaqueLoginWatchKey(String(activeConfig.nonce)) : "";
    if (loginUrlReloadBudgetShouldClear({
      jobEnded: false,
      previousJobKey: loginWatchJobKey,
      currentJobKey: jobKey
    })) clearLoginUrlReloadState();
    if (jobKey) loginWatchJobKey = jobKey;
    const reloadCount = active ? readLoginUrlReloadCount(jobKey) : 0;
    const decision = loginUrlStallDecision({
      active,
      terminal,
      href: location.href,
      observedHref: loginWatchObservedHref,
      state,
      observedState: loginWatchObservedState,
      elapsedMs: Date.now() - loginWatchProgressAt,
      reloadCount
    });
    if (decision === "inactive") {
      resetLoginUrlWatchProgress();
      return;
    }
    if (decision === "progress") {
      resetLoginUrlWatchProgress();
      return;
    }
    if (decision === "wait") return;
    if (decision === "limit") {
      updateMarker({ state, reason: "login_url_stall_reload_limit" });
      loginWatchProgressAt = Date.now();
      return;
    }
    const nextReloadCount = reloadCount + 1;
    if (!writeLoginUrlReloadCount(jobKey, nextReloadCount)) {
      updateMarker({ state, reason: "login_url_stall_storage_unavailable" });
      loginWatchProgressAt = Date.now();
      return;
    }
    loginReloadInProgress = true;
    updateMarker({ state, reason: `login_url_stall_reload_${nextReloadCount}` });
    void sendState(activeConfig, "unknown", `login_url_stall_reload_${nextReloadCount}`).catch(() => undefined);
    const scheduledNonce = String(activeConfig.nonce);
    const scheduledHref = location.href;
    const scheduledState = state;
    setTimeout(() => {
      const currentActive = Boolean(
        activeConfig?.mode === "login"
        && activeConfig?.nonce
        && activeConfig.loginLaunchHeld !== true
        && !runCompleted
        && !automationOwnershipLost
      );
      const currentState = currentActive ? detectState() : "";
      const currentTerminal = ["logged_in", "offer_prompt", "manual_action_required", "invalid_credentials", "invalid_totp"].includes(currentState);
      if (!loginUrlReloadStillValid({
        active: currentActive,
        currentNonce: String(activeConfig?.nonce || ""),
        scheduledNonce,
        href: location.href,
        scheduledHref,
        state: currentState,
        scheduledState,
        terminal: currentTerminal
      })) {
        loginReloadInProgress = false;
        resetLoginUrlWatchProgress();
        return;
      }
      location.reload();
    }, 0);
  }

  function loginObservationControl(state) {
    if (state === "email_step") return singleWritableBySelector(SELECTORS.emailInput);
    if (state === "password_step") return singleWritableBySelector(SELECTORS.passwordInput);
    if (state === "totp_step") return singleWritableBySelector(SELECTORS.totpInput);
    if (state === "logged_out_home") return loginButton();
    if (state === "offer_prompt") return claimFreeOfferButton();
    return null;
  }

  function captureLoginObservation(reportedState) {
    const state = detectState();
    return {
      reportedState,
      state,
      href: location.href,
      control: loginObservationControl(state)
    };
  }

  function terminalLoginBecameActionable(observation) {
    if (!observation) return false;
    const state = detectState();
    if (!["logged_out_home", "email_step", "email_verification_step", "password_step", "totp_step", "offer_prompt"].includes(state)) {
      return false;
    }
    return state !== observation.state
      || location.href !== observation.href
      || loginObservationControl(state) !== observation.control;
  }

  async function pollActivePresence() {
    if (presencePollInProgress || !activeConfig?.nonce || activeConfig.loginUntilStopped !== true) return;
    presencePollInProgress = true;
    try {
      if (await reportAutoCreatePaymentSuccess(activeConfig)) return;
      const response = await sendPresence(activeConfig);
      if (response?.ok) {
        activeConfig.loginExpiresAt = response.loginExpiresAt;
        activeConfig.loginUntilStopped = response.loginUntilStopped === true;
        activeConfig.autoCreateOfferGate = response.autoCreateOfferGate === true;
        return;
      }
      if (response?.reason === "unknown_or_expired_nonce") {
        staleNonceAwaitingReplacement = activeConfig?.nonce || "";
        automationOwnershipLost = true;
        runCompleted = true;
        terminalLoginObservation = null;
        await clearStoredConfig();
        activeConfig = null;
        updateMarker({ nonce: false, bridge: "idle", state: "idle", reason: "stopped_by_operator" });
      } else if (response?.reason === "stale_login_attempt") {
        automationOwnershipLost = true;
        runCompleted = true;
        terminalLoginObservation = null;
        activeConfig = null;
        updateMarker({ state: "observer_tab", reason: "stale_login_attempt" });
      }
    } finally {
      presencePollInProgress = false;
    }
  }

  function scheduleRun() {
    if (triggersDisposed || scheduled) return;
    scheduled = true;
    scheduledRunTimer = setTimeout(() => {
      scheduledRunTimer = null;
      scheduled = false;
      if (!triggersDisposed) void ensureRun();
    }, 120);
  }

  function installTriggers() {
    if (disposeTriggers) return disposeTriggers;
    triggersDisposed = false;
    let disposed = false;
    const historyRestorers = [];
    const onVisibilityChange = () => {
      if (!document.hidden) scheduleRun();
    };
    const onLoginInputProgress = () => {
      if (activeConfig?.mode === "login") resetLoginUrlWatchProgress();
    };
    window.addEventListener("pageshow", scheduleRun);
    document.addEventListener("visibilitychange", onVisibilityChange);
    document.addEventListener("input", onLoginInputProgress, true);
    document.addEventListener("change", onLoginInputProgress, true);
    document.addEventListener("submit", onLoginInputProgress, true);
    window.addEventListener("focus", scheduleRun);
    window.addEventListener("popstate", scheduleRun);
    window.addEventListener("hashchange", scheduleRun);
    const wrapHistory = (name) => {
      const original = history[name];
      if (typeof original !== "function") return;
      const patched = function patchedHistoryMethod(...args) {
        const result = original.apply(this, args);
        scheduleRun();
        return result;
      };
      history[name] = patched;
      historyRestorers.push(() => {
        // Restore only our own wrapper; another owner may have replaced it.
        if (history[name] === patched) history[name] = original;
      });
    };
    wrapHistory("pushState");
    wrapHistory("replaceState");
    const observer = new MutationObserver(() => scheduleRun());
    const observe = () => {
      if (disposed) return;
      const target = document.body || document.documentElement;
      if (target) observer.observe(target, { childList: true, subtree: true, attributes: true });
    };
    if (document.body || document.documentElement) observe();
    else document.addEventListener("DOMContentLoaded", observe, { once: true });
    const navigationInterval = setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        resetLoginUrlWatchProgress();
        scheduleRun();
        return;
      }
      maybeReloadStalledLoginUrl();
      scheduleRun();
    }, TIMEOUTS.pollMs);
    const presenceInterval = setInterval(() => {
      if (!triggersDisposed) void pollActivePresence();
    }, LOGIN_PRESENCE_POLL_MS);
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      triggersDisposed = true;
      observer.disconnect();
      clearInterval(navigationInterval);
      clearInterval(presenceInterval);
      clearTimeout(scheduledRunTimer);
      scheduledRunTimer = null;
      scheduled = false;
      window.removeEventListener("pageshow", scheduleRun);
      window.removeEventListener("focus", scheduleRun);
      window.removeEventListener("popstate", scheduleRun);
      window.removeEventListener("hashchange", scheduleRun);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("input", onLoginInputProgress, true);
      document.removeEventListener("change", onLoginInputProgress, true);
      document.removeEventListener("submit", onLoginInputProgress, true);
      document.removeEventListener("DOMContentLoaded", observe);
      historyRestorers.forEach((restore) => restore());
      if (disposeTriggers === dispose) disposeTriggers = null;
    };
    disposeTriggers = dispose;
    return dispose;
  }

  async function ensureRun() {
    if (runInProgress) return;
    runInProgress = true;
    try {
    if (runCompleted && staleNonceAwaitingReplacement) {
      const url = new URL(location.href);
      const urlNonce = url.searchParams.get("gla_job") || new URLSearchParams(url.hash.slice(1)).get("gla_job") || "";
      if (urlNonce === staleNonceAwaitingReplacement) return;
      const candidate = await resolveConfig();
      if (!candidate.nonce || candidate.nonce === staleNonceAwaitingReplacement) return;
      staleNonceAwaitingReplacement = "";
      activeConfig = null;
      automationOwnershipLost = false;
      lastBridgeRetryAt = 0;
      runCompleted = false;
    }
    if (runCompleted && activeConfig?.loginUntilStopped !== true) return;
    if (runCompleted && await reportAutoCreatePaymentSuccess(activeConfig)) return;
      addMarker();
      const config = await resolveConfig();
      config.loginTotpMarker = await loginTotpMarkerFor(config.nonce);
      updateMarker({ nonce: Boolean(config.nonce), port: config.port, state: "boot" });
      if (urlKind() === "self_test") return;
      if (noiBootstrapState.present && !noiBootstrapState.applied && config.nonce) {
        await sendState(config, "proxy_or_page_slow", "noi_proxy_not_applied").catch(() => undefined);
        updateMarker({ state: "proxy_failed", reason: "noi_proxy_not_applied" });
        runCompleted = true;
        return;
      }
      if (!config.nonce) {
        const currentState = detectState();
        updateMarker({
          bridge: "idle",
          state: currentState === "logged_in" ? "logged_in" : "idle",
          reason: currentState === "logged_in" ? "no_login_job_needed" : "no_active_login_job"
        });
        return;
      }
      if (runCompleted) {
        if (activeConfig?.loginUntilStopped !== true || !terminalLoginBecameActionable(terminalLoginObservation)) {
          return;
        }
        config.loginAttemptId = newLoginAttemptId();
        config.loginUntilStopped = true;
        activeConfig = config;
        automationOwnershipLost = false;
        const resumedPresence = await sendPresence(config);
        if (!resumedPresence?.ok) {
          if (resumedPresence?.reason === "unknown_or_expired_nonce") {
            await clearStoredConfig();
            activeConfig = null;
          }
          return;
        }
        config.mode = "login";
        config.loginExpiresAt = resumedPresence.loginExpiresAt;
        config.loginUntilStopped = resumedPresence.loginUntilStopped === true;
        config.autoCreateOfferGate = resumedPresence.autoCreateOfferGate === true;
        config.loginLaunchReady = false;
        config.loginLaunchHeld = resumedPresence.launchHeld === true;
        if (resumedPresence.launchHeld === true) {
          await sendState(config, "launch_ready", "login_waiting_for_window_arrangement");
          config.loginLaunchReady = true;
          config.loginLaunchHeld = false;
        }
        terminalLoginObservation = null;
        runCompleted = false;
        updateMarker({ reason: "login_form_changed_new_attempt" });
        if (await reportAutoCreatePaymentSuccess(config)) {
          runCompleted = true;
          return;
        }
        const resumedResult = await runLogin(config);
        runCompleted = resumedResult?.retryable !== true;
        return;
      }
      const now = Date.now();
      if (now - lastBridgeRetryAt < 1500) return;
      lastBridgeRetryAt = now;
      const presence = await sendPresence(config);
      if (!presence?.ok) {
        if (presence?.terminal === true && presence?.mode === "registration") {
          await clearStoredConfig();
          updateMarker({
            nonce: false,
            bridge: "ok",
            state: "provider_error",
            reason: String(presence?.reason || "registration_provider_terminal").slice(0, 80)
          });
          runCompleted = true;
          disposeTriggers?.();
          return;
        }
        if (presence?.reason === "unknown_or_expired_nonce") {
          staleNonceAwaitingReplacement = config.nonce;
          await clearStoredConfig();
          updateMarker({
            nonce: false,
            bridge: "idle",
            state: "idle",
            reason: "stale_nonce_cleared"
          });
          runCompleted = true;
          return;
        }
        updateMarker({
          state: "waiting_for_bridge_or_nonce",
          bridge: "fail",
          reason: String(presence?.reason || presence?.status || "bridge_unreachable").slice(0, 48)
        });
        return;
      }
      config.mode = presence.mode === "registration" ? "registration" : "login";
      activeConfig = config;
      if (config.mode === "login") {
        config.loginExpiresAt = presence.loginExpiresAt;
        config.loginUntilStopped = presence.loginUntilStopped === true;
        config.autoCreateOfferGate = presence.autoCreateOfferGate === true;
        config.loginLaunchHeld = presence.launchHeld === true;
        const initialState = detectState();
        if (presence.launchHeld === true || ["logged_out_home", "email_step", "email_verification_step", "password_step", "totp_step", "offer_prompt"].includes(initialState)) {
          await sendState(config, "launch_ready", "login_launch_ready");
          config.loginLaunchReady = true;
          config.loginLaunchHeld = false;
        }
      }
      if (config.mode === "registration") {
        config.registrationExpiresAt = presence.registrationExpiresAt;
        config.registrationMaxRetries = presence.registrationMaxRetries;
        config.registrationOtpRetryCount = presence.registrationOtpRetryCount;
      }
      updateMarker({ reason: `job_mode_${config.mode}` });
      if (config.mode === "login" && await reportAutoCreatePaymentSuccess(config)) {
        runCompleted = true;
        return;
      }
      if (config.mode === "registration") {
        const result = await runRegistration(config);
        runCompleted = result?.retryable !== true;
      } else {
        const result = await runLogin(config);
        runCompleted = result?.retryable !== true;
      }
    } catch (error) {
      if (error?.message === "login_launch_hold_expired" || error?.message === "login_launch_hold_cancelled") {
        await clearStoredConfig();
        updateMarker({ state: "idle", reason: error.message });
        runCompleted = true;
        return;
      }
      const config = await resolveConfig();
      if (config.nonce) {
        const message = error && typeof error.message === "string" ? error.message.slice(0, 80) : "runtime_error";
        await sendState(config, "unknown", `runtime_retry:${message}`).catch(() => undefined);
        updateMarker({ state: "waiting_for_actionable_page", reason: "runtime_retry_scheduled" });
      }
    } finally {
      runInProgress = false;
      if (runCompleted && activeConfig?.mode === "registration") disposeTriggers?.();
    }
  }

  let noiBootstrapState = { present: false, applied: true };

  async function main() {
    addMarker();
    updateMarker({ state: "boot" });
    restoreRegistrationSuccessBanner();
    // Bootstrap owns the initial URL until proxy status is settled. The login
    // triggers can otherwise consume its parameters and reload during polling.
    noiBootstrapState = await notifyNoiBootstrapPresenceFromUrl();
    if (noiBootstrapState.reloaded) return;
    installTriggers();
    scheduleRun();
  }

  main();
})();
