import { memo, useEffect, useMemo, useRef } from "react";
import type { LogRecord } from "../../../utils/logger.js";
import { cn } from "../lib/cn.js";
import { useAppStore } from "../store/appStore.js";

const MAX_RENDERED_LOG_ROWS = 250;
const logRowKeys = new WeakMap<LogRecord, number>();
let nextLogRowKey = 1;

function logRowKey(log: LogRecord): number {
  const existing = logRowKeys.get(log);
  if (existing !== undefined) return existing;
  const assigned = nextLogRowKey;
  nextLogRowKey += 1;
  logRowKeys.set(log, assigned);
  return assigned;
}

const LogRow = memo(function LogRow({ log }: { log: LogRecord }) {
  const details = log.details && typeof log.details === "object" ? log.details as Record<string, unknown> : {};
  const provider = details.provider === "gologin" || details.provider === "gpm" ? details.provider : undefined;
  const instanceId = typeof details.instanceId === "string" ? details.instanceId : undefined;
  const profileId = typeof details.profileId === "string" ? details.profileId : log.profileId;
  const identity = [provider?.toUpperCase(), instanceId, log.profile, profileId].filter(Boolean).join(" · ");
  return (
    <div
      className="grid grid-cols-[74px_82px_minmax(0,1fr)] gap-2 rounded-lg px-2 py-1.5 hover:bg-white/[0.04]"
      data-log-row="true"
    >
      <span className="text-[#8b7d63]">{new Date(log.timestamp).toLocaleTimeString([], { hour12: false })}</span>
      <span
        className={cn(
          "font-semibold uppercase",
          log.status === "success" && "text-mint-300",
          (log.status === "error" || log.status === "failed") && "text-red-200",
          log.status === "warning" && "text-[#efe2c2]",
          (log.status === "planned" || log.status === "started") && "text-mint-200"
        )}
      >
        {log.status}
      </span>
      <details className="min-w-0 text-[#d1c2a2]">
        <summary className="cursor-pointer truncate">
          {[identity, log.action, log.message].filter(Boolean).join(" - ")}
        </summary>
        <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all text-[10px]">{JSON.stringify(log, null, 2)}</pre>
      </details>
    </div>
  );
});

export function LogStream({ height = "h-[320px]" }: { height?: string }) {
  const logs = useAppStore((state) => state.logs);
  const lastResult = useAppStore((state) => state.lastResult);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const runningPath = useAppStore((state) => state.currentLogPath);
  const logPath = jobStatus === "running" ? runningPath : lastResult?.logPath ?? runningPath;
  const container = useRef<HTMLDivElement>(null);
  const firstRenderedIndex = Math.max(0, logs.length - MAX_RENDERED_LOG_ROWS);
  const visibleLogs = useMemo(() => logs.slice(firstRenderedIndex), [firstRenderedIndex, logs]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const element = container.current;
      if (element) element.scrollTop = element.scrollHeight;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [visibleLogs]);

  return (
    <div className="table-shell">
      <div className="flex h-11 items-center justify-between border-b border-white/[0.07] bg-white/[0.025] px-4">
        <span className="text-xs font-semibold text-[#efe2c2]">Live log</span>
        <span className="font-mono text-[10px] text-[#8b7d63]">
          {logs.length} events{firstRenderedIndex > 0 ? ` · latest ${visibleLogs.length} shown` : ""}
        </span>
      </div>
      {logPath && <div className="border-b border-white/[0.07] px-4 py-2 text-[11px] text-[#a99976]">
        <span>Complete log (including detailed Create operations): </span>
        <code className="select-all break-all">{logPath}</code>
      </div>}
      <div ref={container} className={cn("overflow-auto px-3 py-2 font-mono text-[11px]", height)} aria-live="polite">
        {!logs.length && <div className="px-2 py-4 text-[#8b7d63]">No events yet.</div>}
        {visibleLogs.map((log) => (
          <LogRow
            key={logRowKey(log)}
            log={log}
          />
        ))}
      </div>
    </div>
  );
}
