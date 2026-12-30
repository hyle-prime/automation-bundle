import { ShieldWarning } from "@phosphor-icons/react/ShieldWarning";
import { SlidersHorizontal } from "@phosphor-icons/react/SlidersHorizontal";
import { useState } from "react";
import { ProfileTable } from "../components/ProfileTable.js";
import { SafetyConfirmDialog } from "../components/SafetyConfirmDialog.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

const fields = [
  "User-Agent",
  "Screen resolution",
  "Language",
  "Accept-Language",
  "Platform",
  "Media devices",
  "Start URL",
  "Launch arguments",
  "Custom DNS",
  "Timezone",
  "WebRTC",
  "Geolocation",
  "Canvas",
  "WebGL",
  "CPU / RAM"
];

const sensitive = new Set(["User-Agent", "Screen resolution", "Platform", "Canvas", "WebGL", "CPU / RAM"]);

export function EditAdvanced() {
  const [confirm, setConfirm] = useState(false);
  const config = useAppStore((state) => state.config);
  const plan = useAppStore((state) => state.plan);
  const dryRun = useAppStore((state) => state.dryRun);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const runJob = useAppStore((state) => state.runJob);
  const plannedFields = new Set(plan?.perProfileAdvanced.flatMap((item) => item.fields.map((field) => field.toLowerCase())));

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Advanced profile editor"
        description="Map profile-specific configuration to GoLogin settings, keep stopped-state checks in place, and verify persisted values after reopening each profile."
        action={
          <Button
            disabled={!config?.valid || jobStatus === "running"}
            variant={dryRun ? "primary" : "danger"}
            onClick={() => dryRun ? void runJob("edit-profiles") : setConfirm(true)}
          >
            <SlidersHorizontal size={16} />
            {dryRun ? "Plan Advanced edits" : "Apply Advanced edits"}
          </Button>
        }
      />

      <div className="soft-warning p-5">
        <div className="flex items-start gap-3">
          <ShieldWarning size={20} weight="fill" className="mt-0.5 shrink-0 text-[#efe2c2]" />
          <div>
            <div className="text-sm font-semibold text-[#efe2c2]">Fingerprint-sensitive changes</div>
            <p className="mt-1.5 max-w-4xl text-xs leading-5 text-[#c0af7d]">
              Avoid changing OS, User-Agent, Canvas, WebGL, CPU/RAM, or screen resolution on profiles that have been used for a long time. Websites may treat the result as a new device.
            </p>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-[330px_minmax(0,1fr)] gap-5">
        <section className="panel p-5">
          <div className="text-sm font-semibold text-[#fff1cf]">Field mapping</div>
          <div className="mt-4 grid grid-cols-2 gap-2">
            {fields.map((field) => {
              const active = [...plannedFields].some((item) => field.toLowerCase().includes(item) || item.includes(field.toLowerCase()));
              return (
                <div key={field} className="surface-card p-3">
                  <div className="text-xs font-semibold text-[#efe2c2]">{field}</div>
                  <div className="mt-2">
                    <Chip tone={sensitive.has(field) ? "warning" : active ? "success" : "neutral"}>
                      {sensitive.has(field) ? "sensitive" : active ? "configured" : "optional"}
                    </Chip>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
        <section>
          <ProfileTable />
        </section>
      </div>

      <SafetyConfirmDialog
        open={confirm}
        title="Apply Advanced settings to real profiles?"
        onCancel={() => setConfirm(false)}
        onConfirm={(confirmation) => {
          setConfirm(false);
          void runJob("edit-profiles", { execute: true, confirmation });
        }}
      />
    </div>
  );
}
