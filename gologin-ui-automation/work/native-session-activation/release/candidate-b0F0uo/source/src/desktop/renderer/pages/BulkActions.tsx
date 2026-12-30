import { CheckSquareOffset } from "@phosphor-icons/react/CheckSquareOffset";
import { FileCode } from "@phosphor-icons/react/FileCode";
import { Info } from "@phosphor-icons/react/Info";
import { Play } from "@phosphor-icons/react/Play";
import { useState } from "react";
import { SafetyConfirmDialog } from "../components/SafetyConfirmDialog.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

const actions = [
  { name: "Folder", support: "native", note: "Existing folders only" },
  { name: "Add tag", support: "native", note: "Uses Edit tags" },
  { name: "Remove tag", support: "blocked", note: "Workspace-wide delete risk" },
  { name: "Proxy", support: "native", note: "Credentials remain masked" },
  { name: "Extension", support: "native", note: "Uses Edit extensions" },
  { name: "Bookmark", support: "native", note: "Uses Edit bookmarks" },
  { name: "Clone", support: "native", note: "Count verification when exposed" },
  { name: "Update fingerprint", support: "risky", note: "No deterministic read-back" }
];

export function BulkActions() {
  const [confirm, setConfirm] = useState(false);
  const path = useAppStore((state) => state.bulkConfigPath);
  const dryRun = useAppStore((state) => state.dryRun);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const chooseConfig = useAppStore((state) => state.chooseConfig);
  const runJob = useAppStore((state) => state.runJob);

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Native bulk actions"
        description="Use GoLogin's own multi-select actions where the UI supports them. Any sequential fallback is identified explicitly and is never presented as native bulk."
        action={
          <Button
            disabled={!path || jobStatus === "running"}
            variant={dryRun ? "primary" : "danger"}
            onClick={() => dryRun ? void runJob("bulk-edit") : setConfirm(true)}
          >
            <Play size={15} weight="fill" />
            {dryRun ? "Plan bulk job" : "Run bulk job"}
          </Button>
        }
      />

      <div className="grid grid-cols-[minmax(0,1fr)_340px] gap-5">
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.018] px-5 py-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
              <CheckSquareOffset size={17} className="text-mint-300" />
              Capability matrix
            </div>
            <Chip>GoLogin 4.3.3 discovery</Chip>
          </div>
          <div className="grid grid-cols-2 gap-3 p-4">
            {actions.map((action) => (
              <div key={action.name} className="surface-card p-4">
                <div className="flex items-center justify-between">
                  <div className="text-sm font-semibold text-[#efe2c2]">{action.name}</div>
                  <Chip tone={action.support === "native" ? "success" : action.support === "risky" ? "warning" : "danger"}>
                    {action.support}
                  </Chip>
                </div>
                <div className="mt-2 text-xs text-[#a99976]">{action.note}</div>
              </div>
            ))}
          </div>
        </section>

        <aside className="space-y-5">
          <div className="panel p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
              <FileCode size={17} className="text-mint-300" />
              Bulk config
            </div>
            <div className="surface-card mt-4 p-3">
              <div className="break-all text-xs text-[#ac9d7a]">{path ?? "No bulk JSON selected"}</div>
            </div>
            <Button className="mt-3 w-full" variant="secondary" onClick={() => void chooseConfig(false)}>
              Choose bulk JSON
            </Button>
          </div>
          <div className="soft-info flex gap-3 p-4 text-xs leading-5 text-[#d1c2a2]">
            <Info size={17} className="mt-0.5 shrink-0 text-mint-200" />
            Fields without native support should be sent to Advanced Edit, where each profile is opened and verified sequentially.
          </div>
        </aside>
      </div>

      <SafetyConfirmDialog
        open={confirm}
        title="Run native bulk actions on real profiles?"
        onCancel={() => setConfirm(false)}
        onConfirm={(confirmation) => {
          setConfirm(false);
          void runJob("bulk-edit", { execute: true, confirmation });
        }}
      />
    </div>
  );
}
