import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { Browsers } from "@phosphor-icons/react/Browsers";
import { ChartDonut } from "@phosphor-icons/react/ChartDonut";
import { CheckSquareOffset } from "@phosphor-icons/react/CheckSquareOffset";
import { CirclesFour } from "@phosphor-icons/react/CirclesFour";
import { FolderOpen } from "@phosphor-icons/react/FolderOpen";
import { GearSix } from "@phosphor-icons/react/GearSix";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { Copy } from "@phosphor-icons/react/Copy";
import { SlidersHorizontal } from "@phosphor-icons/react/SlidersHorizontal";
import { UserPlus } from "@phosphor-icons/react/UserPlus";
import type { AppPage } from "../../../core/types.js";
import { cn } from "../lib/cn.js";
import { useAppStore } from "../store/appStore.js";

const navigation: Array<{ page: AppPage; label: string; icon: typeof CirclesFour }> = [
  { page: "dashboard", label: "Dashboard", icon: CirclesFour },
  { page: "config", label: "Config", icon: FolderOpen },
  { page: "dry-run", label: "Dry-run", icon: ListChecks },
  { page: "create", label: "Create", icon: Browsers },
  { page: "auto-create", label: "Auto Create", icon: ArrowsClockwise },
  { page: "cliproxy-latency", label: "CliProxy · Top N", icon: ChartDonut },
  { page: "register", label: "Register", icon: UserPlus },
  { page: "verify-student", label: "Verify", icon: CheckSquareOffset },
  { page: "proxy-extractor", label: "Proxy Extractor", icon: Copy },
  { page: "advanced", label: "Advanced Edit", icon: SlidersHorizontal },
  { page: "bulk", label: "Bulk Actions", icon: CheckSquareOffset },
  { page: "extensions", label: "Extensions", icon: ArrowsClockwise },
  { page: "windows", label: "Arrange", icon: Browsers },
  { page: "results", label: "Results", icon: ChartDonut },
  { page: "settings", label: "Settings", icon: GearSix }
];

export function Sidebar() {
  const page = useAppStore((state) => state.page);
  const setPage = useAppStore((state) => state.setPage);

  return (
    <aside className="relative flex h-[100dvh] w-[248px] shrink-0 flex-col border-r border-mint-200/[0.11] bg-[#060403]/90 px-4 py-5 shadow-2xl shadow-black/40 backdrop-blur-xl">
      <div className="pointer-events-none absolute inset-x-3 top-3 h-44 rounded-lg bg-[linear-gradient(135deg,rgb(214_162_63_/_0.16),transparent_62%)]" />
      <div className="relative flex h-14 items-center gap-3 px-1">
        <div className="grid size-10 place-items-center rounded-lg border border-mint-300/30 bg-mint-300/[0.12] text-mint-200 shadow-lg shadow-black/25">
          <Browsers size={19} weight="duotone" />
        </div>
        <div className="min-w-0">
          <div className="text-sm font-semibold text-[#fff7e6]">Browser Operator</div>
          <div className="mt-1 truncate text-[11px] text-[#a99976]">Local automation console</div>
        </div>
      </div>

      <nav aria-label="Primary navigation" className="relative mt-7 min-h-0 flex-1 space-y-1 overflow-y-auto pr-1">
        {navigation.map((item) => {
          const Icon = item.icon;
          const active = page === item.page;
          return (
            <button
              key={item.page}
              type="button"
              onClick={() => setPage(item.page)}
              aria-current={active ? "page" : undefined}
              className={cn(
                "focus-ring pressable group relative flex h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-[13px] font-medium",
                active
                  ? "border border-mint-300/28 bg-mint-300/[0.13] text-[#fff5dc] shadow-lg shadow-black/18"
                  : "border border-transparent text-[#9c8d6e] hover:border-mint-200/[0.12] hover:bg-white/[0.052] hover:text-[#fff7e6]"
              )}
            >
              <Icon
                size={18}
                weight={active ? "fill" : "regular"}
                className={active ? "text-mint-200" : "text-[#6a470b] group-hover:text-[#d0bd90]"}
              />
              {item.label}
              {active && <span className="ml-auto h-5 w-0.5 rounded-full bg-mint-200 shadow-[0_0_18px_rgb(247_210_118_/_0.7)]" />}
            </button>
          );
        })}
      </nav>

      <div className="surface-card relative mt-4 shrink-0 p-4">
        <div className="text-[11px] font-semibold text-[#fff1cf]">Safety boundary</div>
        <p className="mt-2 text-[11px] leading-[1.6] text-[#a99976]">
          GoLogin uses local UI automation. Auto Create may remove only the verified local cache of an owned, stopped profile; cloud records remain untouched.
        </p>
      </div>
    </aside>
  );
}
