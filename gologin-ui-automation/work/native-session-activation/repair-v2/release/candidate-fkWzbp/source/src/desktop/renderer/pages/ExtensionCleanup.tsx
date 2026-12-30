import { ArrowsClockwise } from "@phosphor-icons/react/ArrowsClockwise";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { ShieldWarning } from "@phosphor-icons/react/ShieldWarning";
import { useState } from "react";
import { LogStream } from "../components/LogStream.js";
import { SafetyConfirmDialog } from "../components/SafetyConfirmDialog.js";
import { Button, Chip, SectionTitle } from "../components/ui.js";
import { useAppStore } from "../store/appStore.js";

export function ExtensionCleanup() {
  const [extension, setExtension] = useState("Avira");
  const [confirm, setConfirm] = useState(false);
  const dryRun = useAppStore((state) => state.dryRun);
  const jobStatus = useAppStore((state) => state.jobStatus);
  const runJob = useAppStore((state) => state.runJob);

  return (
    <div className="space-y-6">
      <SectionTitle
        title="Extension cleanup"
        description="Remove one exact extension name from default behavior where supported, clean selected existing profiles, and verify a sample state without matching nearby names loosely."
      />

      <div className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-5">
        <section className="panel p-6">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#fff1cf]">
            <ArrowsClockwise size={18} className="text-mint-300" />
            Cleanup target
          </div>
          <label htmlFor="extension-name" className="mt-6 block text-xs font-semibold text-[#d1c2a2]">Exact extension name</label>
          <div className="relative mt-2">
            <MagnifyingGlass size={16} className="absolute left-3 top-3.5 text-[#d1c2a2]" />
            <input
              id="extension-name"
              value={extension}
              onChange={(event) => setExtension(event.target.value)}
              className="control h-11 pl-10 pr-3 text-sm"
              spellCheck={false}
            />
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            <Chip tone="success"><CheckCircle size={12} />Default settings check</Chip>
            <Chip tone="success"><CheckCircle size={12} />Existing profiles</Chip>
            <Chip tone="accent"><CheckCircle size={12} />Sample verification</Chip>
          </div>
          <div className="soft-warning mt-6 p-4">
            <div className="flex gap-2 text-xs font-semibold text-[#efe2c2]">
              <ShieldWarning size={16} className="shrink-0" />
              Exact-name safety
            </div>
            <p className="mt-2 text-xs leading-5 text-[#c0af7d]">
              Review every matched extension card. Similar names are not removed automatically. If the extension returns, inspect Windows or Chromium extension policy.
            </p>
          </div>
          <Button
            className="mt-6 w-full"
            disabled={!extension.trim() || jobStatus === "running"}
            variant={dryRun ? "primary" : "danger"}
            onClick={() => dryRun
              ? void runJob("remove-extension", { extension })
              : setConfirm(true)}
          >
            {dryRun ? "Plan cleanup" : "Remove from real profiles"}
          </Button>
        </section>
        <LogStream height="h-[440px]" />
      </div>

      <SafetyConfirmDialog
        open={confirm}
        title={`Remove "${extension.trim()}" from real profiles?`}
        actionLabel="Remove extension"
        onCancel={() => setConfirm(false)}
        onConfirm={(confirmation) => {
          setConfirm(false);
          void runJob("remove-extension", { execute: true, confirmation, extension });
        }}
      />
    </div>
  );
}
