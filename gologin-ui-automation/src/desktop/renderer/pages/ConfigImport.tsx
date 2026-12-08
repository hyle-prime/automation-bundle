import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { Funnel } from "@phosphor-icons/react/Funnel";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { XCircle } from "@phosphor-icons/react/XCircle";
import { useMemo, useState } from "react";
import type { ConfigPreviewRow } from "../../../core/types.js";
import { ConfigDropzone } from "../components/ConfigDropzone.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

type Filter = "all" | ConfigPreviewRow["status"];

export function ConfigImport() {
  const [filter, setFilter] = useState<Filter>("all");
  const [selectedIndex, setSelectedIndex] = useState<number>();
  const config = useAppStore((state) => state.config);
  const selected = config?.rows.find((row) => row.index === selectedIndex) ?? config?.rows[0];
  const rows = useMemo(
    () => config?.rows.filter((row) => filter === "all" || row.status === filter) ?? [],
    [config, filter]
  );

  const exportNormalized = async () => {
    if (!config?.normalized) return;
    await window.gologin.exportReport({
      format: "json",
      suggestedName: "gologin-normalized-config.json",
      data: config.normalized
    });
  };

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Configuration intake"
        description="Normalize CSV and JSON into one internal shape, inspect validation issues by row, and keep credentials masked before automation begins."
        action={
          <Button variant="secondary" disabled={!config?.normalized} onClick={() => void exportNormalized()}>
            <DownloadSimple size={15} />
            Export normalized
          </Button>
        }
      />

      {!config ? (
        <ConfigDropzone />
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)_340px] gap-5">
          <section className="panel min-w-0 overflow-hidden">
            <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.018] px-5 py-4">
              <div>
                <div className="text-sm font-semibold text-[#fff1cf]">{config.path.split(/[\\/]/).at(-1)}</div>
                <div className="mt-1 text-[11px] text-[#8b7d63]">{config.rowCount} rows - {config.format.toUpperCase()}</div>
              </div>
              <div className="flex gap-2">
                <Chip tone="success">{config.validCount} valid</Chip>
                <Chip tone="warning">{config.warningCount} warning</Chip>
                <Chip tone={config.invalidCount ? "danger" : "neutral"}>{config.invalidCount} invalid</Chip>
              </div>
            </div>
            <div className="flex items-center gap-2 border-b border-white/[0.06] bg-white/[0.012] px-4 py-3">
              <Funnel size={15} className="text-[#8b7d63]" />
              {(["all", "valid", "warning", "invalid"] as Filter[]).map((item) => (
                <button
                  type="button"
                  key={item}
                  onClick={() => setFilter(item)}
                  className={`focus-ring rounded-lg px-2.5 py-1.5 text-[11px] font-medium capitalize ${
                    filter === item ? "bg-mint-300/[0.12] text-[#fff1cf]" : "text-[#a99976] hover:text-[#efe2c2]"
                  }`}
                >
                  {item}
                </button>
              ))}
            </div>
            <div className="max-h-[560px] overflow-auto">
              <table className="w-full text-left text-xs" aria-label="Configuration validation preview">
                <thead className="table-head sticky top-0 z-10 text-[11px]">
                  <tr>
                    <th className="w-16 px-4 py-3 font-medium">Row</th>
                    <th className="px-4 py-3 font-medium">Profile</th>
                    <th className="px-4 py-3 font-medium">Folder</th>
                    <th className="px-4 py-3 font-medium">Proxy</th>
                    <th className="w-28 px-4 py-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="table-body divide-y divide-white/[0.06]">
                  {rows.map((row) => {
                    const Icon = row.status === "valid" ? CheckCircle : row.status === "warning" ? WarningCircle : XCircle;
                    const proxy = row.data.proxy as { host?: string; password?: string } | undefined;
                    return (
                      <tr
                        key={row.index}
                        onClick={() => setSelectedIndex(row.index)}
                        className={`cursor-pointer hover:bg-white/[0.04] ${selected?.index === row.index ? "bg-mint-400/[0.065]" : ""}`}
                      >
                        <td className="px-4 py-3 text-[#8b7d63]">{row.index}</td>
                        <td className="max-w-56 truncate px-4 py-3 font-semibold text-[#efe2c2]">{row.name}</td>
                        <td className="px-4 py-3 text-[#aa9a78]">{String(row.data.folder ?? "-")}</td>
                        <td className="px-4 py-3 font-mono text-[11px] text-[#aa9a78]">{proxy?.host ?? "Direct"}</td>
                        <td className="px-4 py-3">
                          <span className={`inline-flex items-center gap-1.5 capitalize ${
                            row.status === "valid" ? "text-mint-300" : row.status === "warning" ? "text-amber-200" : "text-red-200"
                          }`}>
                            <Icon size={14} />{row.status}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <aside className="panel self-start overflow-hidden">
            <div className="border-b border-white/[0.07] bg-white/[0.018] px-5 py-4">
              <div className="text-sm font-semibold text-[#fff1cf]">Row inspector</div>
              <div className="mt-1 text-[11px] text-[#8b7d63]">{selected ? `${selected.name} - row ${selected.index}` : "Select a row"}</div>
            </div>
            {selected && (
              <>
                <div className="border-b border-white/[0.06] p-4">
                  <div className="text-[11px] font-semibold text-[#b5a680]">Validation</div>
                  <div className="mt-3 space-y-2">
                    {!selected.issues.length && <p className="text-xs text-mint-300">No validation issues.</p>}
                    {selected.issues.map((issue, index) => (
                      <div key={`${issue.field}-${index}`} className="surface-card p-3 text-xs">
                        <div className={issue.severity === "error" ? "text-red-200" : "text-amber-200"}>{issue.field ?? "Row"}</div>
                        <div className="mt-1 leading-5 text-[#ac9d7a]">{issue.message}</div>
                      </div>
                    ))}
                  </div>
                </div>
                <pre className="max-h-[370px] overflow-auto p-4 font-mono text-[10px] leading-5 text-[#a79875]">
                  {JSON.stringify(selected.data, null, 2)}
                </pre>
              </>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
