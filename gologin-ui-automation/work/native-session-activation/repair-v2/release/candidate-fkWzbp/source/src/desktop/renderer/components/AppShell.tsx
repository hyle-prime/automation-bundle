import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { X } from "@phosphor-icons/react/X";
import { useEffect, useRef, type PropsWithChildren } from "react";
import { useAppStore } from "../store/appStore.js";
import { Sidebar } from "./Sidebar.js";
import { TopBar } from "./TopBar.js";

export function AppShell({ children }: PropsWithChildren) {
  const error = useAppStore((state) => state.error);
  const clearError = useAppStore((state) => state.clearError);
  const page = useAppStore((state) => state.page);
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0, left: 0 });
  }, [page]);

  return (
    <div className="app-surface flex h-[100dvh] w-full max-w-full overflow-hidden bg-transparent">
      <Sidebar />
      <div className="flex min-w-0 flex-1 flex-col">
        <TopBar />
        {error && (
          <div role="alert" className="soft-danger mx-6 mt-5 flex items-start gap-3 px-4 py-3 text-sm text-red-100 shadow-lg shadow-red-950/20">
            <WarningCircle className="mt-0.5 shrink-0" size={17} weight="fill" />
            <span className="min-w-0 flex-1">{error}</span>
            <button className="focus-ring text-red-100/70 hover:text-white" onClick={clearError} aria-label="Dismiss error">
              <X size={15} />
            </button>
          </div>
        )}
        <main ref={mainRef} className="min-h-0 flex-1 overflow-auto px-6 py-6">{children}</main>
      </div>
    </div>
  );
}
