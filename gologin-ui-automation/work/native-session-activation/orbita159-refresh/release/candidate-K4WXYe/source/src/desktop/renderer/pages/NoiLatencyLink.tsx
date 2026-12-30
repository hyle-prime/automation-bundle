import { useEffect, useRef, useState } from "react";
import { createNoiLatencyPoll } from "../noiLatencyPoll.js";
import type { NoiLatencyBridgeState } from "../../noiLatencyBridge.js";

const blank: NoiLatencyBridgeState = {running:false,enabled:false,needsSetup:false,paused:false,saved:0,pending:[],paired:0,queued:0,busy:false};

export function NoiLatencyLink() {
  const [id,setId]=useState("");
  const [state,setState]=useState<NoiLatencyBridgeState>(blank);
  const [working,setWorking]=useState(false);
  const [message,setMessage]=useState("");
  const [unavailable,setUnavailable]=useState(false);
  const pollRef=useRef<ReturnType<typeof createNoiLatencyPoll<NoiLatencyBridgeState>> | null>(null);
  useEffect(()=>{
    const poll=createNoiLatencyPoll(
      ()=>window.gologin.noiBridgeStatus(), setState, setWorking,
      failed=>setMessage(failed ? "Không hoàn tất được thao tác. Kiểm tra ID, trạng thái ứng dụng hoặc mã ghép nối." : ""),
      setUnavailable,
    );
    pollRef.current=poll;
    void poll.refresh();
    const timer=setInterval(poll.refresh,1400);
    return ()=>{poll.dispose();clearInterval(timer);pollRef.current=null;};
  },[]);
  function change(action:()=>Promise<NoiLatencyBridgeState>) {
    return pollRef.current?.change(action);
  }
  const warning=unavailable && <p role="status" className="text-xs text-amber-300">Chưa cập nhật được trạng thái Nối. Thông tin hiển thị có thể đã cũ.</p>;
  if (state.companion) return <section className="panel space-y-3 p-5">
    <h2 className="text-lg font-semibold text-[#fff1cf]">Kết nối với Nối</h2>
    {warning}
    <p role="status" className="text-sm text-[#d1c2a2]">{state.running
      ? "Dịch vụ Nối đang chạy. Mỗi profile cần được xác nhận riêng."
      : "Dịch vụ Nối chưa sẵn sàng. Operator đang kiểm tra kết nối tự động."}</p>
    {!state.running && <p className="text-xs text-[#a99976]">Trạng thái {state.companionPhase || "checking"}</p>}
    <p className="text-xs text-[#a99976]">Kết nối của từng profile được xác nhận riêng khi Nối trả trạng thái sẵn sàng. Mở tab này không lấy hoặc đổi proxy.</p>
  </section>;
  return <section className="panel space-y-3 p-5">
    <h2 className="text-lg font-semibold text-[#fff1cf]">Kết nối với Nối</h2>
    {warning}
    <p className="text-sm text-[#d1c2a2]">App mở kết nối nội bộ khi chạy, trừ khi bạn đã dừng. Chỉ nhập ID khi chưa có ID được ghép hoặc muốn thêm ID khác. Profile mới tự gửi mã; so mã trong cả hai cửa sổ trước khi chấp thuận.</p>
    {state.presetPairId && <p className="text-xs text-[#d1c2a2]">Đã thêm sẵn ID Nối: <code>{state.presetPairId}</code>. Profile mới vẫn phải xác nhận mã.</p>}
    <label className="block space-y-1 text-sm"><span>ID khác (32 chữ thường từ a đến p)</span>
      <input className="control block w-full p-2 font-mono" autoComplete="off" spellCheck={false}
        value={id} maxLength={32} onChange={e=>setId(e.target.value)} /></label>
    <div className="flex flex-wrap gap-2">
      <button className="control p-2" type="button" disabled={working||!/^[a-p]{32}$/.test(id.trim())}
        onClick={()=>void change(()=>window.gologin.noiBridgeStart(id.trim()))}>Thêm ID để ghép</button>
      {!state.running && (state.saved > 0 || state.paused || state.enabled) && <button className="control p-2" type="button" disabled={working}
        onClick={()=>void change(window.gologin.noiBridgeEnable)}>Bật kết nối</button>}
      {(state.running || state.enabled) && <button className="control p-2" type="button" disabled={working}
        onClick={()=>void change(window.gologin.noiBridgeStop)}>Dừng kết nối</button>}
    </div>
    <p role="status" className="text-sm text-[#d1c2a2]">{message || (state.error === "STORAGE"
      ? "Không đọc hoặc lưu được ghép nối an toàn. Không xác nhận được thay đổi cho lần mở sau."
      : state.error === "LISTEN" ? "Ứng dụng không mở được kết nối nội bộ. Kiểm tra có bản app khác đang mở không."
      : state.needsSetup ? "Đang bật · cần thêm ID Nối lần đầu."
      : state.running ? "Đang bật · " + state.paired + " profile đã ghép · " + state.queued + " đang chờ" + (state.busy ? " · đang đo" : "")
      : state.paused ? "Đã dừng. Kết nối sẽ không tự bật lại khi mở app."
      : state.saved ? "Chưa bật. Đã lưu " + state.saved + " profile đã ghép."
      : "Chưa bật kết nối. Mở ghép nối lần đầu.")}</p>
    {state.nativeCapacity && <p role="status" className="text-sm text-[#d1c2a2]">
      Phiên Native {state.nativeCapacity.used}/{state.nativeCapacity.limit} · Đang chờ xác nhận {state.nativeCapacity.pending}
      {state.nativeCapacity.lastRefusalAt !== undefined && <span> · Đã từ chối {state.nativeCapacity.refusals} lượt do đầy phiên (PAIR_FULL). Lần gần nhất {new Date(state.nativeCapacity.lastRefusalAt).toLocaleString("vi-VN")}</span>}
    </p>}
    <p className="text-xs text-[#a99976]">{state.pairingUntil && state.pairingUntil > Date.now()
      ? "Đang nhận ghép mới trong " + Math.ceil((state.pairingUntil-Date.now())/1000) + " giây."
      : "Chưa mở cửa sổ cho ID mới. Với ID đã biết, profile mới vẫn phải được bạn xác nhận mã."}</p>
    {state.pending.map(row=><div key={row.clientId} className="flex flex-wrap items-center gap-2">
      <span>Mã đối chiếu: <code>{row.fingerprint}</code></span>
      <button className="control p-2" type="button" disabled={working}
        onClick={()=>void change(()=>window.gologin.noiBridgeApprove(row.clientId,row.fingerprint))}>Chấp thuận nếu mã khớp</button>
    </div>)}
    <p className="text-xs text-[#a99976]">Mở lại app không đo tự động. Nối có thể cần ghép lại nếu Orbita đóng hoặc tiện ích được nạp lại. Dừng kết nối cũng tắt tự kết nối lần sau.</p>
  </section>;
}
