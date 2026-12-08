/* No external messaging endpoint, local-file access, mailbox access or automatic submit. */
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'operator.student.fill') return;
  if (!document.querySelector('#sid-first-name')) return;
  (async () => {
    if (document.querySelector('h1')?.textContent?.includes("We couldn't continue")) throw new Error('Verification is rejected. Stop and contact official support.');
    const lines = String(message.fields ?? '').replace(/\r/g, '').trim().split('\n');
    if (lines.length !== 7 || lines.some(line => !line.trim())) throw new Error('Enter exactly seven nonempty field lines.');
    const [school, first, last, month, day, year, email] = lines.map(line => line.trim());
    const birth = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (!/^\d+$/.test(month) || !/^\d+$/.test(day) || !/^\d{4}$/.test(year) || birth.getUTCFullYear() !== Number(year) || birth.getUTCMonth() !== Number(month) - 1 || birth.getUTCDate() !== Number(day) || birth.getTime() > Date.now()) throw new Error('Invalid birth date.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Invalid email.');
    const input = (selector) => { const items = [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length); if (items.length !== 1 || !(items[0] instanceof HTMLInputElement)) throw new Error('Missing or ambiguous field.'); return items[0]; };
    const set = (selector, value) => { const el = input(selector); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); return el; };
    const normalize = text => String(text || '').replace(/\s+/g,' ').trim();
    const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
    const selectedSchool = expected => {
      const chips = [...document.querySelectorAll('.sid-college-name-id .sid-selected-org__name')].filter(visible);
      if (chips.length > 1) throw new Error('Selected school is ambiguous.');
      if (!chips.length) return false;
      const name = chips[0].cloneNode(true);
      name.querySelectorAll('.sid-selected-org__location').forEach(el => el.remove());
      if (normalize(name.textContent) !== normalize(expected)) throw new Error('Selected school differs from the requested school.');
      return true;
    };
    const choose = async (name, menuId, school = false) => {
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        const menu = document.getElementById(menuId);
        const options = visible(menu) ? [...menu.querySelectorAll('[role="option"]')].filter(el => {
          if (!visible(el)) return false;
          const names = school ? [...el.querySelectorAll('.sid-organization-list__name')] : [];
          return names.length ? names.length === 1 && normalize(names[0].textContent) === normalize(name) : normalize(el.textContent) === normalize(name);
        }) : [];
        if (options.length > 1) throw new Error('Ambiguous option.');
        if (options.length === 1) {
          if (options[0].disabled || options[0].hasAttribute('disabled') || options[0].getAttribute('aria-disabled') === 'true') throw new Error('Official option is disabled.');
          options[0].click(); return;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('Exact official option not found.');
    };
    if (!selectedSchool(school)) { set('#sid-college-name',school); await choose(school,'sid-college-name-menu',true); }
    const fieldDeadline = Date.now() + 5000;
    for (const [selector,value] of [['#sid-first-name',first],['#sid-last-name',last],['#sid-birthdate-day',day],['#sid-birthdate-year',year],['#sid-email',email]]) {
      set(selector,value);
      let stableSince;
      while (true) {
        if (Date.now() >= fieldDeadline) throw new Error('Field readback timed out.');
        if (input(selector).value !== value) stableSince = undefined;
        else {
          if (stableSince === undefined) stableSince = Date.now();
          if (Date.now() - stableSince >= 100) break;
        }
        await new Promise(resolve => setTimeout(resolve,100));
      }
    }
    const name = ['January','February','March','April','May','June','July','August','September','October','November','December'][Number(month) - 1];
    input('#sid-birthdate__month').click(); set('#sid-birthdate__month',name); await choose(name,'sid-birthdate__month-menu');
    const until = Date.now() + 5000;
    const fields = [['#sid-first-name',first],['#sid-last-name',last],['#sid-birthdate-day',day],['#sid-birthdate-year',year],['#sid-email',email],['#sid-birthdate__month',name]];
    while (!((selectedSchool(school) || input('#sid-college-name').value === school) && fields.every(([selector,value]) => input(selector).value === value))) {
      if (Date.now() >= until) throw new Error('Field readback failed.');
      await new Promise(resolve => setTimeout(resolve,100));
    }
    return { ok: true, message: 'Fields filled and checked. Review before submitting.' };
  })().then(respond, error => respond({ ok: false, message: error.message }));
  return true;
});
