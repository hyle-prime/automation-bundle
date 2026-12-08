import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { Browsers } from "@phosphor-icons/react/Browsers";
import { Play } from "@phosphor-icons/react/Play";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { useEffect, useRef, useState } from "react";
import type { WindowArrangeOptions, WindowArrangeResult, WindowProfileWindow } from "../../../core/types.js";
import { EmptyState } from "../components/EmptyState.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

const initialOptions: WindowArrangeOptions = {
  keyword: "",
  columns: 3,
  maxPrimary: 200,
  gap: 0,
  marginLeft: 0,
  marginTop: 0,
  marginRight: 0,
  marginBottom: 0,
  sort: true,
  restore: true,
  timeoutMs: 30000
};

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function windowSignature(result: WindowArrangeResult): string {
  return result.windows
    .map((window) => `${window.hwnd}:${window.pid}`)
    .sort()
    .join("|");
}

function WindowRow({ window }: { window: WindowProfileWindow }) {
  return (
    <tr className="border-t border-white/[0.06] hover:bg-white/[0.035]">
      <td className="px-4 py-3 text-[#d1c2a2]">{window.targetMonitor || "unknown"}</td>
      <td className="max-w-[560px] truncate px-4 py-3 font-semibold text-[#fff1cf]" title={window.title}>
        {window.title}
      </td>
      <td className="px-4 py-3 text-[#d1c2a2]">{window.processName || "unknown"}</td>
      <td className="text-tabular px-4 py-3 text-[#d1c2a2]">{window.pid}</td>
      <td className="px-4 py-3 font-mono text-[11px] text-[#7b5817]">{window.hwnd}</td>
    </tr>
  );
}

