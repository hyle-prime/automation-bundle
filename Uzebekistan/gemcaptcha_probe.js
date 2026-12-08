// Paste this whole snippet into DevTools Console while the captcha is visible.
// It reads public captcha metadata only; it makes no network requests.
(() => {
  const captchaPattern = /recaptcha|hcaptcha|arkoselabs|funcaptcha/i;
  const publicParams = ["k", "pk", "public_key", "sitekey", "render", "action", "onload"];

  function safeUrl(raw) {
    try {
      const url = new URL(raw, location.href);
      const params = {};
      for (const name of publicParams) {
        const value = url.searchParams.get(name);
        if (value) params[name] = value.slice(0, 200);
      }
      return { origin: url.origin, path: url.pathname, params };
    } catch {
      return { unreadable: true };
    }
  }

  function visible(element) {
    const box = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return box.width > 0 && box.height > 0 &&
      style.display !== "none" && style.visibility !== "hidden";
  }

  const elements = [...document.querySelectorAll(
    "[data-sitekey], [data-pkey], [data-pubkey]"
  )].slice(0, 30).map(element => ({
    tag: element.tagName.toLowerCase(),
    sitekey: element.getAttribute("data-sitekey") || undefined,
    action: element.getAttribute("data-action") || undefined,
    pkey: element.getAttribute("data-pkey") || element.getAttribute("data-pubkey") || undefined,
    visible: visible(element)
  }));

  const iframes = [...document.querySelectorAll("iframe[src]")]
    .filter(frame => captchaPattern.test(frame.getAttribute("src") || ""))
    .slice(0, 30)
    .map(frame => ({
      url: safeUrl(frame.getAttribute("src")),
      title: (frame.title || "").slice(0, 100),
      visible: visible(frame),
      sameOrigin: (() => {
        try { return frame.contentWindow.location.origin === location.origin; }
        catch { return false; }
      })()
    }));

  const scripts = [...document.querySelectorAll("script[src]")]
    .filter(script => captchaPattern.test(script.getAttribute("src") || ""))
    .slice(0, 20)
    .map(script => safeUrl(script.getAttribute("src")));

  const report = {
    page: { origin: location.origin, path: location.pathname },
    globals: {
      grecaptcha: typeof window.grecaptcha,
      hcaptcha: typeof window.hcaptcha,
      arkoseEnforcement: typeof window.ArkoseEnforcement
    },
    elements,
    iframes,
    scripts,
    responseFields: {
      recaptchaTextareas: document.querySelectorAll(
        'textarea[name="g-recaptcha-response"]'
      ).length,
      hcaptchaTextareas: document.querySelectorAll(
        'textarea[name="h-captcha-response"]'
      ).length
    }
  };

  console.log("GEMCAPTCHA_PROBE_JSON\n" + JSON.stringify(report, null, 2));
  return report;
})();
