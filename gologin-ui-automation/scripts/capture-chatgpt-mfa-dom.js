(() => {
  "use strict";

  const SECRET_LIKE = /(?:\b\d{6,12}\b)|(?:\b[A-Z2-7]{16,}\b)|(?:\b[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+\b)|(?:\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b)/gi;
  const TARGET_NAME = /^(?:authenticator app|authentication app|ứng dụng xác thực|security|bảo mật và đăng nhập|settings|cài đặt|trouble scanning\?|having trouble scanning\?|bạn gặp vấn đề khi quét\?|verify|xác minh)$/i;

  function visible(element) {
    if (!(element instanceof Element)) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none"
      && style.visibility !== "hidden"
      && Number(style.opacity || "1") > 0
      && rect.width > 0
      && rect.height > 0;
  }

  function redact(value, limit = 160) {
    return String(value || "")
      .replace(SECRET_LIKE, "<REDACTED>")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, limit);
  }

  function labelledByText(element) {
    return String(element.getAttribute("aria-labelledby") || "")
      .split(/\s+/)
      .filter(Boolean)
      .map((id) => document.getElementById(id))
      .filter(Boolean)
      .map((label) => label.innerText || label.textContent || "")
      .join(" ");
  }

  function accessibleName(element) {
    return redact(
      element.getAttribute("aria-label")
      || labelledByText(element)
      || element.innerText
      || element.textContent
      || element.getAttribute("placeholder")
      || ""
    );
  }

  function attrs(element) {
    const names = [
      "role", "type", "id", "name", "aria-label", "aria-labelledby",
      "aria-checked", "aria-pressed", "aria-selected", "aria-expanded",
      "aria-disabled", "data-state", "data-testid", "autocomplete",
      "inputmode", "placeholder"
    ];
    return Object.fromEntries(names.flatMap((name) => element.hasAttribute(name)
      ? [[name, redact(element.getAttribute(name), 120)]]
      : []));
  }

  function compact(element) {
    const rect = element.getBoundingClientRect();
    return {
      tag: element.tagName.toLowerCase(),
      accessibleName: accessibleName(element),
      attributes: attrs(element),
      classTokens: [...element.classList].slice(0, 6),
      visible: visible(element),
      disabled: Boolean(element.disabled) || element.getAttribute("aria-disabled") === "true",
      rect: [Math.round(rect.width), Math.round(rect.height)],
      parentText: redact(element.parentElement?.innerText || element.parentElement?.textContent || "", 180),
      inputValue: element instanceof HTMLInputElement ? "<REDACTED_NOT_READ>" : undefined
    };
  }

  function ancestorAttrs(element) {
    const result = [];
    let current = element.parentElement;
    while (current && result.length < 2) {
      result.push({ tag: current.tagName.toLowerCase(), attributes: attrs(current) });
      current = current.parentElement;
    }
    return result;
  }

  const controls = [...document.querySelectorAll(
    "button,input,[role=button],[role=switch],[role=tab]"
  )].filter(visible);
  const targets = controls.filter((element) => {
    const name = accessibleName(element);
    const isSemanticSwitch = element.matches("[role=switch],[aria-checked]")
      || /^(?:checked|unchecked)$/i.test(element.getAttribute("data-state") || "");
    return isSemanticSwitch
      || TARGET_NAME.test(name)
      || element.id === "totp_otp"
      || element.getAttribute("name") === "totp_otp";
  }).slice(0, 30);

  const report = {
    capture: "GLA_CHATGPT_MFA_DOM_V2",
    capturedAt: new Date().toISOString(),
    page: {
      origin: location.origin,
      pathname: location.pathname,
      language: document.documentElement.lang || ""
    },
    safety: {
      cookiesRead: false,
      storageRead: false,
      networkRead: false,
      inputValuesRead: false,
      secretLikeTextRedacted: true
    },
    targets: targets.map((element) => ({
      control: compact(element),
      ancestors: ancestorAttrs(element)
    }))
  };

  console.log(["GLA", "MFA", "DOM", "V2"].join("_") + ":" + JSON.stringify(report));
  return report;
})();
