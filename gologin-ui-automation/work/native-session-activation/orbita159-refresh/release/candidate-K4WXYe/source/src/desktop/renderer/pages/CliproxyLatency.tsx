import { useState, useSyncExternalStore } from "react";
import { NoiLatencyLink } from "./NoiLatencyLink.js";
import { formatCliproxyTopNExport } from "../../../core/cliproxyTopNExport.js";
import { COUNTRY_OPTIONS } from "../../../core/countries.js";
import { Button, SectionTitle } from "../components/ui.js";

const countryNames = new Intl.DisplayNames("vi", { type: "region", fallback: "none" });
const countryOptions = COUNTRY_OPTIONS.filter(({ code }) => code !== "TH")
  .map(({ code, name }) => ({ code, name: countryNames.of(code) ?? name }))
  .sort((a, b) => a.name.localeCompare(b.name, "vi") || a.code.localeCompare(b.code));

type Protocol = "http" | "socks5";
type Report = Awaited<ReturnType<typeof window.gologin.rankCliproxy>>;
type Progress = Parameters<Parameters<typeof window.gologin.onCliproxyProgress>[0]>[0];

const statusLabels: Record<Progress["rows"][number]["status"], string> = {
  queued: "Đang chờ", running: "Đang đo", ok: "Đạt", failed: "Lỗi"
};
const formatMs = (ms: number) => ms.toLocaleString("vi-VN", { maximumFractionDigits: 1 }) + " ms";
interface View {
  region: string;
  quantity: string;
  top: string;
  protocol: Protocol;
  busy: boolean;
  report: Report | null;
  progress: Progress | null;
  origin: string;
  error: string;
  copyStatus: string;
}

// Private to this tab. Returning to it in the same app session does not allocate again.
let view: View = { region: "Rand", quantity: "60", top: "3", protocol: "socks5", busy: false,
  report: null, progress: null, origin: "", error: "", copyStatus: "" };