export function WindowArranger() {
  const jobStatus = useAppStore((state) => state.jobStatus);
  const autoArrangeStatus = useAppStore((state) => state.autoArrangeStatus);
  const autoArrangeUpdating = useAppStore((state) => state.autoArrangeUpdating);
  const setAutoArrangeEnabled = useAppStore((state) => state.setAutoArrangeEnabled);
  const [options, setOptions] = useState<WindowArrangeOptions>(initialOptions);
  const [result, setResult] = useState<WindowArrangeResult | undefined>();
  const [busy, setBusy] = useState<"scan" | "arrange" | "open" | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [autoWatch, setAutoWatch] = useState(false);
  const [autoWatchUpdatedAt, setAutoWatchUpdatedAt] = useState<number | undefined>();
  const autoWatchBusy = useRef(false);
  const lastWindowSignature = useRef("");
  const busyBlocked = busy !== undefined;
  const jobBlocked = busyBlocked || jobStatus === "running";
  const autoArrangePaused = !autoArrangeStatus.enabled;

  const update = <K extends keyof WindowArrangeOptions>(key: K, value: WindowArrangeOptions[K]) => {
    setOptions((current) => ({ ...current, [key]: value }));
  };

  const scan = async () => {
    setBusy("scan");
    setError(undefined);
    try {
      setResult(await window.gologin.scanWindows(options));
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const arrange = async () => {
    setBusy("arrange");
    setError(undefined);
    try {
      setResult(await window.gologin.arrangeWindows(options));
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const openClassic = async () => {
    setBusy("open");
    setError(undefined);
    try {
      await window.gologin.openWindowArranger();
    } catch (caught) {
      setError(message(caught));
    } finally {
      setBusy(undefined);
    }
  };

  const exportResult = async () => {
    if (!result) return;
    await window.gologin.exportReport({
      format: "json",
      suggestedName: "window-arranger-result.json",
      data: result
    });
  };

  useEffect(() => {
    if (!autoWatch) {
      lastWindowSignature.current = "";
      return undefined;
    }

    let disposed = false;
    const tick = async () => {
      if (autoWatchBusy.current) return;
      autoWatchBusy.current = true;
      try {
        const autoOptions = { ...options, keyword: "" };
        const scanned = await window.gologin.scanWindows(autoOptions);
        const signature = windowSignature(scanned);
        if (signature !== lastWindowSignature.current) {
          lastWindowSignature.current = signature;
          if (!disposed) {
            setResult(scanned);
            setAutoWatchUpdatedAt(Date.now());
            setError(undefined);
          }
        }
      } catch (caught) {
        if (!disposed) setError(message(caught));
      } finally {
        autoWatchBusy.current = false;
      }
    };

    void tick();
    const timer = window.setInterval(() => void tick(), 2000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [autoWatch, options]);

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Arrange profile windows"
        description="Scan currently open GoLogin/Orbita and GPM profile windows and arrange them into a grid without touching profile data."
        action={
          <div className="flex flex-wrap items-center justify-end gap-2">
            <div className="flex h-9 items-center gap-2 rounded-lg border border-white/10 bg-white/[0.045] px-3">
              <span className="text-xs font-semibold text-[#d1c2a2]">
                {autoArrangeUpdating
                  ? autoArrangePaused ? "Resuming" : "Pausing"
                  : "Pause auto arrange"}
              </span>
              <Chip tone={autoArrangePaused ? "warning" : "success"}>
                {autoArrangePaused ? "Paused" : "Active"}
              </Chip>
              <button
                type="button"
                role="switch"
                aria-label="Pause automatic window arrangement"
                aria-checked={autoArrangePaused}
                disabled={autoArrangeUpdating}
                title={autoArrangePaused ? "Resume automatic window arrangement" : "Pause automatic window arrangement"}
                onClick={() => void setAutoArrangeEnabled(autoArrangePaused)}
                className={`focus-ring relative h-5 w-9 rounded-full transition disabled:cursor-wait disabled:opacity-60 ${autoArrangePaused ? "bg-amber-300/45" : "bg-mint-400/40"}`}
              >
                <span className={`absolute top-0.5 size-4 rounded-full bg-white shadow-sm transition-transform ${autoArrangePaused ? "left-0.5 translate-x-4" : "left-0.5"}`} />
              </button>
            </div>
            <Button
              variant={autoWatch ? "danger" : "secondary"}
              disabled={busy !== undefined}
              onClick={() => setAutoWatch((current) => !current)}
            >
              <Browsers size={16} />
              {autoWatch ? "Live list on" : "Live list"}
            </Button>
            <Button variant="secondary" disabled={jobBlocked} onClick={scan}>
              <ArrowsClockwise size={16} />
              {busy === "scan" ? "Scanning" : "Scan"}
            </Button>
            <Button variant="primary" disabled={busyBlocked} onClick={arrange}>
              <Play size={16} weight="fill" />
              {busy === "arrange" ? "Arranging" : "Arrange"}
            </Button>
          </div>
        }
      />

      <section className="grid grid-cols-[minmax(0,1fr)_360px] gap-4">
        <div className="panel p-5">
          <div className="grid grid-cols-4 gap-4">
            <label className="col-span-2 text-xs font-medium text-[#ac9d7a]">
              Profile title keyword
              <input
                className="control mt-2 h-10 w-full px-3 text-sm"
                value={options.keyword}
                onChange={(event) => update("keyword", event.target.value)}
                placeholder="Empty = main GoLogin/Orbita and GPM profile windows"
              />
            </label>
            <label className="text-xs font-medium text-[#ac9d7a]">
              Columns
              <input
                className="control mt-2 h-10 w-full px-3 text-sm"
                type="number"
                min={1}
                max={12}
                value={options.columns}
                onChange={(event) => update("columns", Number(event.target.value))}
              />
            </label>
            <label className="text-xs font-medium text-[#ac9d7a]">
              Max primary
              <input
                className="control mt-2 h-10 w-full px-3 text-sm"
                type="number"
                min={1}
                max={200}
                value={options.maxPrimary}
                onChange={(event) => update("maxPrimary", Number(event.target.value))}
              />
            </label>
            <label className="text-xs font-medium text-[#ac9d7a]">
              Gap
              <input
                className="control mt-2 h-10 w-full px-3 text-sm"
                type="number"
                min={0}
                max={120}
                value={options.gap}
                onChange={(event) => update("gap", Number(event.target.value))}
              />
            </label>
            {([
              ["marginLeft", "Left margin"],
              ["marginTop", "Top margin"],
              ["marginRight", "Right margin"],
              ["marginBottom", "Bottom margin"]
            ] as const).map(([key, label]) => (
              <label key={key} className="text-xs font-medium text-[#ac9d7a]">
                {label}
                <input
                  className="control mt-2 h-10 w-full px-3 text-sm"
                  type="number"
                  min={0}
                  max={800}
                  value={options[key]}
                  onChange={(event) => update(key, Number(event.target.value))}
                />
              </label>
            ))}
          </div>

          <div className="mt-5 flex flex-wrap items-center gap-3 border-t border-white/[0.07] pt-4">
            <button
              type="button"
              className="focus-ring pressable flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-semibold text-[#efe2c2]"
              onClick={() => update("sort", !options.sort)}
              aria-pressed={options.sort}
            >
              <span className={`size-2 rounded-full ${options.sort ? "bg-mint-300" : "bg-[#805d1b]"}`} />
              Natural sort
            </button>
            <button
              type="button"
              className="focus-ring pressable flex items-center gap-2 rounded-lg border border-white/10 bg-white/[0.05] px-3 py-2 text-xs font-semibold text-[#efe2c2]"
              onClick={() => update("restore", !options.restore)}
              aria-pressed={options.restore}
            >
              <span className={`size-2 rounded-full ${options.restore ? "bg-mint-300" : "bg-[#805d1b]"}`} />
              Restore minimized windows
            </button>
            <Button className="ml-auto" variant="ghost" disabled={jobBlocked} onClick={openClassic}>
              Open classic arranger
            </Button>
          </div>
        </div>

        <aside className="panel p-5">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
            <ShieldCheck size={17} className="text-mint-300" />
            Safety
          </div>
          <div className="mt-4 space-y-3 text-xs leading-5 text-[#a99976]">
            <p>Arrange only moves currently open desktop windows. It does not create, edit, or delete GoLogin or GPM profiles.</p>
            <p>Leave keyword empty to include main country-named windows like <span className="font-mono text-mint-200">TH-004</span> and <span className="font-mono text-mint-200">US-005</span>; profile popups are ignored.</p>
            <p>Smart arrange runs in the background when the GoLogin/Orbita or GPM window set changes. Pause auto arrange stops the background watcher and automatic batch moves.</p>
            <p>Live list only refreshes this table. Scan and Arrange stay available as manual actions while automatic arrange is paused.</p>
          </div>
        </aside>
      </section>

      {error && (
        <div className="soft-danger px-4 py-3 text-sm text-red-100">
          {error}
        </div>
      )}

      <section className="panel overflow-hidden">
        <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.018] px-5 py-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
            <Browsers size={17} className="text-mint-300" />
            Detected windows
          </div>
          <div className="flex items-center gap-2">
            {result && <Chip tone={result.summary.windowCount > 0 ? "success" : "warning"}>{result.summary.windowCount} found</Chip>}
            {result?.mode === "Arrange" && <Chip tone="accent">{result.summary.movedCount} moved</Chip>}
            {autoWatch && (
              <Chip tone="accent">
                {autoWatchUpdatedAt ? `auto ${new Date(autoWatchUpdatedAt).toLocaleTimeString([], { hour12: false })}` : "auto watching"}
              </Chip>
            )}
            {result && (
              <Button variant="ghost" onClick={exportResult}>
                Export JSON
              </Button>
            )}
          </div>
        </div>

        {!result ? (
          <div className="p-5">
            <EmptyState title="No scan yet" description="Click Scan to list currently open GoLogin/Orbita and GPM profile windows before arranging them." />
          </div>
        ) : result.windows.length === 0 ? (
          <div className="p-5">
            <EmptyState
              title="No matching profile windows"
              description="Open one or more GoLogin or GPM profile browsers, then scan again. You can also clear or change the keyword if your profile window titles use a different pattern."
            />
          </div>
        ) : (
          <div className="overflow-auto">
            <table className="w-full min-w-[880px] text-left text-xs">
              <thead className="table-head text-[#a99976]">
                <tr>
                  <th className="px-4 py-3 font-medium">Target</th>
                  <th className="px-4 py-3 font-medium">Window title</th>
                  <th className="px-4 py-3 font-medium">Process</th>
                  <th className="px-4 py-3 font-medium">PID</th>
                  <th className="px-4 py-3 font-medium">HWND</th>
                </tr>
              </thead>
              <tbody>
                {result.windows.map((window) => (
                  <WindowRow key={`${window.hwnd}-${window.pid}`} window={window} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {result && (
        <section className="grid grid-cols-4 gap-3">
          <div className="surface-card p-4">
            <div className="text-[11px] text-[#a99976]">Primary monitor</div>
            <div className="text-tabular mt-2 text-xl font-semibold text-[#fff7e6]">{result.summary.primaryCount}</div>
          </div>
          <div className="surface-card p-4">
            <div className="text-[11px] text-[#a99976]">Secondary monitor</div>
            <div className="text-tabular mt-2 text-xl font-semibold text-[#fff7e6]">{result.summary.secondaryCount}</div>
          </div>
          <div className="surface-card p-4">
            <div className="text-[11px] text-[#a99976]">Moved</div>
            <div className="text-tabular mt-2 text-xl font-semibold text-[#fff7e6]">{result.summary.movedCount}</div>
          </div>
          <div className="surface-card p-4">
            <div className="text-[11px] text-[#a99976]">Arranger log</div>
            <div className="mt-2 truncate font-mono text-[11px] text-[#d1c2a2]" title={result.debugLogPath}>{result.debugLogPath}</div>
          </div>
        </section>
      )}
    </div>
  );
}
