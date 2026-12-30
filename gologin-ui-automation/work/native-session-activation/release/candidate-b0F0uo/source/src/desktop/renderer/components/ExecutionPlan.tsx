import { ArrowRight } from "@phosphor-icons/react/ArrowRight";
import { Clock } from "@phosphor-icons/react/Clock";
import { FolderSimple } from "@phosphor-icons/react/FolderSimple";
import { Stack } from "@phosphor-icons/react/Stack";
import { Wrench } from "@phosphor-icons/react/Wrench";
import { useAppStore } from "../store/appStore.js";
import { Chip } from "./ui.js";
import { EmptyState } from "./EmptyState.js";

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function ExecutionPlan() {
  const plan = useAppStore((state) => state.plan);
  if (!plan) {
    return <EmptyState title="No execution plan" description="Run a dry-run to classify settings and estimate the workflow before any real changes." />;
  }

  const lanes = [
    { icon: FolderSimple, title: "Default settings", fields: plan.defaultFields, note: "Applied once before profile creation" },
    { icon: Stack, title: "Native bulk", fields: plan.bulkFields, note: "Uses GoLogin bulk actions where confirmed" },
    { icon: Wrench, title: "Per-profile Advanced", fields: plan.perProfileAdvanced.flatMap((item) => item.fields), note: `${plan.advancedProfileCount} profiles opened sequentially` }
  ];

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-[1fr_auto_1fr_auto_1fr] items-stretch gap-3">
        {lanes.map((lane, index) => {
          const Icon = lane.icon;
          return (
            <div key={lane.title} className="contents">
              <div className="surface-card-strong p-4">
                <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
                  <Icon size={17} className="text-mint-300" />
                  {lane.title}
                </div>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {[...new Set(lane.fields)].slice(0, 8).map((field) => <Chip key={field}>{field}</Chip>)}
                  {!lane.fields.length && <span className="text-xs text-[#8b7d63]">No fields classified</span>}
                </div>
                <p className="mt-3 text-[11px] leading-5 text-[#a99976]">{lane.note}</p>
              </div>
              {index < lanes.length - 1 && <ArrowRight size={17} className="self-center text-[#d1c2a2]" />}
            </div>
          );
        })}
      </div>
      <div className="surface-card flex items-center justify-between px-4 py-3">
        <div className="flex items-center gap-5 text-xs text-[#a99976]">
          <span>{plan.profileCount} profiles</span>
          <span>{plan.batchCount} planned batches</span>
          <span>Batch limit {plan.batchLimit ?? "unknown"}</span>
        </div>
        <div className="text-tabular flex items-center gap-2 text-xs font-semibold text-[#efe2c2]">
          <Clock size={15} className="text-mint-300" />
          {duration(plan.estimatedSeconds.min)} to {duration(plan.estimatedSeconds.max)}
        </div>
      </div>
    </div>
  );
}
