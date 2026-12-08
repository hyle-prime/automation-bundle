import { FileDashed } from "@phosphor-icons/react/FileDashed";
import type { ReactNode } from "react";

export function EmptyState({
  title,
  description,
  action
}: {
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return (
    <div className="grid min-h-56 place-items-center rounded-lg border border-dashed border-white/[0.12] bg-white/[0.026] px-8 text-center">
      <div>
        <div className="mx-auto grid size-11 place-items-center rounded-lg border border-white/[0.1] bg-white/[0.045]">
          <FileDashed size={23} className="text-[#a0906f]" />
        </div>
        <h3 className="mt-3 text-sm font-semibold text-[#2f2109]">{title}</h3>
        <p className="mx-auto mt-1.5 max-w-md text-xs leading-5 text-[#a99976]">{description}</p>
        {action && <div className="mt-4">{action}</div>}
      </div>
    </div>
  );
}
