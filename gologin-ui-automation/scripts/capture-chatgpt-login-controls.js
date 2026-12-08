(() => {
  const names = ["ลงชื่อเข้าใช้", "เข้าสู่ระบบ", "Log in", "Login", "Sign in"];
  const controls = [...document.querySelectorAll('button,a,[role="button"],[role="link"]')].flatMap(el => {
    if (el.querySelector('input,textarea,[contenteditable]')) return [];
    const name = (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    const label = names.find(item => name.toLowerCase().includes(item.toLowerCase()));
    if (!label) return [];
    const r = el.getBoundingClientRect(), s = getComputedStyle(el);
    const rendered = r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    const visible = rendered && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
    const hit = visible ? document.elementFromPoint(Math.max(0, Math.min(innerWidth - 1, r.x + r.width / 2)), Math.max(0, Math.min(innerHeight - 1, r.y + r.height / 2))) : null;
    return [{
      tag: el.tagName.toLowerCase(), role: ['button', 'link'].find(role => el.getAttribute('role') === role) || null,
      label, exactName: name.toLowerCase() === label.toLowerCase(), rendered, visible,
      disabled: Boolean(el.disabled) || el.getAttribute('aria-disabled') === 'true',
      inert: Boolean(el.closest('[inert]')), hit: Boolean(hit && (hit === el || el.contains(hit))),
      header: Boolean(el.closest('header,[role="banner"]')), dialog: Boolean(el.closest('dialog,[role="dialog"]')),
      bounds: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
    }];
  }).slice(0, 30);
  const result = { capture: 'GLA_LOGIN_CONTROLS_V1', width: innerWidth, height: innerHeight, controls };
  console.log('GLA_LOGIN_CONTROLS_V1:' + JSON.stringify(result));
  return result;
})();
