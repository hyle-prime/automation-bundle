import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function source(path: string): Promise<string> {
  return readFile(new URL(`../${path}`, import.meta.url), "utf8");
}

test("AUD-REL-002: every path after stop is enclosed by restart compensation", async () => {
  const text = await source("src/core/rotateProxyService.ts");
  const afterStop = text.slice(text.indexOf("if (wasRunning)"));
  console.log("AUD-REL-002 static positions:", {
    stop: afterStop.indexOf("stopProfile("),
    save: afterStop.indexOf("saveExistingProfileSettings("),
    verificationReturn: afterStop.indexOf("return {"),
    restart: afterStop.indexOf("startProfile("),
    cache: afterStop.indexOf("recordProfileProxy("),
    finally: afterStop.indexOf("finally")
  });
  assert.match(afterStop, /finally\s*\{[\s\S]*startProfile\s*\(/, "Restart compensation must be in finally after the profile is stopped.");
});

test("AUD-REL-002: rotate operation accepts AbortSignal for compensation-aware cancellation", async () => {
  const text = await source("src/core/rotateProxyService.ts");
  const signature = text.slice(text.indexOf("export async function rotateProfileProxy"), text.indexOf("): Promise<RotateProxyResult>"));
  console.log("AUD-REL-002 rotate signature:", signature);
  assert.match(signature, /AbortSignal/, "Rotate must receive cancellation so abort can still run compensation.");
});

test("AUD-COR-002: missing advanced profile is recorded as incomplete", async () => {
  const text = await source("src/core/advancedEditService.ts");
  const missingBlock = text.slice(text.indexOf("if (!(await openExistingProfileSettings"), text.indexOf("if (!(await openAdvancedTab"));
  console.log("AUD-COR-002 advanced missing block:", missingBlock);
  assert.match(missingBlock, /incomplete\.push\s*\(/);
});

test("AUD-COR-002: bulk edit refuses a selected subset", async () => {
  const text = await source("src/gologin/bulkActions.ts");
  const selectionBlock = text.slice(text.indexOf("const selected = await selectProfiles"), text.indexOf("try {", text.indexOf("const selected = await selectProfiles")));
  console.log("AUD-COR-002 bulk selection block:", selectionBlock);
  assert.match(selectionBlock, /selected\.length\s*!==|missing/, "Bulk edit must compare selected targets with all requested unique targets.");
});

test("AUD-CON-001: Electron enforces a single desktop instance", async () => {
  const text = await source("src/desktop/main.ts");
  assert.match(text, /app\.requestSingleInstanceLock\s*\(/);
});

test("AUD-CON-001: every SessionManager.page consumer uses one shared coordinator", async () => {
  const paths = [
    "src/core/advancedEditService.ts",
    "src/core/bulkActionService.ts",
    "src/core/defaultSettingsService.ts",
    "src/core/discoveryService.ts",
    "src/core/extensionCleanupService.ts",
    "src/core/profileCreationService.ts",
    "src/core/quickCreateService.ts",
    "src/core/rotateProxyService.ts",
    "src/core/runningProfilesService.ts"
  ];
  const uncovered: string[] = [];
  for (const path of paths) {
    const text = await source(path);
    if (text.includes("sessionManager.get(") && !text.includes("automationCoordinator")) uncovered.push(path);
  }
  console.log("AUD-CON-001 uncovered SessionManager consumers:", uncovered);
  assert.deepEqual(uncovered, []);
});

test("AUD-CON-001: CLI participates in the same cross-process automation lease", async () => {
  const text = await source("src/cli/cli.ts");
  assert.match(text, /automationLease|crossProcessLock|namedMutex/, "CLI must share a lock with Electron, not only its own JobRunner.");
});
