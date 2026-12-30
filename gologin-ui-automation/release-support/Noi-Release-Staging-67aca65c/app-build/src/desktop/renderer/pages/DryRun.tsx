import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { Play } from "@phosphor-icons/react/Play";
import { ShieldCheck } from "@phosphor-icons/react/ShieldCheck";
import { useState } from "react";
import { ExecutionPlan } from "../components/ExecutionPlan.js";
import { SafetyConfirmDialog } from "../components/SafetyConfirmDialog.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

export function DryRun() {
  const [confirm, setConfirm] = useState(false);
  const config = useAppStore((state) => state.config);
  const plan = useAppStore((state) => state.plan);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const runJob = useAppStore((state) => state.runJob);

  const exportPlan = async () => {
    if (!plan) return;
    await window.gologin.exportReport({ format: "json", suggestedName: "gologin-execution-plan.json", data: plan });
  };

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Dry-run and execution plan"
        description="Validate the exact configuration, inspect current GoLogin capabilities, and separate native bulk work from sequential Advanced edits."
        action={
          <div className="flex gap-2">
            <Button variant="secondary" disabled={!plan} onClick={() => void exportPlan()}>
              <DownloadSimple size={15} />Export plan
            </Button>
            <Button disabled={!config?.valid || jobStatus === "running"} onClick={() => void runJob("dry-run")}>
              <ShieldCheck size={16} />Run dry-run
            </Button>
          </div>
        }
      />

      <div className="soft-success flex items-center justify-between px-5 py-4">
        <div>
          <div className="text-sm font-semibold text-[#fff1cf]">No data will be changed</div>
          <div className="mt-1 text-xs text-[#a99976]">Dry-run observes controls, writes a receipt for the exact file hash, and never clicks Save or Create.</div>
        </div>
        <Chip tone="success">Safety active</Chip>
      </div>

      <ExecutionPlan />

      {plan && (
        <div className="surface-card-strong flex items-center justify-between p-5">
          <div>
            <div className="text-sm font-semibold text-[#fff1cf]">Plan reviewed and ready?</div>
            <div className="mt-1 text-xs text-[#7b5817]">Proceeding starts profile creation with the same config and still requires typed confirmation.</div>
          </div>
          <Button variant="danger" onClick={() => setConfirm(true)}>
            <Play size={15} weight="fill" />Proceed to real run
          </Button>
        </div>
      )}

      <SafetyConfirmDialog
        open={confirm}
        title="Proceed with profile creation?"
        onCancel={() => setConfirm(false)}
        onConfirm={(confirmation) => {
          setConfirm(false);
          void runJob("create-profiles", { execute: true, confirmation });
        }}
      />
    </div>
  );
}
