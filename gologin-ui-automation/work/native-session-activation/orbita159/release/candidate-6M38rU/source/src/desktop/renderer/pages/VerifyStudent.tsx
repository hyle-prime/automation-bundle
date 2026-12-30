import { useEffect, useRef, useState } from "react";
import type { StudentRecord } from "../../../core/studentVerificationData.js";
import type { StudentJob } from "../../../core/studentVerificationService.js";
import type { GmailAuthorizationDiagnostic } from "../../../core/studentGmail.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";

const inputStyle = "focus-ring w-full rounded-lg border border-white/15 bg-black/25 px-3 py-2 text-sm text-[#fff1cf]";
const terminalStates = new Set(["verified", "rejected", "manual_required", "unknown", "cancelled", "failed"]);
const outlookMessages: Record<string,string> = {
  outlook_pool_unavailable: 'Không đọc được file kho Outlook.',
  outlook_pool_invalid: 'Kho Outlook phải có đúng bốn cột email|password|refresh_token|client_id trên mỗi dòng.',
  outlook_account_missing: 'Không tìm thấy đúng email trong kho Outlook.',
  outlook_account_conflict: 'Kho Outlook có thông tin OAuth khác nhau cho cùng một email.',
  outlook_authorization_failed: 'dongvanfb từ chối đọc Outlook. Kiểm tra refresh token và client ID trong kho mail.',
  outlook_mailbox_mismatch: 'Email dongvanfb trả về không khớp tài khoản đã chọn.',
  outlook_graph_failed: 'API dongvanfb chưa đọc được hộp thư. Kiểm tra kết nối hoặc thử lại nút kiểm tra.'
};
const authorizationPhases: Record<string, string> = {
  idle: "Chưa có chẩn đoán cấp quyền trong phiên Operator này.",
  opening_authorization: "Đang mở trang cấp quyền Google.",
  awaiting_callback: "Đang chờ Google trả kết quả về Operator. Hoàn tất màn hình cấp quyền trong profile.",
  exchanging_token: "Đã nhận kết quả Google; đang đổi mã lấy quyền truy cập Gmail.",
  checking_mailbox: "Đang kiểm tra hộp thư được cấp quyền.",
  connected: "Cấp quyền Gmail đã hoàn tất.",
  failed: "Lượt cấp quyền chưa hoàn tất trong Operator."
};
const authorizationReasons: Record<string, string> = {
  opener_failed: "Không mở được tab cấp quyền.", callback_timeout: "Hết thời gian chờ callback về máy.",
  callback_invalid_state: "Callback không thuộc lượt cấp quyền hiện tại.", authorization_denied: "Google chưa trả mã cấp quyền hợp lệ.",
  token_http_error: "Google từ chối bước đổi mã lấy token.", mailbox_http_error: "Gmail API từ chối kiểm tra hộp thư.",
  mailbox_mismatch: "Hộp thư được cấp quyền không khớp rueamcseawe@gmail.com.", token_storage_failed: "Không lưu được quyền vào kho mã hóa.",
  cancelled: "Lượt cấp quyền đã bị hủy.", authorization_failed: "Không hoàn tất được lượt cấp quyền."
};
function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return <label className="grid gap-2"><span className="text-xs font-semibold text-[#efe2c2]">{label}</span>{children}</label>;
}
export function VerifyStudent() {
  const [path, setPath] = useState("C:\\New_folder\\Code\\python\\Uzebekistan\\Student_info.txt");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [oauthConfigured, setOauthConfigured] = useState(false);
  const [gmail, setGmail] = useState<{ connected: boolean; email?: string }>({ connected: false });
  const [mailProvider,setMailProvider]=useState<'gmail'|'outlook'>('outlook');
  const [configuredMailProvider,setConfiguredMailProvider]=useState<'gmail'|'outlook'>('outlook');
  const [configuredOutlookPath,setConfiguredOutlookPath]=useState('');
  const [outlookPath,setOutlookPath]=useState('C:\\New_folder\\Code\\python\\Uzebekistan\\kho_outlook.txt');
  const [outlook,setOutlook]=useState<{accounts:number;ready:boolean;error?:string}>({accounts:0,ready:false});
  const [checkEmail,setCheckEmail]=useState('');
  const [mailChecked,setMailChecked]=useState(false);
  const [authorization, setAuthorization] = useState<GmailAuthorizationDiagnostic>();
  const [records, setRecords] = useState<StudentRecord[]>([]);
  const [recordIndex, setRecordIndex] = useState(0);
  const [previewPath, setPreviewPath] = useState("");
  const [configuredPath, setConfiguredPath] = useState("");
  const [flowRunLimit, setFlowRunLimit] = useState(51);
  const [configuredFlowRunLimit, setConfiguredFlowRunLimit] = useState(51);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [jobs, setJobs] = useState<StudentJob[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const pathRef = useRef(path);
  pathRef.current = path;

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const [status, setup] = await Promise.all([window.gologin.studentStatus(), window.gologin.studentSetup()]);
        if (!cancelled) { setConfiguredMailProvider(setup.mailProvider);setConfiguredOutlookPath(setup.outlookPath);setOutlook(setup.outlook); setJobs(status); setGmail(setup.gmail); setAuthorization(setup.authorization); setOauthConfigured(setup.oauthConfigured); setBridgeReady(setup.bridgeReady); setConfiguredPath(setup.path); setConfiguredFlowRunLimit(setup.flowRunLimit); }
      } catch { if (!cancelled) setError("Không đọc được trạng thái Verify. Kiểm tra kết nối Operator."); }
      finally { if (!cancelled) timer = setTimeout(() => void refresh(), 2000); }
    };
    void window.gologin.studentSetup().then(setup => { if (!cancelled) { setMailProvider(setup.mailProvider);setOutlookPath(setup.outlookPath);setPath(setup.path); setFlowRunLimit(setup.flowRunLimit); } }).catch(() => undefined);
    void refresh();
    return () => { cancelled = true; mounted.current = false; if (timer) clearTimeout(timer); };
  }, []);
  const runAction = async (action: () => Promise<void>) => {
    setBusy(true); setError("");
    try { await action(); } catch (failure) {
      const message=failure instanceof Error?failure.message:'';
      const code=message.match(/\boutlook_[a-z_]+\b/)?.[0];
      const reason=message.match(/:\s*(vendor_rejected)\b/)?.[1];
      if (mounted.current) setError(code&&outlookMessages[code]?`${outlookMessages[code]}${reason?` (${reason})`:''}`:
        message&&!/token|secret|Bearer|ya29\.|access_token|refresh_token/i.test(message)?message:"Thao tác không thành công. Kiểm tra cấu hình kết nối.");
    } finally { if (mounted.current) setBusy(false); }
  };
  const preview = async () => {
    const requestedPath = path.trim(); setPreviewPath("");
    const result = await window.gologin.studentPreview(requestedPath);
    if (!mounted.current || pathRef.current.trim() !== requestedPath) return;
    setRecords(result.records);
    setRecordIndex(0);
    setGmail(result.gmail); setOauthConfigured(result.oauthConfigured); setJobs(result.jobs); setPreviewPath(requestedPath);
  };
  const record = records[recordIndex];
  const running = jobs.some(job => !terminalStates.has(job.state));
  return <div className="space-y-6 p-7">
    <SectionTitle title="Verify student" description="Nhấn Ctrl+Shift+3 trong mỗi profile để bắt đầu. Mỗi profile nhận một hồ sơ riêng từ hàng đợi TXT." />
    {error && <div role="alert" className="rounded-lg border border-red-300/30 bg-red-300/10 p-4 text-sm text-red-100">{error}</div>}
    <section className="surface-card space-y-3 p-5" aria-label="Phím tắt extension">
      <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-[#efe2c2]">Kích hoạt: <kbd className="rounded border border-white/20 px-2 py-1">Ctrl+Shift+3</kbd></p><Chip tone={bridgeReady ? "success" : "warning"}>{bridgeReady ? "Operator sẵn sàng nhận extension" : "Chưa kết nối bridge"}</Chip></div>
      <p className="text-sm leading-6 text-[#d1c2a2]">Nhấn Ctrl+Shift+3 để chạy với hồ sơ trong TXT. Bộ đếm bắt đầu từ lượt 1 và tăng mỗi khi chạy lại toàn bộ luồng. Lỗi 429 và Verification Limit Exceeded tự chạy lại đến đủ số lượt; xác minh thành công thì dừng ngay. Lỗi Gmail, kết quả gửi chưa rõ, hồ sơ bị từ chối hoặc giới hạn tài liệu có thể dừng sớm; lý do hiển thị trong trạng thái tác vụ. Kiểm tra trạng thái tác vụ để biết hồ sơ đã được trả về TXT hay được giữ để kiểm tra. Hồ sơ đã gửi được giữ ngoài TXT để tránh gửi trùng. Nếu Chrome chưa gán phím tắt, đặt Ctrl+Shift+3 tại chrome://extensions/shortcuts.</p>
    </section>
    <section className="surface-card space-y-4 p-5" aria-label="Dữ liệu sinh viên">
      <h2 className="text-lg font-semibold text-[#fff1cf]">Thông tin điền form</h2>
      <p className="text-sm leading-6 text-[#d1c2a2]">Mỗi hồ sơ có đúng 7 dòng: trường, tên, họ, tháng sinh (1–12), ngày sinh, năm sinh, email điền form. Ngăn cách hai hồ sơ bằng một dòng trống. File chỉ chứa giá trị các fields.</p>
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-64 flex-1"><Field label="Student_info.txt"><input className={inputStyle} value={path} disabled={busy || running} onChange={event => { setPath(event.target.value); setPreviewPath(""); setRecords([]); }} /></Field></div>
        <div className="w-44"><Field label="Số lượt chạy tối đa"><input type="number" min={1} max={1001} step={1} className={inputStyle} value={flowRunLimit} disabled={busy || running} onChange={event => setFlowRunLimit(Number(event.target.value))} /></Field></div>
        <Button variant="secondary" disabled={busy || running || !path.trim()} onClick={() => void runAction(preview)}>Đọc và xem trước</Button>
        <Button variant="secondary" disabled={busy || running || previewPath !== path.trim() || !Number.isInteger(flowRunLimit) || flowRunLimit < 1 || flowRunLimit > 1001} onClick={() => void runAction(async () => { await window.gologin.studentConfigure({ path: path.trim(), flowRunLimit, automaticRestartLimit: flowRunLimit - 1,mailProvider,outlookPath:outlookPath.trim() }); setConfiguredPath(path.trim()); setConfiguredFlowRunLimit(flowRunLimit); })}>Lưu cấu hình Verify</Button>
      </div>
      <p className="text-xs leading-5 text-[#a99976]">Mặc định 51 lượt, gồm lượt đầu tiên và tối đa 50 lượt chạy lại. Khi gặp Verification Limit Exceeded, HTTP 429 hoặc liên kết email hiện “We couldn't continue your verification”, luồng tự chạy lại đến giới hạn. Thành công sẽ dừng ngay. Đặt 1 để chỉ chạy một lượt.</p>
      {previewPath && records.length === 0 && <p role="status" className="text-sm text-amber-100">File đang trống. Thêm 7 dòng thông tin thật rồi đọc lại.</p>}
      {records.length > 0 && <>
        <Field label="Xem trước hồ sơ"><select className={inputStyle} value={recordIndex} disabled={busy} onChange={event => setRecordIndex(Number(event.target.value))}>{records.map((item, index) => <option key={index} value={index}>{index + 1}. {item.firstName} {item.lastName} — {item.schoolName}</option>)}</select></Field>
        {record && <dl className="grid gap-2 rounded-lg bg-black/20 p-4 text-sm text-[#d1c2a2] sm:grid-cols-2">
          <div><dt className="text-xs text-[#a99976]">Trường</dt><dd>{record.schoolName}</dd></div>
          <div><dt className="text-xs text-[#a99976]">Họ tên</dt><dd>{record.firstName} {record.lastName}</dd></div>
          <div><dt className="text-xs text-[#a99976]">Ngày sinh (năm-tháng-ngày)</dt><dd>{record.birthYear}-{String(record.birthMonth).padStart(2, "0")}-{String(record.birthDay).padStart(2, "0")}</dd></div>
          <div><dt className="text-xs text-[#a99976]">Email điền form</dt><dd className="break-all">{record.email}</dd></div>
        </dl>}
      </>}
      {configuredPath === path.trim() && configuredFlowRunLimit === flowRunLimit && configuredMailProvider===mailProvider && configuredOutlookPath===outlookPath.trim() && <Chip tone="success">Cấu hình Verify đang được sử dụng</Chip>}
    </section>
    <section className="surface-card space-y-4 p-5" aria-label="Hộp thư nhận xác minh">
      <h2 className="text-lg font-semibold text-[#fff1cf]">Hộp thư nhận xác minh</h2>
      <Field label="Dịch vụ đọc thư"><select className={inputStyle} value={mailProvider} disabled={busy||running} onChange={event=>setMailProvider(event.target.value as 'gmail'|'outlook')}><option value="outlook">Outlook — dongvanfb</option><option value="gmail">Gmail API</option></select></Field>
      {mailProvider==='outlook'&&<>
        <Field label="Kho Outlook TXT"><input className={inputStyle} value={outlookPath} disabled={busy||running} onChange={event=>setOutlookPath(event.target.value)}/></Field>
        <p className="text-sm text-[#d1c2a2]">Mỗi dòng: email|password|refresh_token|client_id. Email trong hồ sơ chọn đúng tài khoản. Operator gửi email, refresh token và client ID đến API dongvanfb để đọc thư. Mật khẩu không được gửi; kho TXT được giữ để dùng lại.</p>
        <Chip tone={outlook.ready?'success':'warning'}>{outlook.ready?`${outlook.accounts} tài khoản trong kho`:'Kho mail chưa sẵn sàng'}</Chip>
        {outlook.error&&<p role="status" className="text-sm text-amber-100">{outlookMessages[outlook.error]??outlook.error}</p>}
        <div className="flex flex-wrap items-end gap-3"><div className="min-w-64 flex-1"><Field label="Email cần kiểm tra"><input type="email" className={inputStyle} value={checkEmail} autoComplete="off" onChange={event=>{setCheckEmail(event.target.value);setMailChecked(false);}}/></Field></div><Button variant="secondary" disabled={busy||running||!checkEmail.trim()||configuredOutlookPath!==outlookPath.trim()} onClick={()=>void runAction(async()=>{setMailChecked(false);await window.gologin.studentOutlookCheck(checkEmail.trim());setMailChecked(true);})}>Kiểm tra đọc mail</Button></div>
        {mailChecked&&<p role="status" className="text-sm text-green-200">Đã đọc được đúng hộp thư Outlook qua dongvanfb.</p>}
      </>}
    </section>
    {mailProvider==='gmail'&&<section className="surface-card space-y-4 p-5" aria-label="Kết nối Gmail">
      <div className="flex flex-wrap items-center justify-between gap-3"><h2 className="text-lg font-semibold text-[#fff1cf]">Gmail API</h2><Chip tone={gmail.connected ? "success" : "warning"}>{gmail.connected ? "Đã kết nối: " + (gmail.email ?? "") : "Chưa kết nối"}</Chip></div>
      <p className="text-sm leading-6 text-[#d1c2a2]">Nhập OAuth Desktop client một lần. Khi chưa kết nối Gmail, Ctrl+Shift+3 sẽ mở bước cấp quyền đọc hộp thư rueamcseawe@gmail.com ngay trong profile.</p>
      {authorization && !gmail.connected && <p role="status" className="text-sm leading-6 text-amber-100">{authorizationPhases[authorization.phase] ?? "Đang kiểm tra cấp quyền Gmail."}{authorization.reason ? " " + (authorizationReasons[authorization.reason] ?? "Kiểm tra kết nối Gmail.") : ""}{authorization.httpStatus ? ` HTTP ${authorization.httpStatus}.` : ""}</p>}
      <p className="text-sm leading-6 text-[#d1c2a2]">Email trong TXT là địa chỉ nhận của từng tác vụ, kể cả alias. Thư phải khớp chính xác địa chỉ nhận, mã phiên và chương trình; dấu chấm và phần +alias được giữ nguyên. Nếu form yêu cầu email do trường cấp, phải dùng địa chỉ đáp ứng yêu cầu đó.</p>
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="OAuth client ID"><input className={inputStyle} value={clientId} disabled={busy || running} onChange={event => setClientId(event.target.value)} autoComplete="off" /></Field>
        <Field label="Client secret (nếu có)"><input type="password" className={inputStyle} value={clientSecret} disabled={busy || running} onChange={event => setClientSecret(event.target.value)} autoComplete="new-password" /></Field>
      </div>
      <div className="flex flex-wrap gap-3">
        <Button variant="secondary" disabled={busy || running} onClick={() => void runAction(async () => { const result = await window.gologin.studentImportOAuth(); if (result) { setOauthConfigured(result.oauthConfigured); setGmail(result.gmail); setClientId(""); setClientSecret(""); } })}>Import OAuth JSON</Button>
        <Button variant="secondary" disabled={busy || running || !clientId.trim()} onClick={() => void runAction(async () => { try { const result = await window.gologin.studentSaveOAuth({ clientId: clientId.trim(), ...(clientSecret ? { clientSecret } : {}) }); setOauthConfigured(result.oauthConfigured); setGmail(result.gmail); } finally { setClientSecret(""); } })}>Lưu OAuth</Button>
        {oauthConfigured && <Chip>Đã có cấu hình OAuth</Chip>}
      </div>
    </section>}
    <section className="surface-card space-y-3 p-5" aria-label="Trạng thái tác vụ">
      <h2 className="text-lg font-semibold text-[#fff1cf]">Trạng thái</h2>
      {jobs.length === 0 && <p className="text-sm text-[#a99976]">Chưa có tác vụ.</p>}
      <div aria-live="polite" className="space-y-3">{jobs.map(job => {
        const count = job.flowRunCount ?? (job.restartCount ?? 0) + 1;
        const limit = job.flowRunLimit ?? (job.automaticRestartLimit ?? 50) + 1;
        return <article key={job.id} className="space-y-2 rounded-lg border border-white/10 p-4 text-sm text-[#d1c2a2]">
        <div className="flex flex-wrap gap-2"><Chip>{job.state}</Chip><span className="text-xs text-[#a99976]">Profile phiên {job.profileId.slice(0, 8)} · Tác vụ {job.id.slice(0, 8)}</span></div><p>{job.message}</p><p className="font-semibold text-[#efe2c2]">Lượt chạy: {count} / {limit}</p><progress className="h-2 w-full" aria-label={`Lượt chạy tác vụ ${job.id.slice(0, 8)}`} aria-valuetext={`Lượt chạy: ${count} / ${limit}`} value={count} max={limit} />{job.failure && <p className="text-xs text-amber-100">Bước: {job.failure.command} · Mã lỗi: {job.failure.code}{job.failure.field ? ` · Ô: ${job.failure.field}` : ''}</p>}<p className="text-xs text-[#a99976]">Cập nhật: {new Date(job.updatedAt).toLocaleString("vi-VN")}</p>
        <div className="flex flex-wrap gap-2"><Chip tone={job.sheerIdVerified ? "success" : "neutral"}>SheerID: {job.sheerIdVerified ? "đã xác minh" : "chưa xác nhận"}</Chip><Chip tone={job.offerGranted ? "success" : "neutral"}>Ưu đãi ChatGPT: {job.offerGranted ? "đã áp dụng" : "chưa xác nhận"}</Chip></div>
      </article>; })}</div>
    </section>
  </div>;
}
