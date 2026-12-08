import type { Icon } from "@phosphor-icons/react/lib";
import { cn } from "../lib/cn.js";

export function StatusCard({
  label,
  value,
  detail,
  icon: IconComponent,
  tone = "neutral"
}: {
  label: string;
  value: string | number;
  detail?: string;
  icon: Icon;
  tone?: "neutral" | "success" | "warning";
}) {
  return (
    <div className="surface-card group min-w-0 p-4 transition duration-200 hover:-translate-y-0.5 hover:border-white/[0.16]">
      <div className="flex items-center justify-between gap-3">
        <div className="text-xs font-medium text-[#a99976]">{label}</div>
        <div
          className={cn(
            "grid size-8 place-items-center rounded-lg border bg-white/[0.055]",
            tone === "success" && "border-mint-400/30 text-mint-200",
            tone === "warning" && "border-amber-300/30 text-[#efe2c2]",
            tone === "neutral" && "border-white/[0.11] text-[#a99976]"
          )}
        >
          <IconComponent size={16} weight="duotone" />
        </div>
      </div>
      <div className="text-tabular mt-4 truncate text-[26px] font-semibold leading-none text-[#fff7e6]">{value}</div>
      {detail && <div className="mt-2 truncate text-[11px] text-[#a99976]">{detail}</div>}
    </div>
  );
}
