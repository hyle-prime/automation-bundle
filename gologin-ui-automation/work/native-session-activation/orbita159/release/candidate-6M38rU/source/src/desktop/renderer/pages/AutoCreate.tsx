import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowsClockwise, Pause, Play, Stop } from "@phosphor-icons/react";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { DEFAULT_TRUSTSOURCE_API_URL, safeAdmissionReason,
  type AutoCreateSettings, type AutoCreateSnapshot } from "../../../core/autoCreateTypes.js";
import { preflightAutoCreateStart } from "../../../core/autoCreateTransport.js";
import { autoCreateStartErrorMessage } from "../autoCreateStartError.js";
import { latestSnapshot, resumeMessage } from "../../../core/autoCreateCapabilities.js";
import { evidenceLabel } from "../../../core/autoCreateEvidence.js";
import { submitAutoCreateInput } from "../autoCreateStartInput.js";

const defaults: AutoCreateSettings = {
  targetSlots: 9,
  proxyBatchSize: 30,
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

export function AutoCreate() {
  const accountInput = useRef<HTMLTextAreaElement>(null);
  const accountClearRevision = useRef(0);
  const [accountCount, setAccountCount] = useState(0);
  const [settings, setSettings] = useState(defaults);
  const [snapshot, setSnapshot] = useState<AutoCreateSnapshot | null>(null);
  const [busy, setBusy] = useState<"start" | "pause" | "stop" | "">("");
  const [error, setError] = useState("");
  const actionPending = useRef<"start" | "pause" | "stop" | null>(null);
  const actionSequence = useRef(0);
  const acceptSnapshot = useCallback((value: AutoCreateSnapshot) => {
    setSnapshot(current => latestSnapshot(current, value));
  }, []);

  useEffect(() => {
    let mounted = true;
    const input = accountInput.current;
    void window.gologin.getAutoCreateStatus().then((value) => { if (mounted) acceptSnapshot(value); })
      .catch(() => { if (mounted) setError("Status unavailable."); });
    const unsubscribe = window.gologin.onAutoCreateSnapshot((value) => { if (mounted) acceptSnapshot(value); });
    const timer = window.setInterval(() => {
      void window.gologin.getAutoCreateStatus().then((value) => { if (mounted) acceptSnapshot(value); }).catch(() => undefined);
    }, 2000);
    return () => { if (input) input.value = ""; mounted = false; unsubscribe(); window.clearInterval(timer); };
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

  return <div className="space-y-6 pb-12">
    <SectionTitle title="Auto Create" description="Each Start begins a fresh run with the selected slot limit, up to nine. Existing browsers stay open and are not counted in the new run." action={
      <AutoCreateControls snapshot={snapshot} busy={busy !== ""} stopping={busy === "stop"} accountCount={accountCount} execute={execute} />
    } />
    {mode === "paused" && <p role="status" className="text-sm text-amber-100">{resumeMessage(snapshot?.capabilities)}</p>}

    <section className="panel grid gap-5 p-6 xl:grid-cols-[minmax(0,1fr)_360px]">
      <div>
        <div className="flex items-center justify-between gap-4">
          <label htmlFor="auto-create-accounts" className="text-sm font-semibold text-[#fff1cf]">Account queue</label>
          <div className="flex items-center gap-2">
            <button type="button" className="text-xs underline" onClick={clearAccounts}>Clear input</button>
            <Chip tone={accountCount ? "accent" : "warning"}>{accountCount} line(s)</Chip>
          </div>
        </div>
        <textarea id="auto-create-accounts" ref={accountInput} disabled={mode !== "stopped" || busy !== ""}
          onChange={(event) => setAccountCount(event.currentTarget.value.split(/\r?\n/).filter((line) => line.trim()).length)} spellCheck={false} autoComplete="off"
          className="control mt-3 min-h-44 w-full resize-y px-3 py-2 font-mono text-xs leading-5 [-webkit-text-security:disc]"
          placeholder={"email<TAB>password<TAB>TOTP-secret"} />
        <p className="mt-2 text-xs leading-5 text-[#a99976]">Input is retained if Start requires reconciliation. Otherwise it clears after submission.</p>
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <div className="surface-card col-span-2 p-3 text-[#d1c2a2]">
          <strong className="text-[#efe2c2]">{previousProxySource ? "Proxy: Previous run settings" : "Proxy: Nối"}</strong>
          <p className="mt-1 leading-5">{previousProxySource
            ? "This run continues with the proxy source it started with. New runs use Nối."
            : "Nối manages the proxy inside each new profile."}</p>
        </div>
        {([
          ["Target slots", "targetSlots", 1, 9, 1], ["Account attempts", "maxAccountAttempts", 1, 10, 1]
        ] as const).map(([label, key, min, max, step]) => <label key={key} className="space-y-2 text-[#d1c2a2]">
          <span>{label}</span><input className="control h-10 w-full px-3" type="number" min={min} max={max} step={step}
            disabled={mode !== "stopped"} value={settings[key]}
            onChange={(event) => updateNumber(key, event.target.value)} />
        </label>)}
        <div className="surface-card col-span-2 p-3 text-[#a99976]">
          <div className="flex justify-between"><span>Country</span><strong className="text-[#efe2c2]">Thailand</strong></div>
          <div className="mt-2 flex justify-between"><span>Operating system</span><strong className="text-[#efe2c2]">Windows 11</strong></div>
          <div className="mt-2 flex justify-between"><span>Geolocation</span><strong className="text-[#efe2c2]">Block</strong></div>
          <div className="mt-2 flex justify-between"><span>Languages</span><strong className="text-[#efe2c2]">Thai</strong></div>
          <div className="mt-2 flex justify-between"><span>Protocol</span><strong className="text-[#efe2c2]">SOCKS5</strong></div>
          <div className="mt-2 flex justify-between"><span>Proxy source</span><strong className="text-[#efe2c2]">{
            previousProxySource ? "Previous run settings" : "Nối"
          }</strong></div>
          <div className="mt-2 flex justify-between"><span>Layout</span><strong className="text-[#efe2c2]">3 × 3 · primary display</strong></div>
        </div>
        <label className="surface-card col-span-2 flex items-start gap-3 p-3 text-[#d1c2a2]">
          <input type="checkbox" className="mt-0.5 size-4 accent-[#d6a23f]" checked={false} disabled />
          <span><strong className="text-[#efe2c2]">Delete stopped local cache</strong><br />Off. Automatic deletion is disabled for safety.</span>
        </label>
      </div>
    </section>

    {error && <div role="alert" className="soft-danger p-4 text-sm text-red-100">{error}</div>}

    <section className="panel space-y-4 p-6">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tone={mode === "running" ? "success" : mode === "paused" ? "warning" : "neutral"}>{mode.toUpperCase()}</Chip>
        <Chip>{snapshot?.activeOwnedProfiles ?? 0} active</Chip><Chip>{snapshot?.emptySlots ?? settings.targetSlots} empty</Chip>
        <Chip>{snapshot?.queuedAccounts ?? accountCount} queued</Chip><Chip tone="success">{snapshot?.successfulAccounts ?? 0} successful</Chip>
        <AutoCreatePendingCounts closedNoiReviewCount={snapshot?.closedNoiReviewCount}
          pendingNoiWorkflowCount={snapshot?.pendingNoiWorkflowCount} />
        {(snapshot?.reviewRecords?.length ?? 0) > 0 && <Chip tone="warning">{snapshot?.reviewRecords?.length} email verification after 2FA</Chip>}
        <Chip tone="warning">{snapshot?.invalidAccounts ?? 0} invalid</Chip><Chip tone="warning">{snapshot?.exhaustedAccounts ?? 0} exhausted</Chip>
        {previousProxySource && <Chip>{snapshot?.proxyPoolSize ?? 0} proxy candidates</Chip>}
        {snapshot?.busy && <Chip tone="accent"><ArrowsClockwise className="animate-spin" />Working</Chip>}
      </div>
      <AutoCreateAdmissionHold hold={snapshot?.admissionHold} />
      {snapshot?.lastError && <p className="text-sm text-amber-100">{snapshot.lastError}</p>}
      <AutoCreateReviews records={snapshot?.reviewRecords ?? []} />
      {!snapshot?.slots.length ? <div className="rounded-lg border border-dashed border-white/10 p-8 text-center text-sm text-[#a99976]">No owned Auto Create profiles yet.</div>
        : <div className="table-shell overflow-auto"><table className="w-full min-w-[1120px] border-collapse text-left text-xs">
          <thead className="table-head"><tr>{["Slot", "Account", "State", "Proxy", "Latency", "Attempts", "Failures", "Observed result and review"].map((label) => <th key={label} className="px-3 py-2 font-medium">{label}</th>)}</tr></thead>
          <tbody className="table-body divide-y divide-white/[0.06]">{snapshot.slots.map((slot) => <tr key={`${slot.slot}-${slot.operationId}`}>
            <td className="px-3 py-3 font-semibold">{slot.slot}</td><td className="px-3 py-3">{slot.accountMasked ? "***" : "-"}</td>
            <td className="px-3 py-3"><Chip tone={tone(slot.state)}>{slot.state}</Chip></td><td className="px-3 py-3 font-mono">{slot.proxyMasked ? "***" : "-"}</td>
            <td className="px-3 py-3">{slot.proxyLatencyMs == null ? "—" : `${slot.proxyLatencyMs.toFixed(1)} ms`}</td>
            <td className="px-3 py-3">{slot.loginAttempts}</td><td className="px-3 py-3">{slot.proxyFailureCount}</td>
            <td className="px-3 py-3 text-amber-100">{slot.waitingForWindows ? <span>WAIT_WINDOWS · Waiting for Nối Native to confirm this profile.</span>
              : slot.closeReason === "noi_windows_timeout" ? <span>Windows did not confirm the Native session within 90 seconds. No proxy command was sent.</span>
              : slot.closeReason === "noi_proxy_confirmation_timeout" ? <span>Nối did not confirm the proxy within 8 minutes.</span>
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
              ? "This slot exceeded 20 minutes, but its exact profile identity could not be verified."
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
  return <div className="flex gap-2">
    <Button variant="secondary" disabled={busy || snapshot?.capabilities?.canPause !== true}
      onClick={() => execute("pause")}><Pause size={16} />Pause</Button>
    <Button variant="danger" disabled={stopping || !snapshot}
      onClick={() => execute("stop")}><Stop size={16} />Stop</Button>
    <Button disabled={busy || !snapshot || (mode === "paused" ? snapshot.capabilities?.canResume !== true
      : mode !== "stopped" || !!snapshot.stopIncomplete || accountCount === 0)}
      onClick={() => execute("start")}><Play size={16} />{mode === "paused" ? "Resume" : "Start Auto Create"}</Button>
  </div>;
}
