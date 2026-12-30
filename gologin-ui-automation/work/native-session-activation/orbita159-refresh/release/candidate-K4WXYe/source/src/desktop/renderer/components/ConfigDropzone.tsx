import { FileArrowUp } from "@phosphor-icons/react/FileArrowUp";
import { useState, type DragEvent } from "react";
import { cn } from "../lib/cn.js";
import { useAppStore } from "../store/appStore.js";
import { Button } from "./ui.js";

export function ConfigDropzone() {
  const [dragging, setDragging] = useState(false);
  const loadConfig = useAppStore((state) => state.loadConfig);
  const chooseConfig = useAppStore((state) => state.chooseConfig);

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files[0];
    if (!file) return;
    const path = window.gologin.getPathForFile(file);
    if (path) void loadConfig(path);
  };

  return (
    <div
      onDragEnter={(event) => {
        event.preventDefault();
        setDragging(true);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
      className={cn(
        "rounded-lg border border-dashed px-8 py-12 text-center transition",
        dragging
          ? "border-mint-400/60 bg-mint-400/[0.075]"
          : "border-white/[0.14] bg-white/[0.028] hover:border-white/[0.24] hover:bg-white/[0.04]"
      )}
    >
      <div className="mx-auto grid size-12 place-items-center rounded-lg border border-mint-300/24 bg-mint-300/[0.1] text-mint-200 shadow-lg shadow-black/20">
        <FileArrowUp size={22} />
      </div>
      <h3 className="mt-4 text-base font-semibold text-[#2b1c07]">Drop a CSV or JSON configuration</h3>
      <p className="mx-auto mt-2 max-w-md text-xs leading-5 text-[#7b5817]">Files are parsed in the main process. Proxy passwords stay masked in this preview.</p>
      <Button className="mt-5" variant="secondary" onClick={() => void chooseConfig()}>
        Choose file
      </Button>
    </div>
  );
}
