import { AnimatePresence, motion } from "motion/react";
import { Warning } from "@phosphor-icons/react/Warning";
import { X } from "@phosphor-icons/react/X";
import { useEffect, useRef, useState } from "react";
import { Button } from "./ui.js";

export function SafetyConfirmDialog({
  open,
  title,
  actionLabel = "Run real job",
  onCancel,
  onConfirm
}: {
  open: boolean;
  title: string;
  actionLabel?: string;
  onCancel(): void;
  onConfirm(confirmation: string): void;
}) {
  const [confirmation, setConfirmation] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) {
      setConfirmation("");
      return;
    }
    requestAnimationFrame(() => input.current?.focus());
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onCancel();
      if (event.key !== "Tab" || !dialog.current) return;
      const focusable = [...dialog.current.querySelectorAll<HTMLElement>("button,input")].filter((item) => !item.hasAttribute("disabled"));
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel, open]);

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          className="fixed inset-0 z-50 grid place-items-center bg-black/72 px-6 backdrop-blur-md"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
        >
          <motion.div
            ref={dialog}
            role="dialog"
            aria-modal="true"
            aria-labelledby="real-job-title"
            initial={{ opacity: 0, scale: 0.98, y: 8 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.98, y: 6 }}
            className="w-full max-w-[560px] rounded-lg border border-amber-200/24 bg-[#151008] p-6 shadow-2xl shadow-black/50"
          >
            <div className="flex items-start gap-4">
              <div className="grid size-11 shrink-0 place-items-center rounded-lg border border-amber-200/20 bg-amber-300/12 text-amber-200">
                <Warning size={21} weight="fill" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-4">
                  <h2 id="real-job-title" className="text-xl font-semibold text-[#fff7e6]">{title}</h2>
                  <button className="focus-ring text-[#8b7d63] hover:text-white" onClick={onCancel} aria-label="Close confirmation">
                    <X size={17} />
                  </button>
                </div>
                <ul className="mt-4 space-y-2 text-xs leading-5 text-[#d1c2a2]">
                  <li>This will create or modify real GoLogin profiles.</li>
                  <li>GoLogin account limits still apply; this tool does not call the GoLogin API directly.</li>
                  <li>The GoLogin app will communicate with its server while UI actions run.</li>
                  <li>Avoid changing fingerprint fields on long-used profiles without a clear reason.</li>
                </ul>
                <label className="mt-5 block text-xs font-medium text-[#efe2c2]" htmlFor="real-job-confirmation">
                  Type <span className="font-mono text-amber-200">RUN REAL JOB</span> to continue
                </label>
                <input
                  ref={input}
                  id="real-job-confirmation"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  className="control mt-2 h-11 px-3 font-mono text-sm"
                  autoComplete="off"
                  spellCheck={false}
                />
                <div className="mt-5 flex justify-end gap-2">
                  <Button variant="ghost" onClick={onCancel}>Cancel</Button>
                  <Button
                    variant="danger"
                    disabled={confirmation !== "RUN REAL JOB"}
                    onClick={() => onConfirm(confirmation)}
                  >
                    {actionLabel}
                  </Button>
                </div>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
