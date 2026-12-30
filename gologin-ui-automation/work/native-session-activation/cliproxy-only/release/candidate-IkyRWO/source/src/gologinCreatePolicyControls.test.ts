import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "playwright";
import type { Logger } from "./utils/logger.js";
import { applyAdvancedFields } from "./gologin/advancedSettings.js";
import {
  applyAdvancedPolicyControls, enforceRequiredControl, findVirtualizedSelectOption, orbitaOptionLabel, radioValue,
  readInputControl, readSwitchControl, RequiredProfileCreationFieldError,
  setInputControl, setSwitchControl, uniqueVisibleControl, verifyAdvancedPolicyControls, verifyProfileOperatingSystem, verifySettingsIdentity
} from "./gologin/profilePolicyControls.js";

const logger = { write: async () => undefined } as unknown as Logger;

function switchFixture(initial: string | null, acceptChanges = true) {
  let state = initial;
  let clicks = 0;
  const locator = {
    getAttribute: async () => state, isEnabled: async () => true,
    isVisible: async () => true, evaluate: async () => undefined,
    click: async () => { clicks++; if (acceptChanges) state = state === "true" ? "false" : "true"; }
  } as unknown as Locator;
  return { locator, clicks: () => clicks, set: (value: string | null) => { state = value; } };
}

function collection(items: Locator[]): Locator {
  return { count: async () => items.length, nth: (index: number) => items[index] } as unknown as Locator;
}

test("switch setters leave already matching values untouched and repeated apply is idempotent", async () => {
  const fixture = switchFixture("true");
  assert.equal(await setSwitchControl(fixture.locator, true), "success");
  assert.equal(fixture.clicks(), 0);
  assert.equal(await setSwitchControl(fixture.locator, false), "success");
  assert.equal(await setSwitchControl(fixture.locator, false), "success");
  assert.equal(fixture.clicks(), 1);
});

test("a click that did not update switch state is a mismatch, not success", async () => {
  const fixture = switchFixture("true", false);
  assert.equal(await setSwitchControl(fixture.locator, false), "failed");
  assert.equal(fixture.clicks(), 1);
});

test("unreadable/missing switch state never causes an optimistic toggle", async () => {
  const fixture = switchFixture(null);
  assert.equal(await setSwitchControl(fixture.locator, true), "unknown");
  assert.equal(await readSwitchControl(null), null);
  assert.equal(fixture.clicks(), 0);
});

test("visible-control resolution rejects ambiguity and tolerates hidden duplicate", async () => {
  const first = switchFixture("true").locator;
  const second = switchFixture("true").locator;
  const hidden = { isVisible: async () => false } as unknown as Locator;
  assert.equal(await uniqueVisibleControl(collection([first, second])), null);
  assert.equal(await uniqueVisibleControl(collection([hidden, first])), first);
});

test("explicit empty input clears stored DNS/arguments and reads back empty", async () => {
  let value = "inherited setting";
  let fills = 0;
  const locator = {
    isEnabled: async () => true, inputValue: async () => value,
    fill: async (next: string) => { value = next; fills++; }, press: async () => undefined
  } as unknown as Locator;
  assert.equal(await setInputControl(locator, ""), "success");
  assert.equal(await readInputControl(locator, ""), "success");
  assert.equal(await setInputControl(locator, ""), "success");
  assert.equal(fills, 1);
  value = "unexpected inherited value";
  assert.equal(await readInputControl(locator, ""), "failed");
});

test("missing required control and mismatched required value fail batch before Create", () => {
  for (const status of ["unknown", "failed"] as const) {
    assert.throws(() => enforceRequiredControl("setting", status), (error) => {
      assert.ok(error instanceof RequiredProfileCreationFieldError);
      assert.equal(error.batchFatal, true);
      assert.equal(error.code, status === "failed" ? "PROFILE_CREATION_REQUIRED_FIELD_MISMATCH" : "PROFILE_CREATION_REQUIRED_FIELD_UNAVAILABLE");
      return true;
    });
  }
});

