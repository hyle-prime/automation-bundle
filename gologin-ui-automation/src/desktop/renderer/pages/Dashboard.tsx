import { ArrowRight } from "@phosphor-icons/react/ArrowRight";
import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { Browsers } from "@phosphor-icons/react/Browsers";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { FileArrowUp } from "@phosphor-icons/react/FileArrowUp";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { UserCircle } from "@phosphor-icons/react/UserCircle";
import { useEffect } from "react";
import { useAppStore } from "../store/appStore.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { StatusCard } from "../components/StatusCard.js";
import { LogStream } from "../components/LogStream.js";

export function Dashboard() {
  const discovery = useAppStore((state) => state.discovery);
  const config = useAppStore((state) => state.config);
  const configPath = useAppStore((state) => state.configPath);
  const lastResult = useAppStore((state) => state.lastResult);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const runJob = useAppStore((state) => state.runJob);
  const setPage = useAppStore((state) => state.setPage);
  const runningProfiles = useAppStore((state) => state.runningProfiles);
  const runningProfilesLoading = useAppStore((state) => state.runningProfilesLoading);
  const runningProfilesUpdatedAt = useAppStore((state) => state.runningProfilesUpdatedAt);
  const refreshRunningProfiles = useAppStore((state) => state.refreshRunningProfiles);
  const rotateProxy = useAppStore((state) => state.rotateProxy);
  const lastRotateResult = useAppStore((state) => state.lastRotateResult);

  useEffect(() => {
    void refreshRunningProfiles();
    const timer = window.setInterval(() => {
      if (useAppStore.getState().jobStatus !== "running") void useAppStore.getState().refreshRunningProfiles();
    }, 8000);
    return () => window.clearInterval(timer);
  }, [refreshRunningProfiles]);

  const rotate = async (profile: string, country: string | null) => {
    const selectedCountry = country ?? window.prompt("Enter a two-letter country code for this profile", "")?.trim().toUpperCase();
    if (!selectedCountry) return;
    const confirmed = window.confirm("Rotating proxy will stop and restart this profile. Any active browser session may be interrupted.");
    if (!confirmed) return;
    await rotateProxy({ profile, country: selectedCountry, confirmRestart: true });
  };

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Automation control room"
        description="Inspect the local GoLogin environment, validate configuration, and supervise profile operations from one guarded workflow."
        action={<Chip tone={jobStatus === "running" ? "accent" : lastResult?.status === "success" ? "success" : "neutral"}>{jobStatus}</Chip>}
      />

      <div className="panel grid grid-cols-4 gap-3 p-3">
        <StatusCard
          label="Desktop"
          value={discovery?.version ? `v${discovery.version}` : "Unknown"}
          detail={discovery ? "Executable detected" : "Run discovery first"}
          icon={Browsers}
          tone={discovery ? "success" : "neutral"}
        />
        <StatusCard
          label="Session"
          value={discovery?.loggedIn ? "Authenticated" : "Unconfirmed"}
          detail="Observed from the local UI"
          icon={UserCircle}
          tone={discovery?.loggedIn ? "success" : "warning"}
        />
        <StatusCard
          label="Profiles"
          value={discovery?.visibleProfiles ?? "-"}
          detail="Visible in the current workspace"
          icon={MagnifyingGlass}
        />
        <StatusCard
          label="Last run"
          value={lastResult?.status ?? "No run"}
          detail={lastResult ? new Date(lastResult.finishedAt).toLocaleString() : "No execution recorded"}
          icon={ClockCounterClockwise}
          tone={lastResult?.status === "success" ? "success" : lastResult ? "warning" : "neutral"}
        />
      </div>

      <section className="panel overflow-hidden">
        <div className="flex items-center justify-between border-b border-white/[0.075] bg-white/[0.018] px-6 py-5">
          <div>
            <h2 className="text-lg font-semibold text-[#fff7e6]">Running profiles</h2>
            <p className="mt-1.5 text-xs text-[#a99976]">
              {runningProfilesUpdatedAt ? `Updated ${new Date(runningProfilesUpdatedAt).toLocaleTimeString([], { hour12: false })}` : "Refresh to inspect current GoLogin rows."}
            </p>
            {lastRotateResult && (
              <p className="mt-2 text-xs text-[#d1c2a2]">
                {lastRotateResult.message ?? "Proxy rotated using fast verification. The new proxy was verified before save and cached after save."}
              </p>
            )}
          </div>
          <Button
            variant="secondary"
            disabled={jobStatus === "running" || runningProfilesLoading}
            onClick={() => void refreshRunningProfiles()}
          >
            <ArrowsClockwise size={16} className={runningProfilesLoading ? "animate-spin" : ""} />
            Refresh
          </Button>
        </div>
        <div className="overflow-auto">
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead className="table-head text-[11px]">
              <tr>
                <th className="px-4 py-3 font-medium">Profile</th>
                <th className="w-24 px-4 py-3 font-medium">Country</th>
                <th className="w-28 px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Current Proxy</th>
                <th className="w-36 px-4 py-3 font-medium">Last Rotated</th>
                <th className="w-40 px-4 py-3 font-medium">Action</th>
              </tr>
            </thead>
            <tbody className="table-body divide-y divide-white/[0.06]">
              {runningProfiles.map((row) => (
                <tr key={row.profile} className="hover:bg-white/[0.04]">
                  <td className="px-4 py-3 font-semibold text-[#2f2109]">{row.profile}</td>
                  <td className="px-4 py-3 text-[#d1c2a2]">{row.country ?? "unknown"}</td>
                  <td className="px-4 py-3">
                    <Chip tone={row.status === "running" ? "success" : "warning"}>{row.status}</Chip>
                  </td>
                  <td className="max-w-[320px] truncate px-4 py-3 font-mono text-[11px] text-[#dccdab]">
                    <div className="truncate">{row.currentProxy ?? "unknown"}</div>
                    {row.proxyProvider && <div className="mt-1 font-sans text-[10px] uppercase text-[#8b7d63]">{row.proxyProvider}</div>}
                  </td>
                  <td className="px-4 py-3 text-[#aa9a78]">
                    {row.lastRotated ? new Date(row.lastRotated).toLocaleTimeString([], { hour12: false }) : "Never"}
                  </td>
                  <td className="px-4 py-3">
                    <Button
                      className="h-8 px-3 text-xs"
                      variant="secondary"
                      disabled={jobStatus === "running" || runningProfilesLoading || (row.proxyProvider !== null && row.proxyProvider !== "novproxy")}
                      title={row.proxyProvider && row.proxyProvider !== "novproxy" ? "Rotate Proxy currently supports NovProxy profiles only" : undefined}
                      onClick={() => void rotate(row.profile, row.country)}
                    >
                      {row.proxyProvider && row.proxyProvider !== "novproxy" ? "NovProxy only" : "Rotate Proxy"}
                    </Button>
                  </td>
                </tr>
              ))}
              {!runningProfiles.length && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-[#8b7d63]">
                    No running profiles were detected. Rows with uncertain status will appear as unknown when GoLogin exposes them.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <div className="grid grid-cols-[minmax(0,1.55fr)_minmax(320px,0.75fr)] gap-5">
        <section className="panel overflow-hidden">
          <div className="border-b border-white/[0.07] bg-white/[0.018] p-6">
            <div className="max-w-2xl">
              <h2 className="text-xl font-semibold text-[#fff7e6]">Operator workflow</h2>
              <p className="mt-2 text-sm leading-6 text-[#a99976]">
                Quick Create runs directly from a quantity. Config and dry-run remain available for custom profile workflows.
              </p>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 p-4">
            {[
              {
                icon: MagnifyingGlass,
                title: "Discover GoLogin",
                description: "Detect version, login state, profile count and available controls.",
                action: () => void runJob("discover"),
                disabled: jobStatus === "running"
              },
              {
                icon: FileArrowUp,
                title: "Import config",
                description: configPath ? configPath.split(/[\\/]/).at(-1)! : "Load CSV or JSON and inspect row-level validation.",
                action: () => setPage("config"),
                disabled: false
              },
              {
                icon: ShieldCheck,
                title: "Run dry-run",
                description: "Create an exact-file receipt and classify default, bulk and Advanced work.",
                action: () => void runJob("dry-run"),
                disabled: !config?.valid || jobStatus === "running"
              },
              {
                icon: CheckCircle,
                title: "Quick create profiles",
                description: "Enter only the quantity; names and fixed Advanced defaults are applied automatically.",
                action: () => setPage("create"),
                disabled: jobStatus === "running"
              }
            ].map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.title}
                  type="button"
                  disabled={item.disabled}
                  onClick={item.action}
                  className="surface-card focus-ring pressable group min-h-40 p-5 text-left disabled:opacity-40"
                >
                  <div className="flex items-start justify-between">
                    <div className="grid size-10 place-items-center rounded-lg border border-mint-300/20 bg-mint-300/[0.09] text-mint-200">
                      <Icon size={18} />
                    </div>
                    <ArrowRight size={16} className="text-[#d1c2a2] transition-transform group-hover:translate-x-1 group-hover:text-mint-300" />
                  </div>
                  <div className="mt-5 text-sm font-semibold text-[#fff1cf]">{item.title}</div>
                  <div className="mt-1.5 text-xs leading-5 text-[#7b5817]">{item.description}</div>
                </button>
              );
            })}
          </div>
        </section>

        <aside className="space-y-5">
          <div className="panel p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
              <ShieldCheck size={18} className="text-mint-300" />
              Safety state
            </div>
            <div className="mt-4 space-y-3 text-xs leading-5 text-[#a99976]">
              <p className="soft-success p-3 text-[#efe2c2]">
                Dry-run never clicks Save or Create. It records a hash of the exact config file.
              </p>
              <p>Real jobs still obey GoLogin account limits and the app remains responsible for server communication.</p>
              <p>Do not rotate OS, User-Agent, Canvas, WebGL, CPU/RAM, or resolution on established profiles without a reason.</p>
            </div>
          </div>
          <LogStream height="h-[220px]" />
        </aside>
      </div>
    </div>
  );
}
