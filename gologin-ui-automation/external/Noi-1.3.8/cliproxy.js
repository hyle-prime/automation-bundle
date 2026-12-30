'use strict';
const Cliproxy = (() => {
  const MAX_BYTES = 8192;
  const TIMEOUT_MS = 10000;
  const ENDPOINT = 'https://api.cliproxy.io/white/api';
  class SafeError extends Error {
    constructor(message) { super(message); this.name = 'CliproxyError'; }
  }
  async function readText(response) {
    if (Number(response.headers.get('content-length')) > MAX_BYTES) {
      throw new SafeError('Phản hồi Cliproxy vượt quá giới hạn dung lượng.');
    }
    const reader = response.body?.getReader();
    if (!reader) throw new SafeError('Cliproxy không trả về danh sách proxy.');
    const decoder = new TextDecoder('utf-8', {fatal: true});
    let text = '', count = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) return text + decoder.decode();
        count += value.byteLength;
        if (count > MAX_BYTES) {
          void reader.cancel().catch(() => {});
          throw new SafeError('Phản hồi Cliproxy vượt quá giới hạn dung lượng.');
        }
        text += decoder.decode(value, {stream: true});
      }
    } finally {
      reader.releaseLock();
    }
  }

  function normalizeEndpoint(line) {
    const m = /^(\[[a-f\d:.]+\]|[a-z\d.-]+):(\d{1,5})$/i.exec(line);
    if (!m) return null;
    const rawHost = m[1].toLowerCase(), port = Number(m[2]);
    if (port < 1 || port > 65535) return null;
    const ipv6 = rawHost.startsWith('[');
    if (!ipv6 && (rawHost.length > 253 || rawHost.split('.').some(
      label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
    ))) return null;
    try {
      const host = new URL('http://' + rawHost + '/').hostname;
      if (!ipv6 && host !== rawHost) return null;
      return host + ':' + port;
    } catch {
      return null;
    }
  }

  async function fetchList({region, num, time = null} = {}) {
    region = typeof region === 'string' ? region.trim() : '';
    if (/^rand$/i.test(region)) region = 'Rand';
    else if (/^[a-z]{2}$/i.test(region)) region = region.toUpperCase();
    else throw new SafeError('Nhập Rand hoặc mã quốc gia gồm hai chữ cái.');
    if (!Number.isInteger(num) || num < 1 || num > 10) {
      throw new SafeError('Số lượng proxy phải từ 1 đến 10.');
    }
    if (time !== null && (!Number.isInteger(time) || time < 1 || time > 1440)) {
      throw new SafeError('Thời lượng phải từ 1 đến 1.440 phút, hoặc để trống.');
    }
    const url = new URL(ENDPOINT);
    url.searchParams.set('region', region);
    url.searchParams.set('num', String(num));
    if (time !== null) url.searchParams.set('time', String(time));
    url.searchParams.set('format', 'n');
    url.searchParams.set('type', 'txt');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'GET', credentials: 'omit', redirect: 'error', cache: 'no-store',
        referrerPolicy: 'no-referrer', signal: controller.signal
      });
      if (response.status === 401 || response.status === 403) {
        throw new SafeError('Cliproxy từ chối yêu cầu. Kiểm tra danh sách IP được phép trong Cliproxy.');
      }
      if (response.status === 429) throw new SafeError('Cliproxy giới hạn yêu cầu. Hãy thử lại sau.');
      if (!response.ok) throw new SafeError('Cliproxy trả về lỗi. Hãy kiểm tra cấu hình và thử lại.');
      const lines = (await readText(response)).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (!lines.length) throw new SafeError('Cliproxy không trả về danh sách proxy.');
      const endpoints = lines.map(normalizeEndpoint);
      if (lines.length > num || endpoints.includes(null)) {
        throw new SafeError('Phản hồi Cliproxy không đúng định dạng máy chủ:cổng.');
      }
      return [...new Set(endpoints)];
    } catch (error) {
      if (error instanceof SafeError) throw error;
      if (controller.signal.aborted) throw new SafeError('Cliproxy phản hồi quá chậm. Hãy thử lại.');
      throw new SafeError('Không đọc được phản hồi Cliproxy. Kiểm tra mạng, quyền truy cập và cấu hình proxy.');
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  }
  return {fetchList};
})();