test("WebGL real maps to observed off value while WebRTC real is rejected", async () => {
  assert.equal(radioValue("webglMetadata", "real"), "off");
  assert.equal(radioValue("webrtc", "based-on-ip"), "true");
  assert.equal(radioValue("webrtc", "off"), "false");
  assert.throws(() => radioValue("webrtc", "real"), RequiredProfileCreationFieldError);
  await assert.rejects(applyAdvancedFields({} as Page, "canary", { webrtc: "real" }, logger, true), RequiredProfileCreationFieldError);
});

test("explicit unsupported IndexedDB is rejected before any browser action", async () => {
  await assert.rejects(applyAdvancedPolicyControls({} as Page, "canary", { indexedDb: true }, logger, true), RequiredProfileCreationFieldError);
  assert.deepEqual(await verifyAdvancedPolicyControls({} as Page, { indexedDb: true }), ["unknown"]);
});

test("IP language preserves disabled generated value rather than attempting English assignment", async () => {
  const toggle = switchFixture("true");
  const section = { locator: () => collection([toggle.locator]) } as unknown as Locator;
  const label = { isVisible: async () => true, locator: () => section } as unknown as Locator;
  let inputQueries = 0;
  const page = {
    getByText: () => collection([label]),
    getByPlaceholder: () => { inputQueries++; throw new Error("IP-derived language input is disabled"); }
  } as unknown as Page;
  const config = { languageBasedOnIp: true, language: "en-US,en" };
  await applyAdvancedPolicyControls(page, "canary", config, logger, true);
  assert.deepEqual(await verifyAdvancedPolicyControls(page, config), ["success"]);
  assert.equal(inputQueries, 0);
  assert.equal(toggle.clicks(), 0);
});

function virtualOptionsFixture(targetAt: number | null, stall = false) {
  let position = 2;
  const keys: string[] = [];
  const exactOption = { isVisible: async () => true } as unknown as Locator;
  const matching = {
    count: async () => targetAt !== null && position >= targetAt ? 1 : 0,
    nth: () => exactOption
  } as unknown as Locator;
  const active = { isVisible: async () => true, getAttribute: async () => `option-${position}` } as unknown as Locator;
  const combobox = {
    evaluate: async () => undefined,
    press: async (key: string) => {
      keys.push(key);
      position = key === "Home" ? 0 : stall ? position : Math.min(5, position + 1);
    }
  } as unknown as Locator;
  const dropdown = {
    locator: (selector: string) => selector === ".ant-select-item-option-active"
      ? collection([active])
      : { filter: () => matching }
  } as unknown as Locator;
  return { dropdown, combobox, exactOption, keys };
}

test("virtualized select keyboard navigation finds exact mounted option without scrolling", async () => {
  const fixture = virtualOptionsFixture(3);
  assert.equal(await findVirtualizedSelectOption(fixture.dropdown, "1920x1080", fixture.combobox), fixture.exactOption);
  assert.deepEqual(fixture.keys, ["Home", "ArrowDown", "ArrowDown", "ArrowDown"]);
});

test("missing virtualized option stops at boundary instead of substituting closest value", async () => {
  const fixture = virtualOptionsFixture(null);
  assert.equal(await findVirtualizedSelectOption(fixture.dropdown, "not available", fixture.combobox), null);
  assert.ok(fixture.keys.length < 10);
});

test("stalled virtualized keyboard navigation terminates boundedly", async () => {
  const fixture = virtualOptionsFixture(null, true);
  assert.equal(await findVirtualizedSelectOption(fixture.dropdown, "1920x1080", fixture.combobox), null);
  assert.deepEqual(fixture.keys, ["Home", "ArrowDown", "ArrowDown"]);
});

test("saved OS readback waits for Overview rendering before reading checked state", async () => {
  let rendered = false;
  const tab = {
    isVisible: async () => true, getAttribute: async () => "true",
    evaluate: async () => { rendered = true; }
  } as unknown as Locator;
  const radio = { isChecked: async () => rendered, count: async () => 1, evaluate: async () => undefined } as unknown as Locator;
  const wrapper = { isVisible: async () => true, locator: () => radio } as unknown as Locator;
  const page = {
    getByRole: () => collection([tab]), waitForFunction: async () => undefined,
    locator: () => ({ filter: () => collection([wrapper]) })
  } as unknown as Page;
  assert.equal(await verifyProfileOperatingSystem(page, "Windows 11"), "success");
  assert.equal(rendered, true);
});

