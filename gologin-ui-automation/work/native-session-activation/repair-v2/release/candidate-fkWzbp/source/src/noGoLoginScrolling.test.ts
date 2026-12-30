import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

const AUTOMATIC_SCROLL_MUTATION = /\bscrollTop\s*(?:=|\+=|-=)|\.scrollIntoView(?:IfNeeded)?\s*\(|\.scrollTo\s*\(|\.scrollBy\s*\(|mouse\.wheel\s*\(/;

test("GoLogin automation scroll is confined to the exact observed-footer recovery", async () => {
  const repository = process.cwd();
  const goLoginDirectory = join(repository, "src", "gologin");
  const sourceFiles = (await readdir(goLoginDirectory))
    .filter((file) => file.endsWith(".ts"))
    .map((file) => join(goLoginDirectory, file));
  sourceFiles.push(join(repository, "scripts", "debug-open-settings.ts"));

  const violations: string[] = [];
  for (const file of sourceFiles) {
    let source = await readFile(file, "utf8");
    if (file === join(goLoginDirectory, "profileRuntime.ts")) {
      const start = source.indexOf("export function uncoverRunFromObservedFooter(");
      const end = source.indexOf("export async function requestProfileStart(", start);
      assert.ok(start >= 0 && end > start);
      const allowed = source.slice(start, end);
      assert.equal((allowed.match(/container\.scrollTop = before \+ distance;/g) ?? []).length, 1);
      assert.doesNotMatch(allowed.replace("container.scrollTop = before + distance;", ""), AUTOMATIC_SCROLL_MUTATION);
      assert.doesNotMatch(allowed, /scrollLeft|scrollIntoView|document\.(?:body|documentElement)\.scroll/);
      assert.match(allowed, /expected\.profileId/);
      assert.match(allowed, /\.e14xlxkr4/);
      source = source.slice(0, start) + source.slice(end);
    }
    if (AUTOMATIC_SCROLL_MUTATION.test(source)) violations.push(file);
  }

  assert.deepEqual(violations, []);
});

test("exact profile search never clicks an arbitrary fixed coordinate or profile-name text", async () => {
  const source = await readFile(join(process.cwd(), "src", "gologin", "selectors.ts"), "utf8");
  const start = source.indexOf("export async function applyExactProfileNameFilter");
  const end = source.indexOf("async function visibleExactRows", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const body = source.slice(start, end);
  assert.doesNotMatch(body, /\.click\s*\(|page\.mouse\.click|rect\.left\s*[<>]\s*\d+|getByText\(profileName/);
  assert.doesNotMatch(body, /getByPlaceholder\("Search\.\.\."\)\.first\(\)/);
  assert.match(body, /visibleProfileSearchInput/);
  assert.doesNotMatch(body, /aria-label\*="search"|chooseProfileSearchIcon|locator\("svg"\)/);
});
