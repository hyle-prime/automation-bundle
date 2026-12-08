import { Circle } from "@phosphor-icons/react/Circle";
import { Stop } from "@phosphor-icons/react/Stop";
import { Warning } from "@phosphor-icons/react/Warning";
import { cn } from "../lib/cn.js";
import { useAppStore } from "../store/appStore.js";
import { Button, Chip } from "./ui.js";

export function TopBar() {
  const discovery = useAppStore((state) => state.discovery);
  const browserProvider = useAppStore((state) => state.browserProvider);
  const activeBrowserProvider = useAppStore((state) => state.activeBrowserProvider);
  const testedGpmConnection = useAppStore((state) => state.gpmConnection);
  const logs = useAppStore((state) => state.logs);
  const page = useAppStore((state) => state.page);
  const settings = useAppStore((state) => state.settings);
  const gpmConnection = testedGpmConnection?.apiVersion === settings.gpm.apiVersion
    && testedGpmConnection.port === settings.gpm.port ? testedGpmConnection : undefined;
  const dryRun = useAppStore((state) => state.dryRun);
  const setDryRun = useAppStore((state) => state.setDryRun);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const currentCommand = useAppStore((state) => state.currentCommand);
  const stopJob = useAppStore((state) => state.stopJob);
  const displayedProvider = page === "create" || page === "settings"
    ? browserProvider
    : page === "results"
      ? activeBrowserProvider ?? browserProvider
      : "gologin";
  const helperVerifiedProfiles = new Set(logs.flatMap((log) => {
    const details = log.details && typeof log.details === "object" ? log.details as Record<string, unknown> : {};
    return details.provider === "gpm"
      && typeof details.profileId === "string"
      && typeof details.helperVersion === "string"
      ? [details.profileId]
      : [];
  })).size;
  const scopedHelperVerifiedProfiles = page === "create" || page === "results" ? helperVerifiedProfiles : 0;

  return (
    <header className="flex h-[68px] shrink-0 items-center justify-between border-b border-mint-200/[0.1] bg-[#080503]/76 px-6 shadow-lg shadow-black/14 backdrop-blur-2xl">
      <div className="flex min-w-0 items-center gap-2.5">
        {displayedProvider === "gpm" ? (
          <>
            <Chip tone={gpmConnection ? "success" : "neutral"}>
              <Circle size={8} weight="fill" />
              {gpmConnection ? `${gpmConnection.sender || "GPM"} API ready` : "GPM API unchecked"}
            </Chip>
            <Chip tone={gpmConnection?.helper.installed && gpmConnection.helper.active ? "accent" : "warning"}>
              {scopedHelperVerifiedProfiles > 0
                ? `Helper verified · ${scopedHelperVerifiedProfiles} profile${scopedHelperVerifiedProfiles === 1 ? "" : "s"}`
                : "Helper runtime unverified"}
            </Chip>
            <span className="inline-flex h-8 items-center rounded-full border border-white/[0.09] bg-white/[0.04] px-3 font-mono text-[11px] text-[#a99874]">
              127.0.0.1:{settings.gpm.port}
            </span>
          </>
        ) : (
          <>
            <Chip tone={discovery ? "success" : "neutral"}>
              <Circle size={8} weight="fill" />
              {discovery ? `GoLogin ${discovery.version ?? "detected"}` : "Not discovered"}
            </Chip>
            <Chip tone={discovery?.loggedIn ? "success" : discovery ? "warning" : "neutral"}>
              {discovery?.loggedIn ? "Logged in" : "Login unknown"}
            </Chip>
            <span className="inline-flex h-8 items-center rounded-full border border-white/[0.09] bg-white/[0.04] px-3 font-mono text-[11px] text-[#a99874]">
              {settings.debugHost}:{settings.debugPort}
            </span>
          </>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2.5">
        {jobStatus === "running" && (
          <div className="flex h-9 items-center gap-2 rounded-full border border-mint-300/28 bg-mint-300/[0.105] px-3 text-xs font-medium text-[#fff0bf] shadow-lg shadow-[#2d1d06]/20">
            <span className="size-1.5 animate-pulse rounded-full bg-mint-200 shadow-[0_0_18px_rgb(247_210_118_/_0.9)]" />
            {currentCommand}
          </div>
        )}
        {page === "create" ? (
          <div className="flex h-9 items-center gap-2 rounded-lg border border-amber-300/30 bg-amber-300/[0.12] px-3 text-xs font-semibold text-amber-100 shadow-lg shadow-amber-950/10">
            <Warning size={14} weight="fill" />
            Quick Create runs immediately
          </div>
        ) : (
          <label
            className={cn(
              "flex h-9 items-center gap-2 rounded-lg border px-2.5 text-xs font-semibold shadow-sm transition",
              dryRun
                ? "border-mint-400/28 bg-mint-400/[0.11] text-mint-200"
                : "border-amber-300/30 bg-amber-300/[0.12] text-amber-100"
            )}
          >
            {!dryRun && <Warning size={14} weight="fill" />}
            <span>{dryRun ? "Dry-run on" : "Real mode armed"}</span>
            <button
              type="button"
              role="switch"
              aria-checked={!dryRun}
              aria-label="Toggle real job mode"
              disabled={jobStatus === "running"}
              onClick={() => setDryRun(!dryRun)}
              className={cn(
                "focus-ring relative h-5 w-9 rounded-full transition active:scale-95",
                dryRun ? "bg-mint-400/35" : "bg-amber-300/38"
              )}
            >
              <span
                className={cn(
                  "absolute top-0.5 size-4 rounded-full shadow-sm transition-transform",
                  dryRun ? "left-0.5 bg-mint-300" : "left-0.5 translate-x-4 bg-amber-200"
                )}
              />
            </button>
          </label>
        )}
        {jobStatus === "running" && (
          <Button variant="danger" onClick={() => void stopJob()}>
            <Stop size={15} weight="fill" />
            Stop job
          </Button>
        )}
      </div>
    </header>
  );
}
