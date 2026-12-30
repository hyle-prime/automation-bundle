import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowsClockwise, Pause, Play, Stop } from "@phosphor-icons/react";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { DEFAULT_TRUSTSOURCE_API_URL,
  type AutoCreateSettings, type AutoCreateSnapshot } from "../../../core/autoCreateTypes.js";

const defaults: AutoCreateSettings = {
  targetSlots: 9,
  proxyBatchSize: 30,
  proxyProtocol: "socks5",
  proxySource: "cliproxy",
  trustSourceApiUrl: DEFAULT_TRUSTSOURCE_API_URL,
  maxLatencyMs: 3000,
  healthIntervalMs: 60_000,
  consecutiveProxyFailures: 2,
  maxAccountAttempts: 3,
  closedGraceMs: 15_000,
  cleanupLocalCache: false
};

const actionErrors = {
  start: "Start or resume failed. Input cleared.",
  pause: "Pause could not be confirmed.",
  stop: "Stop could not be confirmed. Input cleared; the queue may still be active."
} as const;

function tone(state: string): "success" | "warning" | "danger" | "neutral" {
  if (state === "RUNNING") return "success";
  if (/FAILED|UNKNOWN|UNCONFIRMED|CLEANUP|SUSPECT/.test(state)) return "warning";
  if (state === "STOPPED") return "danger";
  return "neutral";
}

