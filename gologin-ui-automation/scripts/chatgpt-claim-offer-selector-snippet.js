// Paste this into the ChatGPT page console when the "Claim free offer" button is visible.
// It prints sanitized selector candidates only. It does not read cookies, storage, or credentials.
(() => {
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return Boolean(rect.width && rect.height)
      && style.visibility !== "hidden"
      && style.display !== "none"
      && rect.bottom > 0
      && rect.right > 0
      && rect.top < innerHeight
      && rect.left < innerWidth;
  };

  const cssEscape = (value) => {
    if (window.CSS?.escape) return CSS.escape(value);
    return String(value).replace(/["\\]/g, "\\$&");
  };

  const selectorFor = (element) => {
    const testId = element.getAttribute("data-testid");
    if (testId) return `[data-testid="${cssEscape(testId)}"]`;
    const aria = element.getAttribute("aria-label");
    if (aria) return `${element.tagName.toLowerCase()}[aria-label="${cssEscape(aria)}"]`;
    const id = element.id;
    if (id) return `#${cssEscape(id)}`;
    const type = element.getAttribute("type");
    if (type) return `${element.tagName.toLowerCase()}[type="${cssEscape(type)}"]`;
    return element.tagName.toLowerCase();
  };

  const textFor = (element) => [
    element.innerText,
    element.textContent,
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    element.getAttribute("data-testid"),
    element.value
  ].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();

  const candidates = [...document.querySelectorAll("button,[role='button'],a[href],input[type='button'],input[type='submit']")]
    .filter(visible)
    .map((element) => ({
      selector: selectorFor(element),
      text: textFor(element),
      disabled: Boolean(element.disabled || element.getAttribute("aria-disabled") === "true")
    }))
    .filter((item) => /claim|offer|free|trial|plus/i.test(item.text));

  console.table(candidates);
  return candidates;
})();
