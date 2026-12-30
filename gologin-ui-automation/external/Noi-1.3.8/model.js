// Data shared by the popup and the extension service worker. No network calls.
'use strict';
const Noi = (() => {
  const schemes = ['http', 'https', 'socks4', 'socks5'];
  const OWN = 'controlled_by_this_extension';
  const FREE = 'controllable_by_this_extension';
  const OTHER = 'controlled_by_other_extensions';
  const BLOCKED = 'not_controllable';
  const EMPTY = 'orbita_empty';
  const UNKNOWN = 'unknown';
  const obj = x => {
    if (!x || Object.prototype.toString.call(x) !== '[object Object]') return false;
    const proto = Object.getPrototypeOf(x);
    return !!proto && Object.getPrototypeOf(proto) === null
      && Object.hasOwn(proto, 'constructor') && typeof proto.constructor === 'function'
      && Function.prototype.toString.call(proto.constructor) === Function.prototype.toString.call(Object);
  };
  const modes = ['direct', 'auto_detect', 'pac_script', 'fixed_servers', 'system'];
  function classify(details) {
    if (!obj(details)) return UNKNOWN;
    // Orbita on a fresh no-proxy profile can return a literal empty object.
    // No missing, malformed or unknown populated response qualifies.
    if (Reflect.ownKeys(details).length === 0) return EMPTY;
    const level = details.levelOfControl;
    if (level === OTHER || level === BLOCKED) return level;
    if (level !== OWN && level !== FREE) return UNKNOWN;
    const value = details.value;
    if (!obj(value) || !modes.includes(value.mode)) return UNKNOWN;
    if (value.mode === 'fixed_servers' && !obj(value.rules)) return UNKNOWN;
    if (value.mode === 'pac_script' && !obj(value.pacScript)) return UNKNOWN;
    return level;
  }
  const writable = (state, allowEmptyTrial = false) => state.control === FREE || state.control === OWN
    || (state.control === EMPTY && allowEmptyTrial === true);
  // Don't edit/delete an endpoint while a higher-precedence policy may be
  // hiding this extension's own configuration.
  const canEdit = state => state.control === FREE || !!state.active;
  const address = entry => entry.host + ':' + entry.port;
  const key = entry => entry.scheme + '://' + address(entry);
  const proto = entry => entry.scheme.toUpperCase();
  const cleanLabel = label => String(label || '').trim().replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 40).trim();
  const lockedReason = state => state.control === OTHER
    ? 'Một tiện ích khác đang quản lý proxy. Hãy chỉ dùng một tiện ích.'
    : state.control === EMPTY
      ? 'Orbita không trả trạng thái ban đầu. Lệnh từ tiện ích khác cần quyền thử riêng.'
      : state.control === UNKNOWN
        ? 'Phản hồi quyền proxy không hợp lệ. Nối sẽ không đổi cấu hình.'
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
    const rules = details.value.rules;
    const server = rules?.singleProxy;
    if (!server || typeof server.host !== 'string') return null;
    if (rules.bypassList !== undefined && (!Array.isArray(rules.bypassList) || rules.bypassList.length)) return null;
    if (rules.proxyForHttp || rules.proxyForHttps || rules.proxyForFtp || rules.fallbackProxy) return null;
    let host = server.host;
    if (host.includes(':') && !host.startsWith('[')) host = '[' + host + ']';
    try { return parse(host + ':' + server.port, server.scheme || 'http'); }
    catch { return null; }
  }

  return {OWN, FREE, OTHER, BLOCKED, EMPTY, UNKNOWN, classify, writable, canEdit, address, key, proto, lockedReason, parse, sanitize, active};
})();
