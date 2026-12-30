// Data shared by the popup and the extension service worker. No network calls.
'use strict';
const Noi = (() => {
  const schemes = ['http', 'https', 'socks4', 'socks5'];
  const OWN = 'controlled_by_this_extension';
  const FREE = 'controllable_by_this_extension';
  const OTHER = 'controlled_by_other_extensions';
  const writable = state => state.control === FREE || state.control === OWN;
  // Don't edit/delete an endpoint while a higher-precedence policy may be
  // hiding this extension's own configuration.
  const canEdit = state => state.control === FREE || !!state.active;
  const address = entry => entry.host + ':' + entry.port;
  const key = entry => entry.scheme + '://' + address(entry);
  const proto = entry => entry.scheme.toUpperCase();
  const cleanLabel = label => String(label || '').trim().replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 40).trim();
  const lockedReason = state => state.control === OTHER
    ? 'Một tiện ích khác đang quản lý proxy. Hãy chỉ dùng một tiện ích.'
    : 'Trình duyệt không cho phép đổi proxy. Kiểm tra cấu hình GoLogin hoặc chính sách của profile.';

  function parse(raw, scheme, name = '') {
    const input = String(raw || '').trim();
    if (!input) throw Error('Nhập địa chỉ và cổng, ví dụ proxy.example:8080.');
    if (input.includes('@') || /^[^/\[\]:]+:\d+:/.test(input)) {
      throw Error('Chỉ nhập máy chủ và cổng, không kèm tài khoản hay mật khẩu.');
    }
    const m = input.match(/^(?:([a-z0-9]+):\/\/)?(\[[a-f\d:.]+\]|[a-z\d.-]+):(\d{1,5})$/i);
    if (!m) throw Error('Dùng dạng máy-chủ:cổng hoặc [IPv6]:cổng, không kèm đường dẫn.');
    scheme = (m[1] || scheme || '').toLowerCase();
    if (!schemes.includes(scheme)) throw Error('Chỉ hỗ trợ HTTP, HTTPS, SOCKS4 và SOCKS5.');
    const port = Number(m[3]);
    if (port < 1 || port > 65535) throw Error('Cổng phải nằm trong khoảng 1–65535.');
    let host = m[2].toLowerCase();
    const invalid = () => { throw Error('Địa chỉ máy chủ không hợp lệ. Kiểm tra tên miền hoặc địa chỉ IP.'); };
    if (!host.startsWith('[') && (host.length > 253 || host.split('.').some(
      s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)
    ))) invalid();
    let canonical;
    try { canonical = new URL('http://' + host + '/').hostname; } catch { invalid(); }
    // Reject abbreviated, octal and hexadecimal IPv4 spellings rather than silently
    // routing to an endpoint with a different address from the one the user typed.
    if (!host.startsWith('[') && host !== canonical) invalid();
    return {host: canonical, port, scheme, name: cleanLabel(name)};
  }

  function sanitize(list) {
    if (!Array.isArray(list)) return [];
    const seen = new Set(), results = [];
    for (const entry of list) {
      try {
        const item = parse(address(entry), entry.scheme, entry.name);
        if (!seen.has(key(item))) results.push(item);
        seen.add(key(item));
      } catch { /* Ignore obsolete or corrupt records. */ }
    }
    return results;
  }

  function active(details) {
    if (details.levelOfControl !== OWN || details.value?.mode !== 'fixed_servers') return null;
    const server = details.value.rules?.singleProxy;
    if (!server) return null;
    let host = server.host;
    if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';
    try { return parse(host + ':' + server.port, server.scheme || 'http'); }
    catch { return null; }
  }

  return {OWN, FREE, OTHER, writable, canEdit, address, key, proto, lockedReason, parse, sanitize, active};
})();
