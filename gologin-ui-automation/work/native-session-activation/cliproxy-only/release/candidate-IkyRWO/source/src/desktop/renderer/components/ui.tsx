import type { ButtonHTMLAttributes, PropsWithChildren } from "react";
import { cn } from "../lib/cn.js";

export function Button({
  className,
  variant = "primary",
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: "primary" | "secondary" | "danger" | "ghost" }) {
  return (
    <button
      className={cn(
        "focus-ring pressable inline-flex h-10 items-center justify-center gap-2 whitespace-nowrap rounded-lg px-4 text-sm font-semibold shadow-sm disabled:pointer-events-none disabled:opacity-55",
        variant === "primary" && "border border-mint-200/35 bg-[linear-gradient(180deg,#ffe8a6,#d6a23f)] text-[#130c03] shadow-black/25 hover:shadow-[#2d1d06]/30",
        variant === "secondary" && "border border-white/[0.13] bg-white/[0.065] text-[#fff1cf] shadow-black/20 hover:border-mint-300/28 hover:bg-mint-300/[0.085]",
        variant === "danger" && "border border-red-300/34 bg-red-300/[0.14] text-red-100 shadow-red-950/20 hover:bg-red-300/[0.2]",
        variant === "ghost" && "text-[#efe2c2] shadow-none hover:bg-white/[0.065] hover:text-white",
        className
      )}
      {...props}
    />
  );
}

export function Chip({
  children,
  tone = "neutral"
}: PropsWithChildren<{ tone?: "neutral" | "success" | "warning" | "danger" | "accent" }>) {
  return (
    <span
      className={cn(
        "text-tabular inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold shadow-sm",
        tone === "neutral" && "border-white/[0.12] bg-white/[0.052] text-[#efe2c2]",
        tone === "success" && "border-mint-400/32 bg-mint-400/[0.14] text-mint-200",
        tone === "warning" && "border-amber-300/30 bg-amber-300/[0.13] text-amber-100",
        tone === "danger" && "border-red-300/30 bg-red-300/[0.13] text-red-100",
        tone === "accent" && "border-mint-300/30 bg-mint-300/[0.1] text-mint-200"
      )}
    >
      {children}
    </span>
  );
}

export function SectionTitle({
  title,
  description,
  action
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex min-h-[86px] items-end justify-between gap-8">
      <div className="max-w-4xl pb-1">
        <h1 className="text-[33px] font-semibold leading-[1.03] text-[#fff7e6] text-balance">{title}</h1>
        {description && <p className="mt-3 max-w-3xl text-sm leading-6 text-[#d1c2a2] text-pretty">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2 pb-1">{action}</div>}
    </div>
  );
}
