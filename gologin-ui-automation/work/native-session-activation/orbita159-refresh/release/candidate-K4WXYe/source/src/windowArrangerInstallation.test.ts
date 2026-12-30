import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { scanWindowProfiles } from "./core/windowArrangerService.js";

const installation = process.env.WINDOW_ARRANGER_DIR ?? "C:\\New_folder\\Code\\python\\Uzebekistan\\window-arranger";
test("Windows arranger installation contains the runtime script and launcher", { skip: process.platform !== "win32" }, () => {
  for (const file of ["arrange-orbita-gui.ps1", "Open Window Arranger.vbs"]) {
    assert.ok(existsSync(join(installation, file)), `Missing runtime dependency ${file}`);
  }
});
test("installed arranger supports framed scan without moving any windows", { skip: process.platform !== "win32", timeout: 45000 }, async () => {
  const scan = await scanWindowProfiles({ keyword: "__arranger_installation_probe_no_match__", timeoutMs: 40000 });
  assert.equal(scan.ok, true);
  assert.equal(scan.mode, "Scan");
  assert.equal(scan.summary.movedCount, 0);
  assert.equal(scan.windows.length, 0);
  assert.ok(scan.monitors.length > 0);
  assert.ok(scan.monitors.every(m => m.workingArea.width > 0 && m.workingArea.height > 0));
});