export function AutoCreate() {
  const accountInput = useRef<HTMLTextAreaElement>(null);
  const [accountCount, setAccountCount] = useState(0);
  const [settings, setSettings] = useState(defaults);
  const [snapshot, setSnapshot] = useState<AutoCreateSnapshot | null>(null);
  const [busy, setBusy] = useState<"start" | "pause" | "stop" | "">("");
  const [error, setError] = useState("");

  useEffect(() => {
    let mounted = true;
    const input = accountInput.current;
    void window.gologin.getAutoCreateStatus().then((value) => { if (mounted) setSnapshot(value); })
      .catch(() => { if (mounted) setError("Status unavailable."); });
    const unsubscribe = window.gologin.onAutoCreateSnapshot((value) => { if (mounted) setSnapshot(value); });
    const timer = window.setInterval(() => {
      void window.gologin.getAutoCreateStatus().then((value) => { if (mounted) setSnapshot(value); }).catch(() => undefined);
    }, 2000);
    return () => { if (input) input.value = ""; mounted = false; unsubscribe(); window.clearInterval(timer); };
  }, []);

  const clearAccounts = useCallback(() => {
    if (accountInput.current) accountInput.current.value = "";
    setAccountCount(0);
  }, []);
  const takeAccounts = () => {
    const text = accountInput.current?.value ?? "";
    clearAccounts();
    return text;
  };
  useEffect(() => {
    if ((snapshot?.mode ?? "stopped") !== "stopped") clearAccounts();
  }, [snapshot?.mode, clearAccounts]);
  const updateNumber = (key: keyof AutoCreateSettings, raw: string) => {
    const value = Number(raw);
    if (Number.isFinite(value)) setSettings((current) => ({ ...current, [key]: value }));
  };
  const execute = async (action: "start" | "pause" | "stop") => {
    setBusy(action); setError("");
    if (action === "stop") clearAccounts();
    try {
      const value = action === "start"
        ? await window.gologin.startAutoCreate({ accountsText: takeAccounts(), settings })
        : action === "pause" ? await window.gologin.pauseAutoCreate() : await window.gologin.stopAutoCreate();
      setSnapshot(value);
    } catch (error) {
      if (action !== "start") { setError(actionErrors[action]); return; }
      // Only display our fixed reasons, never an exception message, identifiers or pasted data.
      const reasons: Record<string, string> = {
        INPUT: "The input could not be accepted. Check the account line format.",
        BUSY: "Another operation is still active. Wait for it to finish.",
        STATE_READ: "Saved Auto Create state could not be read. Keep the saved state intact.",
        STATE_WRITE: "Auto Create could not save its state. Check the existing profile before retrying.",
        ASSIGNMENT_READ: "The saved account assignment could not be verified.",
        ASSIGNMENT_FAILED: "The previous assignment was not completed successfully. Automatic reuse is blocked.",
        BINDING_MISSING: "The saved operation is missing its original account or profile link. Check the existing profile manually.",
        BINDING_CONFLICT: "The saved account and profile links conflict. Verify the original operation before retrying.",
        NO_SLOT: "No matching saved slot remains. Check the existing profile manually.",
        SLOT_STATE: "The saved slot is not in a state that permits reuse.",
        SLOT_ID_MISSING: "The saved profile ID is missing. Check the original profile manually.",
        VERIFY_UNAVAILABLE: "The exact profile could not be verified. Check that the original profile is visible and unique.",
        CREATE_UNCONFIRMED: "The original Create record does not confirm one profile ID. Check the existing profile manually.",
        NOT_RUNNING: "A running profile could not be confirmed. Check the original profile status.",
        IDENTITY: "The exact profile identity could not be verified. Check the original profile ID.",
        MULTIPLE: "The submitted accounts are blocked for different reasons. Check each saved assignment.",
        RESUME: "The paused operation could not resume. Check its saved status.",
        SETUP: "Auto Create could not prepare the operation. Check the current operation status.",
        GATE: "The request could not enter Auto Create. Check whether another operation is active.",
        UNEXPECTED: "Auto Create encountered an unexpected error. Check the current operation status.",
        TRANSPORT: "No verified start result reached this window. Check Auto Create status before retrying."
      };
      const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
      const tag = /\[AC_START_([A-Z_]+)\]\s*$/.exec(message)?.[1];
      const code = tag && Object.prototype.hasOwnProperty.call(reasons, tag) ? tag : "TRANSPORT";
      setError(reasons[code] + " [AC_START_" + code + "] Input cleared.");
    }
    finally { setBusy(""); }
  };
  const mode = snapshot?.mode ?? "stopped";

  return <div className="space-y-6 pb-12">
    <SectionTitle title="Auto Create" description="Each Start begins a fresh run with nine slots. Existing browsers stay open and are not counted in the new run." action={
      <div className="flex gap-2">
        <Button variant="secondary" disabled={busy !== "" || mode !== "running"} onClick={() => void execute("pause")}><Pause size={16} />Pause</Button>
        <Button variant="danger" disabled={busy !== "" || mode === "stopped"} onClick={() => void execute("stop")}><Stop size={16} />Stop</Button>
        <Button disabled={busy !== "" || mode === "running" || (mode === "stopped" && accountCount === 0)} onClick={() => void execute("start")}><Play size={16} />{mode === "paused" ? "Resume" : "Start Auto Create"}</Button>
      </div>
    } />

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
        <p className="mt-2 text-xs leading-5 text-[#a99976]">This field clears when submitted, even if the request fails.</p>
      </div>
      <div className="grid grid-cols-2 gap-3 text-xs">
        <label className="col-span-2 space-y-2 text-[#d1c2a2]">
          <span>Proxy source</span>
          <select className="control h-10 w-full px-3" disabled={mode !== "stopped"}
            value={settings.proxySource}
            onChange={(event) => setSettings((current) => ({ ...current,
              proxySource: event.target.value as AutoCreateSettings["proxySource"] }))}>
            <option value="cliproxy">CliProxy · Top N</option>
            <option value="trustsource">TrustSource</option>
            <option value="trustsource_fallback">TrustSource → CliProxy fallback</option>
          </select>
        </label>
        {([
          ["Target slots", "targetSlots", 1, 9, 1], ["Proxy sample", "proxyBatchSize", 1, 60, 1],
          ["Max latency (ms)", "maxLatencyMs", 100, 30000, 100], ["Health interval (s)", "healthIntervalMs", 5, 3600, 5],
          ["Failure threshold", "consecutiveProxyFailures", 1, 10, 1], ["Account attempts", "maxAccountAttempts", 1, 10, 1]
        ] as const).map(([label, key, min, max, step]) => <label key={key} className="space-y-2 text-[#d1c2a2]">
          <span>{label}</span><input className="control h-10 w-full px-3" type="number" min={min} max={max} step={step}
            disabled={mode !== "stopped"} value={key === "healthIntervalMs" ? settings[key] / 1000 : settings[key]}
            onChange={(event) => updateNumber(key, key === "healthIntervalMs" ? String(Number(event.target.value) * 1000) : event.target.value)} />
        </label>)}
        <div className="surface-card col-span-2 p-3 text-[#a99976]">
          <div className="flex justify-between"><span>Country</span><strong className="text-[#efe2c2]">Thailand</strong></div>
          <div className="mt-2 flex justify-between"><span>Operating system</span><strong className="text-[#efe2c2]">Mac ARM</strong></div>
          <div className="mt-2 flex justify-between"><span>Languages</span><strong className="text-[#efe2c2]">Thai</strong></div>
          <div className="mt-2 flex justify-between"><span>Protocol</span><strong className="text-[#efe2c2]">SOCKS5</strong></div>
          <div className="mt-2 flex justify-between"><span>Proxy source</span><strong className="text-[#efe2c2]">{
            settings.proxySource === "cliproxy" ? "CliProxy" : settings.proxySource === "trustsource" ? "TrustSource" : "TrustSource → CliProxy"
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
        <Chip tone="warning">{snapshot?.invalidAccounts ?? 0} invalid</Chip><Chip tone="warning">{snapshot?.exhaustedAccounts ?? 0} exhausted</Chip>
        <Chip>{snapshot?.proxyPoolSize ?? 0} proxy candidates</Chip>
        {snapshot?.busy && <Chip tone="accent"><ArrowsClockwise className="animate-spin" />Working</Chip>}
      </div>
      {snapshot?.lastError && <p className="text-sm text-amber-100">Auto Create error. Details hidden.</p>}
      {!snapshot?.slots.length ? <div className="rounded-lg border border-dashed border-white/10 p-8 text-center text-sm text-[#a99976]">No owned Auto Create profiles yet.</div>
        : <div className="table-shell overflow-auto"><table className="w-full min-w-[1120px] border-collapse text-left text-xs">
          <thead className="table-head"><tr>{["Slot", "Account", "State", "Proxy", "Latency", "Attempts", "Failures", "Last error"].map((label) => <th key={label} className="px-3 py-2 font-medium">{label}</th>)}</tr></thead>
          <tbody className="table-body divide-y divide-white/[0.06]">{snapshot.slots.map((slot) => <tr key={`${slot.slot}-${slot.operationId}`}>
            <td className="px-3 py-3 font-semibold">{slot.slot}</td><td className="px-3 py-3">{slot.accountMasked ? "***" : "-"}</td>
            <td className="px-3 py-3"><Chip tone={tone(slot.state)}>{slot.state}</Chip></td><td className="px-3 py-3 font-mono">{slot.proxyMasked ? "***" : "-"}</td>
            <td className="px-3 py-3">{slot.proxyLatencyMs == null ? "—" : `${slot.proxyLatencyMs.toFixed(1)} ms`}</td>
            <td className="px-3 py-3">{slot.loginAttempts}</td><td className="px-3 py-3">{slot.proxyFailureCount}</td>
            <td className="px-3 py-3 text-amber-100">{slot.reviewReason === "offer_upgrade"
              ? "The profile displayed an Upgrade control. Review it before continuing."
              : slot.reviewReason === "offer_unconfirmed"
              ? "The offer control could not be confirmed. Review the current page."
              : slot.reviewReason === "login_unconfirmed"
              ? "The login result is unconfirmed. Review this profile."
              : slot.reviewReason === "login_timeout_or_page_slow"
              ? "The login timed out or the page was slow. Review this profile."
              : slot.reviewReason === "start_unconfirmed"
              ? "Profile created; browser startup is unconfirmed. Check GoLogin before retrying."
              : slot.reviewReason === "retry_unconfirmed"
              ? "The proxy retry result is unconfirmed. Review this profile before another retry."
              : slot.reviewReason === "slot_expired_unconfirmed"
              ? "This slot exceeded 20 minutes, but its exact profile identity could not be verified."
              : slot.state === "CREATE_UNKNOWN"
              ? "Profile creation is unconfirmed. Check GoLogin manually before trying again."
              : slot.state === "LOGIN_UNCONFIRMED"
                ? "Login result is unconfirmed. The running profile was preserved for inspection."
                : slot.lastError ? "Slot error. Details hidden." : "-"}</td>
          </tr>)}</tbody>
        </table></div>}
    </section>
  </div>;
}
