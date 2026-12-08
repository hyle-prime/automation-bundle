import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { MinusCircle } from "@phosphor-icons/react/MinusCircle";
import { Question } from "@phosphor-icons/react/Question";
import { XCircle } from "@phosphor-icons/react/XCircle";
import { LogStream } from "../components/LogStream.js";
import { ProfileTable } from "../components/ProfileTable.js";
import { ScreenshotViewer } from "../components/ScreenshotViewer.js";
import { StatusCard } from "../components/StatusCard.js";
import { Button, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

export function Results() {
  const profiles = Object.values(useAppStore((state) => state.profiles));
  const logs = useAppStore((state) => state.logs);
  const activeProvider = useAppStore((state) => state.activeBrowserProvider);
  const lastResult = useAppStore((state) => state.lastResult);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const exportReport = useAppStore((state) => state.exportReport);
  const counts = {
    success: profiles.filter((profile) => profile.status === "success").length,
    failed: profiles.filter((profile) => profile.status === "failed").length,
    skipped: profiles.filter((profile) => profile.status === "skipped").length,
    unknown: profiles.filter((profile) => profile.status === "unknown").length
  };
  const identityKey = (log: (typeof logs)[number]) => {
    const details = log.details && typeof log.details === "object" ? log.details as Record<string, unknown> : {};
    const provider = typeof details.provider === "string" ? details.provider : activeProvider ?? "unknown";
    const instanceId = typeof details.instanceId === "string" ? details.instanceId : "default";
    const profileId = typeof details.profileId === "string" ? details.profileId : log.profileId;
    return `${provider}:${instanceId}:${profileId || log.profile || "unknown"}`;
  };
  const logCreated = new Set(logs.filter((log) => log.action === "create:complete" && log.status === "success").map(identityKey)).size;
  const successfulLoginActions = new Set([
    "chatgpt:login_success",
    "chatgpt:already_logged_in",
    "chatgpt:claim_offer_waiting_for_user",
    "chatgpt:claim_offer_completed"
  ]);
  const logLoginReady = new Set(logs.filter((log) => (
    successfulLoginActions.has(log.action)
  ) && (log.status === "success" || log.status === "warning")).map(identityKey)).size;
  const durableGpm = lastResult?.command === "quick-create"
    && lastResult.data
    && typeof lastResult.data === "object"
    && (lastResult.data as Record<string, unknown>).provider === "gpm"
    ? lastResult.data as Record<string, unknown>
    : undefined;
  const durableCreated = typeof durableGpm?.created === "number" ? durableGpm.created : undefined;
  const durableRequested = typeof durableGpm?.requested === "number" ? durableGpm.requested : undefined;
  const durableLoginSuccess = typeof durableGpm?.loginSuccess === "number"
    ? durableGpm.loginSuccess
    : durableGpm?.login && typeof durableGpm.login === "object"
      && typeof (durableGpm.login as Record<string, unknown>).success === "number"
      ? (durableGpm.login as Record<string, number>).success
      : undefined;
  const useDurableGpm = jobStatus !== "running" && activeProvider === "gpm" && Boolean(durableGpm);
  const requested = useDurableGpm ? durableRequested ?? profiles.length : profiles.length;
  const created = useDurableGpm ? durableCreated ?? logCreated : logCreated;
  const loginReady = useDurableGpm ? durableLoginSuccess ?? logLoginReady : logLoginReady;

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Run results"
        description="Review outcomes by browser provider and stable profile ID. Creation and ChatGPT login are counted separately."
        action={
          <div className="flex gap-2">
            <Button variant="secondary" onClick={() => void exportReport("csv")}>
              <DownloadSimple size={15} />Export CSV
            </Button>
            <Button variant="secondary" onClick={() => void exportReport("json")}>
              <DownloadSimple size={15} />Export JSON
            </Button>
          </div>
        }
      />
      <div className="panel grid gap-3 p-3 sm:grid-cols-2 xl:grid-cols-4 2xl:grid-cols-7">
        <StatusCard label="Requested" value={requested} icon={Question} />
        <StatusCard label="Created" value={created} icon={CheckCircle} tone="success" />
        <StatusCard label="Login ready" value={loginReady} icon={CheckCircle} tone={loginReady ? "success" : "neutral"} />
        <StatusCard label="Success" value={counts.success} icon={CheckCircle} tone="success" />
        <StatusCard label="Failed" value={counts.failed} icon={XCircle} tone={counts.failed ? "warning" : "neutral"} />
        <StatusCard label="Skipped" value={counts.skipped} icon={MinusCircle} />
        <StatusCard label="Unknown" value={counts.unknown} icon={Question} tone={counts.unknown ? "warning" : "neutral"} />
      </div>
      <ProfileTable />
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(420px,0.9fr)] gap-5">
        <LogStream height="h-[360px]" />
        <ScreenshotViewer />
      </div>
    </div>
  );
}
