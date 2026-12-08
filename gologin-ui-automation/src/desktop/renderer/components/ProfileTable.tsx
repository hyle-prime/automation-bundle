import { AnimatePresence, motion } from "motion/react";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Circle } from "@phosphor-icons/react/Circle";
import { Clock } from "@phosphor-icons/react/Clock";
import { MinusCircle } from "@phosphor-icons/react/MinusCircle";
import { SpinnerGap } from "@phosphor-icons/react/SpinnerGap";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { XCircle } from "@phosphor-icons/react/XCircle";
import type { ProfileRunStatus } from "../../../core/types.js";
import { cn } from "../lib/cn.js";
import { useAppStore } from "../store/appStore.js";

const statusMeta: Record<ProfileRunStatus, { label: string; icon: typeof Circle; className: string }> = {
  pending: { label: "Pending", icon: Clock, className: "text-[#93866c]" },
  running: { label: "Running", icon: SpinnerGap, className: "text-mint-200" },
  creating: { label: "Creating", icon: SpinnerGap, className: "text-mint-200" },
  verifying: { label: "Verifying", icon: SpinnerGap, className: "text-[#efe2c2]" },
  success: { label: "Success", icon: CheckCircle, className: "text-mint-300" },
  failed: { label: "Failed", icon: XCircle, className: "text-red-200" },
  skipped: { label: "Skipped", icon: MinusCircle, className: "text-[#93866c]" },
  unknown: { label: "Unknown", icon: WarningCircle, className: "text-[#efe2c2]" }
};

export function ProfileTable({
  compact = false,
  resultsOnly = false
}: {
  compact?: boolean;
  resultsOnly?: boolean;
}) {
  const config = useAppStore((state) => state.config);
  const results = useAppStore((state) => state.profiles);
  const resultValues = Object.values(results);
  const rows = !resultsOnly && config?.rows
    ? config.rows.map((row) => ({
        index: row.index,
        name: row.name,
        invalid: row.status === "invalid",
        result: resultValues.find((profile) => profile.name === row.name)
      }))
    : resultValues.map((result, index) => ({
        index: index + 1,
        name: result.name,
        invalid: false,
        result
      }));

  return (
    <div className="table-shell">
      <div className="max-h-[470px] overflow-auto">
        <table className="w-full border-collapse text-left text-xs" aria-label="Profile execution status">
          <thead className="table-head sticky top-0 z-10 text-[11px]">
            <tr>
              <th className="w-14 px-4 py-3 font-medium">Row</th>
              <th className="w-24 px-4 py-3 font-medium">Provider</th>
              <th className="px-4 py-3 font-medium">Profile</th>
              <th className="px-4 py-3 font-medium">Profile ID</th>
              {!compact && <th className="px-4 py-3 font-medium">Action</th>}
              <th className="w-32 px-4 py-3 font-medium">Status</th>
            </tr>
          </thead>
          <tbody className="table-body divide-y divide-white/[0.06]">
            <AnimatePresence initial={false}>
              {rows.map((row) => {
                const result = row.result;
                const status = result?.status ?? (row.invalid ? "failed" : "pending");
                const meta = statusMeta[status];
                const Icon = meta.icon;
                return (
                  <motion.tr
                    layout
                    key={`${result?.provider ?? "unknown"}-${result?.instanceId ?? "default"}-${result?.profileId ?? row.name}-${row.index}`}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    className="hover:bg-white/[0.04]"
                  >
                    <td className="px-4 py-3 text-[#8b7d63]">{row.index}</td>
                    <td className="px-4 py-3 text-[#a99976]">
                      <div className="uppercase">{result?.provider ?? "—"}</div>
                      {result?.instanceId && <div className="mt-1 max-w-28 truncate font-mono text-[9px] normal-case text-[#8b7d63]" title={result.instanceId}>{result.instanceId}</div>}
                    </td>
                    <td className="max-w-[320px] px-4 py-3">
                      <div className="truncate font-semibold text-[#2f2109]">{row.name}</div>
                      {result?.message && <div className="mt-1 truncate text-[11px] text-[#8b7d63]">{result.message}</div>}
                    </td>
                    <td className="max-w-[220px] truncate px-4 py-3 font-mono text-[#8b7d63]" title={result?.profileId}>
                      {result?.profileId ?? "—"}
                    </td>
                    {!compact && <td className="px-4 py-3 text-[#7b5817]">{result?.action ?? "Awaiting run"}</td>}
                    <td className="px-4 py-3">
                      <span className={cn("inline-flex items-center gap-1.5 font-medium", meta.className)}>
                        <Icon size={14} className={status === "running" || status === "creating" || status === "verifying" ? "animate-spin" : ""} />
                        {meta.label}
                      </span>
                    </td>
                  </motion.tr>
                );
              })}
            </AnimatePresence>
            {!rows.length && (
              <tr>
                <td colSpan={compact ? 5 : 6} className="px-4 py-10 text-center text-[#8b7d63]">
                  No profile rows yet. Run a workflow or import a configuration to populate this table.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
