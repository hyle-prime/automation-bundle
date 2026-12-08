import { motion } from "motion/react";
import { useEffect, useState } from "react";
import { useAppStore } from "../store/appStore.js";

function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}

export function JobProgress() {
  const profiles = Object.values(useAppStore((state) => state.profiles));
  const action = useAppStore((state) => state.currentAction);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const startedAt = useAppStore((state) => state.jobStartedAt);
  const finishedAt = useAppStore((state) => state.jobFinishedAt);
  const logs = useAppStore((state) => state.logs);
  const currentCommand = useAppStore((state) => state.currentCommand);
  const activeBrowserProvider = useAppStore((state) => state.activeBrowserProvider);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (jobStatus !== "running") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [jobStatus]);
  const gpmLoginPhase = activeBrowserProvider === "gpm"
    && currentCommand === "quick-create"
    && logs.some((record) => record.action.startsWith("chatgpt:"));
  const terminalLoginProfiles = new Set(logs.flatMap((record) => {
    const status = record.action.replace("chatgpt:", "");
    return record.profile && record.action.startsWith("chatgpt:") && [
      "login_success",
      "already_logged_in",
      "claim_offer_waiting_for_user",
      "claim_offer_completed",
      "manual_action_required",
      "invalid_credentials",
      "invalid_totp",
      "failed",
      "stopped"
    ].includes(status) ? [record.profile] : [];
  }));
  const complete = profiles.filter((profile) => {
    if (!["success", "failed", "skipped", "unknown"].includes(profile.status)) return false;
    if (!gpmLoginPhase || profile.status !== "success") return true;
    return terminalLoginProfiles.has(profile.name);
  }).length;
  const failed = profiles.filter((profile) => profile.status === "failed").length;
  const unknown = profiles.filter((profile) => profile.status === "unknown").length;
  const percent = profiles.length ? Math.round((complete / profiles.length) * 100) : jobStatus === "success" ? 100 : 0;
  const elapsedSeconds = startedAt ? ((finishedAt ?? now) - startedAt) / 1000 : 0;
  const averageSeconds = complete ? elapsedSeconds / complete : 0;
  const remainingSeconds = complete && profiles.length > complete
    ? averageSeconds * (profiles.length - complete)
    : 0;
  const activeIndex = profiles.findIndex((profile) =>
    ["running", "creating", "verifying"].includes(profile.status)
  );
  const batchMessage = [...logs].reverse().find((record) => record.action === "create:batch-capability")?.message;
  const creationMode = activeBrowserProvider === "gpm"
    ? "Local API"
    : batchMessage?.includes("unavailable") ? "Sequential" : "UI session";
  const verificationMode = activeBrowserProvider === "gpm"
    ? "identity readback · fingerprint unverified"
    : currentCommand === "quick-create" ? "no post-create verify" : "strict verify";
  const summary = failed
    ? `${failed} failed`
    : unknown
      ? `${unknown} unknown`
      : complete === profiles.length && profiles.length
        ? "All profiles resolved"
        : `${complete} resolved`;

  return (
    <div className="panel p-5">
      <div className="flex items-end justify-between">
        <div>
          <div className="text-sm font-semibold text-[#fff1cf]">Job progress</div>
          <div className="mt-1 text-xs text-[#a99976]">{action ?? "Waiting for an operation"}</div>
        </div>
        <div className="text-tabular text-3xl font-semibold text-[#fff7e6]">{percent}%</div>
      </div>
      <div className="mt-4 h-2 overflow-hidden rounded-full bg-white/[0.075] shadow-inner shadow-black/30">
        <motion.div
          className={`h-full rounded-full ${failed ? "bg-red-400" : unknown ? "bg-amber-300" : "bg-[linear-gradient(90deg,#c8872e,#ffe8a6)]"}`}
          animate={{ width: `${percent}%` }}
          transition={{ type: "spring", stiffness: 120, damping: 22 }}
        />
      </div>
      <div className="mt-3 flex justify-between text-[11px] text-[#8b7d63]">
        <span className={failed ? "text-red-200" : unknown ? "text-amber-200" : undefined}>{summary}</span>
        <span>{profiles.length} profiles</span>
      </div>
      <div className="mt-4 grid grid-cols-5 gap-2 border-t border-white/[0.065] pt-4 text-[11px]">
        {[
          ["Elapsed", duration(elapsedSeconds)],
          ["Average", complete ? `${averageSeconds.toFixed(1)}s/profile` : "Calculating"],
          ["Remaining", remainingSeconds ? duration(remainingSeconds) : complete === profiles.length ? "Complete" : "Calculating"],
          ["Current", activeIndex >= 0 ? `${activeIndex + 1} of ${profiles.length}` : complete === profiles.length ? "Complete" : "Queued"],
          ["Mode", `${creationMode} / ${verificationMode}`]
        ].map(([label, value]) => (
          <div key={label} className="surface-card px-3 py-2">
            <div className="text-[#8b7d63]">{label}</div>
            <div className="text-tabular mt-1 truncate font-medium text-[#efe2c2]">{value}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
