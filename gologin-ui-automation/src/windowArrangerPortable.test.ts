import assert from "node:assert/strict";
import { test } from "node:test";
import { join, resolve } from "node:path";
import { resolveWindowArrangerDir } from "./core/windowArrangerService.js";

test("window arranger defaults to the sibling Uzebekistan module", () => {
  const projectRoot = resolve("C:\\Portability Test", "Automation Bundle", "gologin-ui-automation");
  assert.equal(
    resolveWindowArrangerDir(projectRoot),
    resolve(projectRoot, "..", "Uzebekistan", "window-arranger")
  );
});

test("window arranger override resolves from the bundle root", () => {
  const projectRoot = resolve("C:\\Portability Test", "Automation Bundle", "gologin-ui-automation");
  assert.equal(
    resolveWindowArrangerDir(projectRoot, join("custom", "arranger")),
    resolve(projectRoot, "..", "custom", "arranger")
  );
});
