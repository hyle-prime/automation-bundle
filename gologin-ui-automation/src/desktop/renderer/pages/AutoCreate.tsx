import { AUTO_CREATE_SLOT_MAX_AGE_MINUTES, DEFAULT_PROXY_BATCH_SIZE } from "../../../core/autoCreateLimits.js";
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, CheckCircle, EnvelopeSimple, SlidersHorizontal, ListBullets, ShieldCheck, Trash, Pulse, ArrowsClockwise, Pause, Play, Stop } from "@phosphor-icons/react";
import { Button, Chip } from "../components/ui.js";
import { DEFAULT_TRUSTSOURCE_API_URL, safeAdmissionReason,
  type AutoCreateSettings, type AutoCreateSnapshot } from "../../../core/autoCreateTypes.js";
import { preflightAutoCreateStart } from "../../../core/autoCreateTransport.js";
import { autoCreateStartErrorMessage } from "../autoCreateStartError.js";
import { latestSnapshot, resumeMessage } from "../../../core/autoCreateCapabilities.js";
import { evidenceLabel } from "../../../core/autoCreateEvidence.js";
import { pollAutoCreateStatus } from "../autoCreateStatusPoll.js";
import { SuccessAccountsDialog, type CopyMarker } from "../components/SuccessAccountsDialog.js";
import { canClearSuccessAccounts } from "../../autoCreateClearGuard.js";
import { submitAutoCreateInput } from "../autoCreateStartInput.js";

const defaults: AutoCreateSettings = {
  targetSlots: 9,
  proxyBatchSize: DEFAULT_PROXY_BATCH_SIZE,
  proxyProtocol: "socks5",
  proxySource: "noi",
  trustSourceApiUrl: DEFAULT_TRUSTSOURCE_API_URL,
  maxLatencyMs: 3000,
  healthIntervalMs: 60_000,
  consecutiveProxyFailures: 2,
  maxAccountAttempts: 3,
  closedGraceMs: 5_000,
  cleanupLocalCache: false
};

const actionErrors = {
  start: "Start or resume failed. Input cleared.",
  pause: "Pause could not be confirmed.",
  stop: "Stop could not be confirmed. Input cleared; the queue may still be active."
} as const;

export function AutoCreatePendingCounts({ closedNoiReviewCount = 0, pendingNoiWorkflowCount = 0 }:
  Pick<AutoCreateSnapshot, "closedNoiReviewCount" | "pendingNoiWorkflowCount">) {
  return <>
    {closedNoiReviewCount > 0 && <Chip tone="warning">Closed profiles awaiting review: {closedNoiReviewCount}</Chip>}
    {pendingNoiWorkflowCount > 0 && <Chip>Detached workflows awaiting results: {pendingNoiWorkflowCount}</Chip>}
  </>;
}

export function AutoCreateAdmissionHold({ hold }: { hold?: AutoCreateSnapshot["admissionHold"] }) {
  if (!hold) return null;
  const reason = safeAdmissionReason(hold.reason);
  const seconds = Math.max(0, Math.floor(hold.blockedForSeconds));
  const duration = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  const message = reason === "IDENTITY_CONFLICT" ? "The browser identity conflicts with the previous session."
    : reason === "NATIVE_UNCONFIRMED" ? "Native session release is unconfirmed."
    : reason === "PROCESS_PRESENT" ? "The previous browser is running again."
    : reason === "STALE_OBSERVATION" ? "The previous check expired before reservation."
    : "The previous session could not be verified.";
  return <p role="status" className="rounded-md border border-amber-400/30 bg-amber-400/10 px-3 py-2 text-sm text-amber-100">
    <strong>New profiles on hold for {duration} · previous slot {hold.slot}</strong>{" "}
    {message} Operator will recheck automatically. <code>{reason}</code>
  </p>;
}