const subscribers = new Set<() => void>();
const snapshot = () => view;
const subscribe = (fn: () => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; };
function update(fields: Partial<View>) {
  view = { ...view, ...fields };
  subscribers.forEach(fn => fn());
}
function limit(s: string) {
  return /^\d{1,2}$/.test(s) && +s >= 1 && +s <= 60 ? +s : 0;
}
function params() {
  const quantity = limit(view.quantity), top = limit(view.top), region = view.region.trim();
  if (!quantity || !top || top > quantity || !/^(Rand|[A-Za-z]{2})$/i.test(region)) return null;
  return { region: /^rand$/i.test(region) ? "Rand" : region.toUpperCase(), quantity, duration: 10, protocol: view.protocol };
}
function winners(state: View) {
  const top = limit(state.top);
  if (!top || top > limit(state.quantity)) return [];
  const ranked = state.report?.ranked ?? (state.progress?.rows ?? []).flatMap(row =>
    row.status === "ok" && row.ms !== null ? [{ proxy: row.proxy, ms: row.ms }] : []);
  return ranked.slice().sort((a, b) => a.ms - b.ms).slice(0, top);
}
async function measure() {
  const request = params();
  if (!request || view.busy) return;
  update({ busy: true, report: null, progress: null, error: "", copyStatus: "", origin: request.region + " · " + request.protocol.toUpperCase() });
  let unsubscribe: (() => void) | undefined;
  let active = true;
  try {
    const runId = window.crypto.randomUUID();
    unsubscribe = window.gologin.onCliproxyProgress(progress => {
      if (active && progress.runId === runId) update({ progress });
    });
    const report = await window.gologin.rankCliproxy({ ...request, runId });
    update({ report });
  } catch {
    update({ error: "Không lấy hoặc đo được proxy. Kiểm tra kết nối, hạn mức CliProxy và IP công cộng trong whitelist, rồi thử lại." });
  } finally {
    active = false;
    try {
      unsubscribe?.();
    } finally {
      update({ busy: false });
    }
  }
}
async function copy(mode: "auth" | "raw", credentialLines = "") {
  const rows = winners(view);
  if (view.busy || !view.report || !rows.length) return;
  const report = view.report, top = view.top;
  try {
    const endpoints = rows.map(x => x.proxy);
    const output = mode === "auth" ? formatCliproxyTopNExport(endpoints, view.protocol, credentialLines)
      : { ok: true as const, text: endpoints.join("\r\n") };
    if (!output.ok) {
      const reasons = {
        missing: "Chưa có danh sách xác thực từ nhà cung cấp.",
        invalid: "Có dòng xác thực không nhập lại được. Kiểm tra định dạng host:port:username:password.",
        ambiguous: "Có nhiều thông tin xác thực khác nhau cho cùng một proxy trong Top N.",
        unmatched: "Chưa đủ dòng khớp giao thức và host:port của toàn bộ Top N."
      };
      update({ copyStatus: reasons[output.reason] + " Chưa sao chép." });
      return;
    }
    const result = await window.gologin.copyProxyText(output.text);
    if (report === view.report && top === view.top) update({ copyStatus: result.ok ? "Đã sao chép " + rows.length + " proxy." : "Chưa sao chép được. Hãy thử lại." });
  } catch {
    if (report === view.report && top === view.top) update({ copyStatus: "Chưa sao chép được. Hãy thử lại." });
  }
}
export function CliproxyLatency() {
  const s = useSyncExternalStore(subscribe, snapshot), picks = winners(s);
  const [credentialLines, setCredentialLines] = useState("");
  const request = params(), n = limit(s.top), qty = limit(s.quantity);
  const progress = s.progress;
  const inFlight = progress?.rows.filter(row => row.status === "running") ?? [];
  const fetching = s.busy && (!progress || progress.phase === "fetching");
  const percent = s.report ? 100 : progress && progress.total > 0
    ? Math.min(100, Math.floor(100 * progress.completed / progress.total)) : 0;
  const reset = (fields: Partial<View>) => {
    setCredentialLines("");
    update({ ...fields, error: "", copyStatus: "", report: null, progress: null });
  };
  return <div className="space-y-6">
    <SectionTitle title="CliProxy · Top N" description="Lấy danh sách từ API CliProxy rồi xếp hạng theo thời gian đến byte phản hồi HTTPS đầu tiên. Tab chỉ cung cấp kết quả để bạn sao chép." />
    <section className="panel space-y-5 p-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <label className="min-w-0 space-y-2 text-xs text-[#d1c2a2]"><span>Quốc gia / khu vực</span>
          <select className="control h-10 w-full px-3" value={s.region} disabled={s.busy}
            onChange={e => reset({ region: e.target.value })}>
            <option value="TH">Thái Lan (TH)</option>
            <option value="Rand">Ngẫu nhiên</option>
            {countryOptions.map(({ code, name }) => <option key={code} value={code}>{name} ({code})</option>)}
          </select></label>
        <label className="space-y-2 text-xs text-[#d1c2a2]"><span>Giao thức proxy</span>
          <select className="control h-10 w-full px-3" value={s.protocol} disabled={s.busy}
            onChange={e => reset({ protocol: e.target.value === "http" ? "http" : "socks5" })}>
            <option value="socks5">SOCKS5</option><option value="http">HTTP</option></select></label>
        <label className="space-y-2 text-xs text-[#d1c2a2]"><span>Số proxy lấy để đo</span>
          <input className="control h-10 w-full px-3" type="number" min={1} max={60} step={1}
            disabled={s.busy} value={s.quantity} onChange={e => reset({ quantity: e.target.value })} /></label>
        <label className="space-y-2 text-xs text-[#d1c2a2]"><span>Số proxy nhanh nhất (N)</span>
          <input className="control h-10 w-full px-3" type="number" min={1} max={qty || 60} step={1}
            value={s.top} onChange={e => update({ top: e.target.value, copyStatus: "" })} /></label>
      </div>
      <p className="text-xs leading-5 text-[#a99976]">Cần thêm IP công cộng của máy này vào whitelist của CliProxy trước. Mỗi lượt bấm có thể dùng hạn mức của gói. Mở tab và đổi N không gọi API.</p>
      {!request && <p role="alert" className="text-xs text-amber-100">Số mẫu và N từ 1 đến 60, với N không lớn hơn số mẫu.</p>}
      <Button disabled={!request || s.busy} onClick={() => { setCredentialLines(""); void measure(); }}>{s.busy ? (fetching ? "Đang lấy proxy…" : "Đang đo…") : "Lấy " + (qty || "…") + " proxy và đo"}</Button>
    </section>
    <NoiLatencyLink />
    {(s.busy || progress || s.report || s.error) && <section className="panel space-y-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-[#fff1cf]">Tiến độ đo</h2>
        <span className="text-tabular text-lg font-semibold text-mint-200">{percent}%</span>
      </div>
      <progress aria-label="Tiến độ đo proxy" value={percent} max={100}
        className="block h-2.5 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:rounded-full [&::-webkit-progress-bar]:bg-white/10 [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-mint-300" />
      <div className="space-y-2 text-sm text-[#d1c2a2]">
        {fetching ? <p>Đang lấy {progress?.requested ?? qty} proxy từ CliProxy…</p>
          : s.error ? <p>Lượt đo chưa hoàn tất.</p>
          : s.report ? <p>Đã hoàn tất: {progress?.completed ?? s.report.tested}/{progress?.total ?? s.report.tested} proxy.</p>
          : progress?.phase === "done" ? <p>Đang tổng hợp kết quả…</p>
          : <p>Đã đo {progress?.completed ?? 0}/{progress?.total ?? 0} proxy.</p>}
        {s.busy && <p className="text-xs text-[#a99976]">Bạn có thể chuyển sang tab khác rồi quay lại.</p>}
        {s.busy && inFlight.length > 0 && <div className="flex flex-wrap items-center gap-2">
          <span>Đang đo:</span>
          {inFlight.map(row => <code key={row.proxy} className="rounded bg-white/[0.06] px-2 py-1 text-xs">{row.proxy}</code>)}
        </div>}
      </div>
    </section>}
    <section className="panel space-y-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold text-[#fff1cf]">Kết quả nhanh nhất</h2>
        <Button variant="secondary" disabled={!picks.length || !s.report || s.busy} onClick={() => void copy("raw")}>Sao chép host:port (whitelist)</Button></div>
      {s.report && picks.length > 0 && <div className="space-y-2">
        <label className="block space-y-1 text-sm"><span>Danh sách proxy có xác thực (tùy chọn)</span>
          <textarea className="control block w-full p-2 font-mono [-webkit-text-security:disc]" rows={3}
            spellCheck={false} autoComplete="off" maxLength={500000} value={credentialLines}
            placeholder="protocol://host:port:username:password"
            onChange={e => { setCredentialLines(e.target.value); update({ copyStatus: "" }); }} /></label>
        <p className="text-xs text-[#a99976]">CliProxy whitelist chỉ trả host:port. Để sao chép cho ô nhập bốn trường, dán các dòng xác thực thật từ nhà cung cấp, mỗi dòng một proxy. Dòng không có tiền tố dùng giao thức đang chọn. Chỉ ghép dòng trùng giao thức, host và port; không gửi danh sách đi, không lưu và không kiểm tra đăng nhập.</p>
        <Button disabled={s.busy || !credentialLines.trim()} onClick={() => void copy("auth", credentialLines)}>Sao chép {picks.length} proxy có xác thực</Button>
      </div>}
      <div role="status" className="space-y-2 text-sm text-[#d1c2a2]">
        {s.busy && (picks.length ? <p>Bảng xếp hạng cập nhật sau mỗi phép đo.</p> : <p>Chưa có proxy đo thành công.</p>)}
        {s.error && <p className="text-amber-100">{s.error}</p>}
        {!s.report && !s.error && !s.busy && <p>Chưa có lần đo nào. Chọn N rồi bấm lấy proxy.</p>}
        {s.report && <p>{s.origin} · Yêu cầu {s.report.requested} · Đã đo {s.report.tested} · Đạt {s.report.ranked.length} · Lỗi {s.report.failed}</p>}
        {s.report && n > 0 && n <= qty && picks.length < n && <p className="text-amber-100">{picks.length ? "Chỉ có " + picks.length + "/" + n + " proxy đạt. Nút sao chép chỉ lấy các proxy này." : "Không có proxy đạt. Kiểm tra giao thức, whitelist và kết nối."}</p>}
        {s.copyStatus && <p>{s.copyStatus}</p>}
      </div>
      {picks.length > 0 && <div className="max-h-[430px] overflow-auto"><table className="w-full border-collapse text-left text-sm">
        <thead className="table-head sticky top-0"><tr><th className="p-3">Hạng</th><th className="p-3">Proxy</th><th className="p-3 text-right">Độ trễ</th></tr></thead>
        <tbody className="table-body divide-y divide-white/[0.06]">{picks.map((row, i) => <tr key={row.proxy}>
          <td className="p-3">{i + 1}</td><td className="p-3 font-mono">{row.proxy}</td><td className="p-3 text-right">{formatMs(row.ms)}</td>
        </tr>)}</tbody>
      </table></div>}
    </section>
    {progress && progress.rows.length > 0 && <section className="panel space-y-4 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-semibold text-[#fff1cf]">Hoạt động của tất cả proxy</h2>
        <span className="text-sm text-[#d1c2a2]">{progress.rows.length} proxy</span>
      </div>
      <div className="max-h-[430px] overflow-auto"><table className="w-full border-collapse text-left text-sm">
        <thead className="table-head sticky top-0"><tr><th scope="col" className="p-3">Proxy</th>
          <th scope="col" className="p-3">Trạng thái</th><th scope="col" className="p-3 text-right">Độ trễ</th></tr></thead>
        <tbody className="table-body divide-y divide-white/[0.06]">{progress.rows.map(row => <tr key={row.proxy}>
          <td className="p-3 font-mono">{row.proxy}</td>
          <td className={row.status === "ok" ? "p-3 text-mint-200" : row.status === "failed" ? "p-3 text-amber-100" : "p-3"}>{statusLabels[row.status]}</td>
          <td className="p-3 text-right">{row.ms === null ? "—" : formatMs(row.ms)}</td>
        </tr>)}</tbody>
      </table></div>
    </section>}
  </div>;
}
