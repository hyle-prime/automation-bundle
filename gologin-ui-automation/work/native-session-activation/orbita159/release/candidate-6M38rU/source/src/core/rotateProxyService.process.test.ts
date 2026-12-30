import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { saveExistingProfileSettings } from "../gologin/advancedSettings.js";
import { AutomationConfigSchema } from "../config/schema.js";

// Execute the service with a closed module map. No session or provider can be opened.
const compiled = ts.transpileModule(readFileSync("src/core/rotateProxyService.ts", "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;

const id = "a".repeat(24);
for (const [scenario, expected] of [
  ["normal", ["stop", "edit", "save"]],
  ["missing verifier", []], ["missing absence", []], ["pid reused", []], ["cancel", []],
  ["slow exit", ["stop"]], ["wrong route", ["stop"]], ["owner changed", ["stop"]],
  ["new browser", ["stop", "edit"]], ["late cancellation", ["stop", "edit"]],
  ["lost ack", ["stop", "edit", "save"]], ["restart after save", ["stop", "edit", "save"]],
  ["already stopped", ["edit", "save"]]
] as const) {
  test("Auto Create process fence on settings update: " + scenario, async () => {
    let running = scenario !== "already stopped";
    let owned = true;
    const events: string[] = [];
    const button = {
      last: () => button, isVisible: async () => true, waitFor: async () => {},
      isEnabled: async () => {
        if (scenario === "new browser") running = true;
        if (scenario === "late cancellation") owned = false;
        return true;
      },
      click: async () => {
        events.push("save");
        if (scenario === "restart after save") running = true;
        if (scenario === "lost ack") throw new Error("ack lost");
      }
    };
    const page = {
      getByRole: () => button, waitForURL: async () => {},
      url: () => "https://example.invalid/#/update/" + (scenario === "wrong route" ? "b".repeat(24) : id)
    };
    const modules: Record<string, unknown> = {
      "../config/schema.js": { AutomationConfigSchema },
      "./session.js": { sessionManager: { get: async () => ({ page }) } },
      "../gologin/profileRuntime.js": {
        readVerifiedProfileIdentity: async () => ({ profileId: id, status: events.length || !running ? "stopped" : "running" }),
        stopOwnedVerifiedProfile: async (_: unknown, target: { identity: { profileId: string } }, _op: string,
          _ms: number, fence: () => boolean, verify?: () => Promise<boolean>) => {
          if ((verify && !await verify()) || !fence()) throw new Error("refused");
          assert.equal(target.identity.profileId, id);
          events.push("stop");
          running = scenario === "slow exit";
          return "stopped";
        }
      },
      "../gologin/advancedSettings.js": { saveExistingProfileSettings, openExistingProfileSettings: async () => true },
      "../gologin/proxySettings.js": { configureProfileProxy: async () => { events.push("edit"); } }
    };
    const service: Record<string, (...args: unknown[]) => Promise<{status: string}>> = {};
    new Function("exports", "require", compiled)(service, (name: string) => modules[name] ?? {});
    const result = service.replaceAutoCreateProfileProxy({timeoutMs: 1000}, {
      profileName: "synthetic", profileId: id, operationId: "op", protocol: "http", country: "TH",
      proxy: { host: "192.0.2.1", port: 5000 }, shouldMutate: () => owned,
      verifyProcess: scenario === "missing verifier" ? undefined : async () => {
        if (scenario === "cancel") owned = false;
        return scenario !== "pid reused";
      },
      verifyAbsent: scenario === "missing absence" ? undefined : async () => {
        if (scenario === "owner changed") owned = false;
        return !running;
      }
    }, {});
    if (scenario === "normal" || scenario === "already stopped") assert.equal((await result).status, "stopped");
    else await assert.rejects(result);
    assert.deepEqual(events, expected);
  });
}
