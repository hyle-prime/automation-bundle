// Page-private handler: no start from worker, content script, window message or lifecycle event.
(() => {
  "use strict";
  const id = "mkgohmbhiedjbkcaakpmfkpoffonapeb";
  const target = "oelcilnmihgpeihnmngcabdaolmcfdpj";
  const page = "chrome-extension://" + id + "/noi-status/index.html";
  const key = "noi.dual.pending.v2";
  const get = name => document.getElementById(name);
  const report = get("report"), summary = get("summary"), detail = get("detail");
  const region = get("region"), scheme = get("scheme"), result = get("result");
  const refresh = get("refresh"), start = get("start"), read = get("read");
  const labels = {
    checking: ["Đang kiểm tra kết nối…", "Bước này không lấy proxy và không trừ hạn mức."],
    ready: ["Sẵn sàng gửi yêu cầu", "Nối đã xác nhận quyền gửi và gần đây đã kết nối Windows. Kiểm tra này không đổi proxy."],
    appNotReady: ["Nối đã phản hồi", "Chưa xác nhận kết nối gần đây với ứng dụng Windows."],
    locked: ["Đã kết nối với Nối", "Windows đã xác nhận gần đây. Tiện ích này chưa được phép đo và đổi proxy."],
    unconfirmed: ["Chưa xác nhận được Nối", "Cần bản Nối hỗ trợ hai tiện ích trong cùng profile."],
    unavailable: ["Không thể gửi từ đây", "Hãy mở Tùy chọn của đúng tiện ích trong cửa sổ thường."]
  };
  function eligible() {
    return chrome?.runtime?.id === id && chrome?.extension?.inIncognitoContext === false &&
      location.href === page && document.URL === page && chrome.storage?.session &&
      typeof navigator.locks?.request === "function" && typeof chrome.runtime.sendMessage === "function";
  }
  function active() {
    return eligible() && document.visibilityState === "visible" && document.hasFocus() &&
      navigator.userActivation?.isActive === true;
  }
  const exact = (r, keys) => !!r && typeof r === "object" && !Array.isArray(r) &&
    Object.keys(r).length === keys.length && keys.every(k => Object.hasOwn(r, k));
  const tell = text => { result.textContent = text; };
  let state = "checking", checking = false, occupied = false, pending = true, paused = false;
  let pollTimer, readinessTimer, readyCount = 0;
  function params() {
    const value = region.value.trim();
    if (!/^(?:[A-Za-z]{2}|[Rr][Aa][Nn][Dd])$/.test(value) || !["http","socks5"].includes(scheme.value)) return null;
    return {region: value.length === 4 ? "Rand" : value.toUpperCase(), protocol: scheme.value};
  }
  function controls() {
    refresh.disabled = checking || occupied || !eligible();
    read.hidden = !pending || paused;
    read.disabled = occupied || !eligible();
    start.disabled = paused || occupied || checking || pending || state !== "ready" || !params() || !eligible();
    region.disabled = scheme.disabled = occupied || pending;
  }
  async function check() {
    if (checking || occupied) return;
    clearTimeout(readinessTimer);
    checking = true;
    controls();
    try {
      state = eligible() ? await checkNoiReady() : "unavailable";
      if (!Object.hasOwn(labels, state)) state = "unconfirmed";
    } catch { state = "unconfirmed"; }
    report.dataset.state = state;
    [summary.textContent, detail.textContent] = labels[state];
    checking = false;
    controls();
    if (["unconfirmed","appNotReady"].includes(state) && readyCount < 3) {
      readinessTimer = setTimeout(check, [1_000, 4_000, 12_000][readyCount++]);
    }
  }
  async function send(message, timeoutMs) {
    if (!eligible()) return null;
    let timer;
    try {
      const response = await Promise.race([
        chrome.runtime.sendMessage(target, message),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })
      ]);
      return eligible() && response?.requestId === message.requestId ? response : null;
    } catch { return null; }
    finally { clearTimeout(timer); }
  }
  const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  const token = x => typeof x === "string" && /^[a-f0-9]{32}$/.test(x);
  const prefix = x => typeof x === "string" && /^[a-f0-9]{16}$/.test(x);
  const validId = x => typeof x === "string" && x.length === 53 && x[16] === "." &&
    prefix(x.slice(0,16)) && UUID.test(x.slice(17));
  const scopeValid = job => typeof job.region === "string" && /^(?:[A-Z]{2}|Rand)$/.test(job.region) &&
    ["http","socks5"].includes(job.protocol);
  async function existing() {
    const data = await chrome.storage.session.get(key);
    if (!data || typeof data !== "object") throw Error();
    if (!Object.hasOwn(data,key)) return null;
    const job = data[key];
    if (!exact(job, ["requestId","session","region","protocol","createdAt","polls"]) ||
        !validId(job.requestId) || !token(job.session) || !scopeValid(job) ||
        !Number.isSafeInteger(job.createdAt) || job.createdAt < 0 ||
        !Number.isSafeInteger(job.polls) || job.polls < 0 || job.polls > 30) throw Error();
    return job;
  }
  const save = job => chrome.storage.session.set({[key]:job});
  const age = job => Date.now() - job.createdAt;
  function schedule(job) {
    clearTimeout(pollTimer);
    if (job.polls < 30 && age(job) >= 0 && age(job) < 180_000) {
      const wait = [750,1_500,2_500][job.polls] ?? 5_000;
      pollTimer = setTimeout(() => { void resume(); }, wait);
    }
  }
  async function withLock(task) {
    if (occupied || !eligible() || paused) return;
    occupied = true;
    controls();
    clearTimeout(pollTimer);
    try {
      await navigator.locks.request(key,{ifAvailable:true},async lock => {
        if (!lock) {
          pending = true;
          tell("Một trang Tùy chọn khác đang xử lý. Chỉ đọc lại kết quả, không gửi thêm.");
          return;
        }
        await task(await existing());
      });
    } catch {
      paused = true;
      tell("Không đọc được trạng thái an toàn. Hãy mở lại Tùy chọn để kiểm tra. Không tự gửi lại.");
    } finally {
      occupied = false;
      controls();
    }
  }
  async function session() {
    const requestId = crypto.randomUUID();
    const type = "noi.dual.session";
    const r = await send({v:2,type,requestId},3_500);
    if (!exact(r,["v","type","requestId","code","session","requestPrefix"]) ||
        r.v !== 2 || r.type !== type || r.code !== "SESSION" ||
        !token(r.session) || !prefix(r.requestPrefix)) return null;
    return r;
  }
  function endpoint(x) {
    if (typeof x !== "string" || x.length > 21) return false;
    const m = /^((?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}):([1-9]\d{0,4})$/.exec(x);
    return !!m && m[1].split(".").every(n => Number(n) <= 255) && Number(m[2]) <= 65535;
  }
  function confirmed(r,job,starting) {
    const base = ["v","type","requestId","code","ok"];
    if (r?.v !== 2 || r.type !== "noi.dual.result" || r.requestId !== job.requestId) return null;
    if (r.ok === true && r.code === "APPLIED" && r.state === "applied" &&
        exact(r,[...base,"state","proxy","scheme","ms","tested","failed"]) &&
        r.scheme === job.protocol && endpoint(r.proxy) && Number.isFinite(r.ms) &&
        r.ms >= 0 && r.ms <= 10_000 && Number.isInteger(r.tested) && r.tested >= 1 && r.tested <= 30 &&
        Number.isInteger(r.failed) && r.failed >= 0 && r.failed < r.tested) {
      return "Nối đã đặt " + r.scheme.toUpperCase() + " " + r.proxy + " cho lượt này · " +
        Math.round(r.ms) + " ms · đo " + r.tested + ", lỗi " + r.failed +
        ". Đây là kết quả của lượt đó, không xác nhận proxy hiện tại hoặc IP ra ngoài.";
    }
    if (r.ok === false && exact(r,[...base,"acceptance"])) {
      const knownNoSend = starting && r.acceptance === "NOT_SENT" &&
        ["BUSY","SESSION_LIMIT","QUEUE_FULL","PROFILE_SESSION_LIMIT","PROFILE_RATE_LIMIT","RATE_LIMIT",
          "APP_NOT_READY","NOT_PAIRED","LOCKED","RANK_DISABLED","PERMISSION","SESSION_RESTARTED","LINK_INVALID","LOCAL"].includes(r.code);
      const knownRefusal = r.acceptance === "REFUSED" && ["BUSY","SESSION_LIMIT","QUEUE_FULL","RATE_LIMIT"].includes(r.code);
      if (knownNoSend || knownRefusal) {
        if (r.code === "BUSY") return "Profile đang bận. Nối chưa gửi lượt đo này.";
        if (r.code === "LOCKED") return "Chưa gửi lượt đo. Trình duyệt đang khóa cấu hình proxy.";
        if (["APP_NOT_READY","NOT_PAIRED","SESSION_RESTARTED","LINK_INVALID","LOCAL"].includes(r.code)) return "Chưa gửi lượt đo. Chưa xác nhận được kết nối với ứng dụng Windows.";
        if (["RANK_DISABLED","PERMISSION"].includes(r.code)) return "Chưa gửi lượt đo. Tiện ích không có quyền đổi proxy trong profile này.";
        return "Lượt đo chưa được gửi. Nối đang giới hạn yêu cầu.";
      }
    }
    if (r.ok === false && exact(r,[...base,"state","acceptance"]) && r.acceptance === "ACCEPTED" &&
        ((r.code === "FAILED" && r.state === "failed") || (r.code === "CANCELED" && r.state === "canceled")))
      return "Lượt đo đã dừng. Có thể đã trừ hạn mức. Không tự gửi lại.";
    return null;
  }
  async function finish(job,r,starting) {
    const message = confirmed(r,job,starting);
    if (message) {
      await chrome.storage.session.remove(key);
      pending = false;
      tell(message);
    } else {
      pending = true;
      const auto = job.polls < 30 && age(job) >= 0 && age(job) < 180_000;
      tell(auto ? "Đang chờ Nối xác nhận. Chỉ đọc lại kết quả của lượt này." :
        "Chưa xác nhận được kết quả. Có thể đã trừ hạn mức. Không gửi lượt khác.");
      if (auto) schedule(job);
    }
  }
  async function resume(manual = false) {
    await withLock(async job => {
      pending = !!job;
      if (!job) {
        if (manual) tell("Không còn lượt đang chờ trong phiên này.");
        return;
      }
      if (!manual && (job.polls >= 30 || age(job) < 0 || age(job) >= 180_000))
        return finish(job,null,false);
      job.polls = Math.min(job.polls + 1, 30);
      await save(job);
      const r = await send({v:2,type:"noi.dual.status",requestId:job.requestId,session:job.session},5_000);
      await finish(job,r,false);
    });
  }
  async function request(event) {
    if (!event.isTrusted || event.currentTarget !== start || start.disabled ||
        !active() || occupied || pending || paused || checking || state !== "ready") return;
    const input = params();
    if (!input) return;
    await withLock(async current => {
      if (current) {
        pending = true;
        tell("Đang có một lượt chờ xác nhận. Không gửi thêm.");
        schedule(current);
        return;
      }
      if (!active()) return;
      const grant = await session();
      if (!grant || !active()) {
        tell("Chưa gửi lượt đo. Không xác nhận được quyền hoặc trang đã mất tiêu điểm.");
        return;
      }
      const job = {
        requestId: grant.requestPrefix + "." + crypto.randomUUID(),
        session: grant.session, ...input, createdAt: Date.now(), polls: 0
      };
      if (!validId(job.requestId) || !scopeValid(job)) throw Error();
      await save(job); // Persist before dispatch. No automatic start on reopen, even after a crash.
      pending = true;
      const verified = await existing();
      if (!verified || !Object.keys(job).every(k => verified[k] === job[k])) throw Error();
      if (!active()) {
        await chrome.storage.session.remove(key);
        pending = false;
        tell("Trang đã mất tiêu điểm. Chưa gửi lượt đo.");
        return;
      }
      tell("Đang chờ Nối nhận yêu cầu…");
      const r = await send({
        v:2, type:"noi.dual.start", requestId:job.requestId, session:job.session, ...input
      },6_000);
      await finish(job,r,true);
    });
  }
  start.addEventListener("click", request);
  region.addEventListener("input", controls);
  scheme.addEventListener("change", controls);
  refresh.addEventListener("click", () => { readyCount = 0; void check(); });
  read.addEventListener("click", () => { void resume(true); });
  void check();
  void resume();
})();