for (const hydratedMatch of [true, false]) {
  test(`saved OS readback waits for model hydration and classifies ${hydratedMatch ? "match" : "actual mismatch"}`, async () => {
    let checked = false;
    let polls = 0;
    const tab = { isVisible: async () => true, getAttribute: async () => "true", evaluate: async () => undefined } as unknown as Locator;
    const radio = {
      count: async () => 1, isChecked: async () => checked,
      evaluate: async () => { polls++; checked = hydratedMatch; }
    } as unknown as Locator;
    const wrapper = { isVisible: async () => true, locator: () => radio } as unknown as Locator;
    const page = {
      getByRole: () => collection([tab]), waitForFunction: async () => undefined,
      locator: () => ({ filter: () => collection([wrapper]) })
    } as unknown as Page;
    assert.equal(await verifyProfileOperatingSystem(page, "Windows 11"), hydratedMatch ? "success" : "failed");
    assert.equal(polls, 1);
  });
}

for (const condition of ["hydrated", "wrongName", "wrongRoute", "missing"] as const) {
  test(`saved settings identity readiness handles ${condition}`, async () => {
    let value = "profile 2";
    let probes = 0;
    const input = {
      isVisible: async () => true, inputValue: async () => value,
      evaluate: async () => { probes++; if (condition === "hydrated") value = "expected-profile"; }
    } as unknown as Locator;
    const inputSection = { locator: () => collection([input]) } as unknown as Locator;
    const label = { isVisible: async () => true, locator: () => inputSection } as unknown as Locator;
    const page = {
      url: () => `http://localhost/#/update/${condition === "wrongRoute" ? "other-id" : "expected-id"}`,
      getByText: (text: string) => {
        assert.equal(text, "Browser Profile Name");
        return collection(condition === "missing" ? [] : [label]);
      },
      getByPlaceholder: () => { throw new Error("Saved edit name input has no placeholder"); }
    } as unknown as Page;
    assert.equal(await verifySettingsIdentity(page, "expected-profile", "expected-id"), condition === "hydrated" ? "success" : "unknown");
    assert.equal(probes, condition === "wrongRoute" || condition === "missing" ? 0 : 1);
  });
}

test("saved OS with missing exact radio stays unknown without clicking", async () => {
  const tab = { isVisible: async () => true, getAttribute: async () => "true", evaluate: async () => undefined } as unknown as Locator;
  const page = {
    getByRole: () => collection([tab]), waitForFunction: async () => undefined,
    locator: () => ({ filter: () => collection([]) })
  } as unknown as Page;
  assert.equal(await verifyProfileOperatingSystem(page, "Windows 11"), "unknown");
});

test("explicit Orbita major uses observed Chrome N option label without choosing latest", () => {
  assert.equal(orbitaOptionLabel("152"), "Chrome 152");
  assert.equal(orbitaOptionLabel("Chrome 152"), "Chrome 152");
  assert.equal(orbitaOptionLabel(" 131 "), "Chrome 131");
  assert.equal(orbitaOptionLabel(undefined), undefined);
  assert.equal(orbitaOptionLabel("152.0.7977.82"), "152.0.7977.82");
});

for (const os of ["Windows", "Windows 10", "Windows 11"] as const) {
  test(`saved OS label readback handles ${os} without creation-only labels`, async () => {
    const savedLabel = os === "Windows 11" ? "Windows 11" : "Windows";
    const savedValue = os === "Windows 11" ? "win11" : "win";
    const tab = { isVisible: async () => true, getAttribute: async () => "true", evaluate: async () => undefined } as unknown as Locator;
    const radio = { count: async () => 1, isChecked: async () => true, evaluate: async () => undefined } as unknown as Locator;
    const wrapper = {
      isVisible: async () => true,
      locator: (selector: string) => { assert.equal(selector, `input[type="radio"][value="${savedValue}"]`); return radio; }
    } as unknown as Locator;
    const page = {
      getByRole: () => collection([tab]), waitForFunction: async () => undefined,
      locator: () => ({ filter: ({ hasText }: { hasText: RegExp }) => {
        assert.equal(hasText.test(savedLabel), true);
        assert.equal(hasText.test("Windows 10"), false);
        return collection([wrapper]);
      } })
    } as unknown as Page;
    assert.equal(await verifyProfileOperatingSystem(page, os), "success");
  });
}
