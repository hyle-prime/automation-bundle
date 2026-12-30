import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { ImageSquare } from "@phosphor-icons/react/ImageSquare";
import { useAppStore } from "../store/appStore.js";
import { Button } from "./ui.js";

export function ScreenshotViewer() {
  const screenshots = useAppStore((state) => state.screenshots);
  const selected = useAppStore((state) => state.selectedScreenshot);
  const data = useAppStore((state) => state.screenshotData);
  const preview = useAppStore((state) => state.previewScreenshot);

  return (
    <div className="panel overflow-hidden">
      <div className="flex items-center justify-between border-b border-white/[0.07] bg-white/[0.02] px-4 py-3">
        <div className="flex items-center gap-2 text-xs font-semibold text-[#efe2c2]">
          <ImageSquare size={16} className="text-mint-300" />
          Error screenshots
        </div>
        <span className="text-tabular text-[11px] text-[#8b7d63]">{screenshots.length}</span>
      </div>
      <div className="grid min-h-[260px] grid-cols-[150px_minmax(0,1fr)]">
        <div className="border-r border-white/[0.06] bg-white/[0.012] p-2">
          {screenshots.map((path) => (
            <button
              key={path}
              type="button"
              onClick={() => void preview(path)}
              className="focus-ring mb-1 block w-full truncate rounded-lg px-2.5 py-2 text-left text-[11px] text-[#a99976] hover:bg-white/[0.06] hover:text-white"
              title={path}
            >
              {path.split(/[\\/]/).at(-1)}
            </button>
          ))}
          {!screenshots.length && <div className="px-2 py-4 text-[11px] leading-5 text-[#8b7d63]">Screenshots captured by failed actions will appear here.</div>}
        </div>
        <div className="grid place-items-center bg-[#080503]/72 p-3">
          {data ? (
            <div className="w-full">
              <img src={data} alt="Automation error screenshot" className="max-h-[360px] w-full rounded-lg object-contain" />
              {selected && (
                <Button className="mt-3 w-full" variant="secondary" onClick={() => void window.gologin.openScreenshot(selected, "external")}>
                  <ArrowSquareOut size={15} />
                  Open original
                </Button>
              )}
            </div>
          ) : (
            <ImageSquare size={30} className="text-[#7a570f]" />
          )}
        </div>
      </div>
    </div>
  );
}