function tone(state: string): "success" | "warning" | "danger" | "neutral" {
  if (state === "RUNNING") return "success";
  if (/FAILED|UNKNOWN|UNCONFIRMED|CLEANUP|SUSPECT/.test(state)) return "warning";
  if (state === "STOPPED") return "danger";
  return "neutral";
}

const formatCount = new Intl.NumberFormat("vi-VN").format;

function metricSize(value?: number | null) {
  const digits = String(value ?? 0).length;
  return digits <= 3 ? "normal" : digits === 4 ? "medium" : digits <= 6 ? "wide" : digits <= 9 ? "long" : "extended";
}

export function AutoCreateMetrics({ count, progress, inputCount, active, onView }: {
  count: number | null | undefined; progress?: AutoCreateSnapshot["queueProgress"]; inputCount: number; active: boolean;
  onView?: () => void;
}) {
  const total = active ? progress?.total : inputCount;
  const reached = active ? progress?.reached : 0;
  const percent = total && reached != null ? Math.min(100, reached * 100 / total) : 0;
  const positionLabel = total == null ? "Không có hàng đợi gốc" : !total ? "Chưa nhập danh sách"
    : active && reached ? "Vị trí trong danh sách gốc" : "Theo thứ tự nhập";
  return <section aria-label="Tiến độ Auto Create" className="ac-metrics">
    <article className="ac-stat ac-success" data-size={metricSize(count)}>
      <h2><CheckCircle size={21} weight="bold" aria-hidden="true" />Thành công</h2>
      <div className="ac-figure"><span>{count == null ? "—" : formatCount(count)}</span></div>
      <div className="ac-success-footer">
        <p>{count === null ? "Không đọc được tệp" : count === undefined ? "Đang đọc tệp…" : "Tài khoản đã lưu"}</p>
        <button className="ac-view focus-ring" type="button" aria-haspopup="dialog" onClick={onView}>
          Xem danh sách<ArrowRight size={16} weight="bold" aria-hidden="true" />
        </button>
      </div>
    </article>
    <article className="ac-stat ac-position" data-size={metricSize(Math.max(reached ?? 0, total ?? 0))}>
      <h2><EnvelopeSimple size={21} weight="bold" aria-hidden="true" />Tiến độ email</h2>
      <div className="ac-figure"><span>{reached == null ? "—" : formatCount(reached)}</span>
        <small>/ {total == null ? "—" : formatCount(total)}</small>
      </div>
      <div className="ac-progress">
        <div className="ac-progress-caption">
          <span>{positionLabel}</span>
          <strong>{total == null ? "—" : Math.floor(percent) + "%"}</strong>
        </div>
        <div className="ac-track" role="progressbar" aria-label="Vị trí trong danh sách"
          aria-valuenow={total == null ? undefined : percent}
          title="Tỷ lệ theo vị trí email, không phải tỷ lệ thành công">
          <div style={{ width: percent + "%" }} />
        </div>
      </div>
    </article>
  </section>;
}

export function AutoCreate() {
  const [successCount, showCount] = useSuccessCount();
  const [viewingSuccess, setViewingSuccess] = useState(false);
  const [marker, setMarker] = useState<CopyMarker>();
  const accountInput = useRef<HTMLTextAreaElement>(null);
  const accountClearRevision = useRef(0);
  const [accountCount, setAccountCount] = useState(0);
  const [settings, setSettings] = useState(defaults);
  const [snapshot, setSnapshot] = useState<AutoCreateSnapshot | null>(null);
  const [busy, setBusy] = useState<"start" | "pause" | "stop" | "">("");
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const [error, setError] = useState("");
  const actionPending = useRef<"start" | "pause" | "stop" | null>(null);
  const actionSequence = useRef(0);
  const acceptSnapshot = useCallback((value: AutoCreateSnapshot) => {
    setSnapshot(current => latestSnapshot(current, value));
  }, []);

  useEffect(() => {
    const input = accountInput.current;
    const dispose = pollAutoCreateStatus(window.gologin, acceptSnapshot, setStatusUnavailable, window);
    return () => { if (input) input.value = ""; dispose(); };
  }, [acceptSnapshot]);

  const clearAccounts = useCallback(() => {
    accountClearRevision.current++;
    if (accountInput.current) accountInput.current.value = "";
    setAccountCount(0);
  }, []);
  useEffect(() => {
    if ((snapshot?.mode ?? "stopped") !== "stopped") clearAccounts();
  }, [snapshot?.mode, clearAccounts]);
  const updateNumber = (key: keyof AutoCreateSettings, raw: string) => {
    const value = Number(raw);
    if (Number.isFinite(value)) setSettings((current) => ({ ...current, [key]: value }));
  };
  const execute = async (action: "start" | "pause" | "stop") => {
    if (!snapshot || (actionPending.current && (action !== "stop" || actionPending.current === "stop"))) return;
    actionPending.current = action;
    const sequence = ++actionSequence.current;
    const target = { runId: snapshot.runId, generation: snapshot.generation };
    const intent = snapshot.mode === "paused" ? "resume" : "start";
    setBusy(action); setError("");
    const clearRevisionAtStart = accountClearRevision.current;
    if (action === "stop") clearAccounts();
    try {
      let value: AutoCreateSnapshot;
      if (action === "start" && intent === "resume") {
        value = await window.gologin.resumeAutoCreate(target);
      } else if (action === "start") {
        await preflightAutoCreateStart(() => window.gologin.getAutoCreateStatus(), settings);
        const ownsInput = () => sequence === actionSequence.current &&
          accountClearRevision.current === clearRevisionAtStart && accountInput.current !== null;
        if (!ownsInput()) return;
        value = await submitAutoCreateInput(() => accountInput.current?.value ?? "", () => { if (ownsInput()) clearAccounts(); },
          accountsText => window.gologin.startAutoCreate({ accountsText, settings }, target));
      } else {
        value = action === "pause" ? await window.gologin.pauseAutoCreate(target) : await window.gologin.stopAutoCreate(target);
      }
      if (sequence === actionSequence.current) acceptSnapshot(value);
    } catch (error) {
      if (action !== "start") { if (sequence === actionSequence.current) setError(actionErrors[action]); return; }
      // Only fixed reasons cross this display boundary, even for foreign IPC errors.
      if (sequence === actionSequence.current) setError(autoCreateStartErrorMessage(error, accountClearRevision.current !== clearRevisionAtStart));
    }
    finally { if (sequence === actionSequence.current) { actionPending.current = null; setBusy(""); } }
  };
  const mode = snapshot?.mode ?? "stopped";
  const previousProxySource = mode !== "stopped" && snapshot?.settings.proxySource !== "noi";

  return <div className="ac-page">
    <header className="ac-header">
      <div>
        <div className="ac-title"><h1>Auto Create</h1>
          <span className="ac-mode" data-state={statusUnavailable ? "unknown" : mode}>{statusUnavailable || !snapshot ? "Chưa rõ" : mode === "running" ? "Đang chạy" : mode === "paused" ? "Tạm dừng" : mode === "stopped" ? "Đã dừng" : mode}</span>
        </div>
        <p>Mỗi lượt mới có tối đa 9 slot, không tính các trình duyệt đang mở.</p>
      </div>
      <AutoCreateControls snapshot={snapshot} busy={busy !== ""} stopping={busy === "stop"} accountCount={accountCount} execute={execute} />
    </header>
    <AutoCreateMetrics onView={() => setViewingSuccess(true)} count={successCount} progress={snapshot?.queueProgress}
      inputCount={accountCount} active={mode !== "stopped" || (!!snapshot?.queueProgress && accountCount === 0)} />
    {viewingSuccess && <SuccessAccountsDialog count={successCount} onCount={showCount}
      canClear={!busy && !statusUnavailable && canClearSuccessAccounts(snapshot)}
      marker={marker} onMarker={setMarker} onClose={() => setViewingSuccess(false)} />}
    {mode === "paused" && <p role="status" className="text-sm text-amber-100">{resumeMessage(snapshot?.capabilities)}</p>}

    <section className="ac-workspace">
      <div className="ac-box ac-queue">
        <div className="ac-row">
          <label htmlFor="auto-create-accounts"><ListBullets size={20} />Danh sách tài khoản</label>
          <span className="ac-lines">{formatCount(accountCount)} dòng</span>
          <button type="button" className="ac-clear focus-ring" onClick={clearAccounts} disabled={!accountCount}><Trash size={15} />Xóa nội dung</button>
        </div>
        <textarea id="auto-create-accounts" ref={accountInput} disabled={mode !== "stopped" || busy !== ""}
          onChange={(event) => setAccountCount(event.currentTarget.value.split(/\r?\n/).filter((line) => line.trim()).length)} spellCheck={false} autoComplete="off"
          className="control resize-y [-webkit-text-security:disc]"
          placeholder={"Email    ⇥    Mật khẩu    ⇥    Mã bí mật TOTP"} />
        <p className="ac-note"><ShieldCheck size={17} />Nội dung được xóa sau khi gửi, trừ khi cần đối soát.</p>
      </div>
      <div className="ac-box ac-settings">
        <h2 className="ac-row"><SlidersHorizontal size={20} />Cấu hình chạy</h2>
        <div className="grid grid-cols-2 gap-3">
        {([
          ["Số slot", "targetSlots", 1, 9, 1], ["Số lần thử / tài khoản", "maxAccountAttempts", 1, 10, 1]
        ] as const).map(([label, key, min, max, step]) => <label key={key} className="space-y-2 text-[#d1c2a2]">
          <span>{label}</span><input className="control h-10 w-full px-3" type="number" min={min} max={max} step={step}
            disabled={mode !== "stopped"} value={settings[key]}
            onChange={(event) => updateNumber(key, event.target.value)} />
        </label>)}
        </div>
        <dl className="ac-details">
          <div title={previousProxySource ? "Đang dùng cấu hình của lượt trước" : "Nối quản lý proxy bên trong từng profile mới"}><dt>Proxy</dt><dd>{previousProxySource ? "Cấu hình lượt trước" : "Nối"} · SOCKS5</dd></div>
          <div><dt>Quốc gia · Ngôn ngữ</dt><dd>Thailand · Thai</dd></div>
          <div><dt>Hệ điều hành</dt><dd>Windows 11</dd></div>
          <div><dt>Vị trí địa lý</dt><dd>Block</dd></div>
          <div><dt>Bố cục</dt><dd>3 × 3 · Màn hình chính</dd></div>
        </dl>
        <label className="ac-note" title="Tự động xóa bị vô hiệu hóa để bảo vệ dữ liệu.">
          <input type="checkbox" checked={false} disabled />Xóa cache cục bộ khi dừng · Tắt
        </label>
      </div>
    </section>

    {statusUnavailable && <div role="alert" className="soft-danger p-4 text-sm text-red-100">Status unavailable.</div>}
    {error && <div role="alert" className="soft-danger p-4 text-sm text-red-100">{error}</div>}

    <section className="ac-box space-y-4">
      <div className="ac-summary">
        <h2 className="ac-row"><Pulse size={20} />Hoạt động</h2>
        <dl className="ac-totals">
          <div><dt>Đang chạy</dt><dd>{snapshot?.activeOwnedProfiles ?? 0}</dd></div>
          <div><dt>Slot trống</dt><dd>{snapshot?.emptySlots ?? settings.targetSlots}</dd></div>
          <div><dt>Chờ chạy</dt><dd>{snapshot?.queuedAccounts ?? accountCount}</dd></div>
          <div><dt>Đăng nhập thành công</dt><dd>{snapshot?.successfulAccounts ?? 0}</dd></div>
          <div><dt>Không hợp lệ</dt><dd>{snapshot?.invalidAccounts ?? 0}</dd></div>
          <div><dt>Hết lượt thử</dt><dd>{snapshot?.exhaustedAccounts ?? 0}</dd></div>
        </dl>
      </div>
      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        <AutoCreatePendingCounts closedNoiReviewCount={snapshot?.closedNoiReviewCount}
          pendingNoiWorkflowCount={snapshot?.pendingNoiWorkflowCount} />
        {(snapshot?.reviewRecords?.length ?? 0) > 0 && <Chip tone="warning">{snapshot?.reviewRecords?.length} email verification after 2FA</Chip>}
        {previousProxySource && <Chip>{snapshot?.proxyPoolSize ?? 0} proxy candidates</Chip>}
        {snapshot?.busy && <Chip tone="accent"><ArrowsClockwise className="animate-spin" />Working</Chip>}
      </div>
      <AutoCreateAdmissionHold hold={snapshot?.admissionHold} />
      {snapshot?.lastError && <p className="text-sm text-amber-100">{snapshot.lastError}</p>}
      <AutoCreateReviews records={snapshot?.reviewRecords ?? []} />
      {!snapshot?.slots.length ? <div className="rounded-lg border border-dashed border-white/10 p-5 text-center text-sm text-[#a99976]">Chưa có profile nào trong lượt chạy này.</div>
        : <div className="table-shell overflow-auto"><table className="w-full min-w-[1120px] border-collapse text-left text-xs">
          <thead className="table-head"><tr>{["Slot", "Account", "State", "Proxy", "Latency", "Attempts", "Failures", "Observed result and review"].map((label) => <th key={label} className="px-3 py-2 font-medium">{label}</th>)}</tr></thead>
          <tbody className="table-body divide-y divide-white/[0.06]">{snapshot.slots.map((slot) => <tr key={`${slot.slot}-${slot.operationId}`}>
            <td className="px-3 py-3 font-semibold">{slot.slot}</td><td className="px-3 py-3">{snapshot.queueProgress?.bySlot[slot.slot] ? "#" + formatCount(snapshot.queueProgress.bySlot[slot.slot]) : slot.accountMasked ? "***" : "-"}</td>
            <td className="px-3 py-3"><Chip tone={tone(slot.state)}>{slot.state}</Chip></td><td className="px-3 py-3 font-mono">{slot.proxyMasked ? "***" : "-"}</td>
            <td className="px-3 py-3">{slot.proxyLatencyMs == null ? "—" : `${slot.proxyLatencyMs.toFixed(1)} ms`}</td>
            <td className="px-3 py-3">{slot.loginAttempts}</td><td className="px-3 py-3">{slot.proxyFailureCount}</td>
            <td className="px-3 py-3 text-amber-100">{slot.waitingForWindows ? <span>WAIT_WINDOWS · Waiting for Nối Native to confirm this profile.</span>
              : slot.closeReason === "noi_windows_timeout" ? <span>Windows did not confirm the Native session within 90 seconds. No proxy command was sent.</span>
              : slot.closeReason === "noi_proxy_confirmation_timeout" ? <span>Nối did not confirm the proxy within 8 minutes.</span>
              : slot.reviewReason === "success_owner_unconfirmed"
              ? "Success was reported, but workflow ownership is unconfirmed. Review this profile before the slot expires."
              : slot.evidence ? <span>{evidenceLabel(slot.evidence)}</span> : slot.reviewReason === "offer_upgrade"
              ? "The profile displayed an Upgrade control. Review it before continuing."
              : slot.reviewReason === "offer_unconfirmed"
              ? "The offer control could not be confirmed. Review the current page."
              : slot.reviewReason === "login_unconfirmed"
              ? "The login result is unconfirmed. Review this profile."
              : slot.reviewReason === "login_timeout_or_page_slow"
              ? "The login timed out or the page was slow. Review this profile."
              : slot.reviewReason === "start_unconfirmed"
              ? "Profile created. Browser startup or window placement could not be verified. The slot is released as soon as browser closure is detected."
              : slot.reviewReason === "retry_unconfirmed"
              ? "The proxy retry result is unconfirmed. Review this profile before another retry."
              : slot.reviewReason === "slot_expired_unconfirmed"
              ? `This slot exceeded ${AUTO_CREATE_SLOT_MAX_AGE_MINUTES} minutes, but its exact profile identity could not be verified.`
              : slot.state === "CREATE_UNKNOWN"
              ? "Profile creation is unconfirmed. Check GoLogin manually before trying again."
              : slot.state === "LOGIN_UNCONFIRMED"
                ? "Login result is unconfirmed. The running profile was preserved for inspection."
                : slot.lastError ? slot.lastError : "-"}</td>
          </tr>)}</tbody>
        </table></div>}
    </section>
  </div>;
}

/** Shows only the suffix of a validated GoLogin profile ID, never account credentials. */
export function AutoCreateReviews({ records }: { records: NonNullable<AutoCreateSnapshot["reviewRecords"]> }) {
  if (!records.length) return null;
  return <section aria-label="Profiles requiring review" className="space-y-2">
    <h3 className="font-semibold text-amber-100">Profiles requiring review</h3>
    <p className="text-xs text-[#a99976]">Match the ID ending with the profile ID in GoLogin. Closing was confirmed at the time of review.</p>
    <div className="table-shell overflow-auto"><table className="w-full border-collapse text-left text-xs">
      <thead className="table-head"><tr><th className="px-3 py-2">Profile ID ending</th><th className="px-3 py-2">Reason</th><th className="px-3 py-2">Close status</th></tr></thead>
      <tbody className="table-body divide-y divide-white/[0.06]">{records.map((record, index) => <tr key={`${record.profileIdSuffix}-${record.closedAt}-${index}`}>
        <td className="px-3 py-3 font-mono">{record.profileIdSuffix}</td>
        <td className="px-3 py-3">Email verification after 2FA</td>
        <td className="px-3 py-3">Closed, confirmed at review</td>
      </tr>)}</tbody>
    </table></div>
  </section>;
}

/** Uses the capability decision supplied by the same core that admits controls. */
export function AutoCreateControls({ snapshot, busy, stopping = false, accountCount, execute }: {
  snapshot: AutoCreateSnapshot | null;
  busy: boolean;
  stopping?: boolean;
  accountCount: number;
  execute: (action: "start" | "pause" | "stop") => unknown;
}) {
  const mode = snapshot?.mode ?? "stopped";
  return <div className="ac-actions">
    <Button variant="secondary" disabled={busy || snapshot?.capabilities?.canPause !== true}
      onClick={() => execute("pause")}><Pause size={15} weight="fill" />Pause</Button>
    <Button variant="danger" className="ac-stop" title="Stop and reset this batch’s account links after shutdown is confirmed" disabled={stopping || !snapshot}
      onClick={() => execute("stop")}><Stop size={14} weight="fill" />Stop</Button>
    <Button className="ac-start" disabled={busy || !snapshot || (mode === "paused" ? snapshot.capabilities?.canResume !== true
      : mode !== "stopped" || !!snapshot.stopIncomplete || accountCount === 0)}
      onClick={() => execute("start")}><Play size={15} weight="fill" />{mode === "paused" ? "Resume" : "Start Auto Create"}</Button>
  </div>;
}

function useSuccessCount() {
  const [successCount, setSuccessCount] = useState<number | null>();
  const revision = useRef(0);
  const showCount = useCallback((count: number) => {
    revision.current++;
    setSuccessCount(count);
  }, []);
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    async function refresh() {
      const atStart = revision.current;
      const count = await window.gologin.getAutoCreateSuccessCount().catch(() => null);
      if (disposed) return;
      if (revision.current === atStart) setSuccessCount(count);
      timer = window.setTimeout(refresh, 2000);
    }
    void refresh();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, []);
  return [successCount, showCount] as const;
}
