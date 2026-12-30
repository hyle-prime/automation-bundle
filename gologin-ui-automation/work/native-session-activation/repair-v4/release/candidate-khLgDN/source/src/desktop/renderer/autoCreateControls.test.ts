import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AutoCreateControls, AutoCreateReviews } from "./pages/AutoCreate.js";
import { autoCreateCapabilities, resumeMessage } from "../../core/autoCreateCapabilities.js";
import type { AutoCreateSnapshot } from "../../core/autoCreateTypes.js";

const base = { mode: "paused", stopRequested: false, pauseRequested: false, retainedNoiOwners: false, needsNoiTransport: false,
  noiTransportAvailable: true, hasAccounts: true, pendingTasks: false, reconciliationRequired: false } as const;
const render = (capabilities: ReturnType<typeof autoCreateCapabilities>, mode: "paused" | "running" = "paused", busy = false) =>
  renderToStaticMarkup(createElement(AutoCreateControls, {
    snapshot: { mode, capabilities } as AutoCreateSnapshot, busy, accountCount: 1, execute() {}
  }));
const buttons = (html: string) => [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)]
  .map(match => ({ disabled: /(?:^|\s)disabled(?:\s|=|$)/.test(match[1]), text: match[2].replace(/<[^>]*>/g, "") }));

test("rendered Resume availability agrees with core for every blocking condition", () => {
  for (const blocked of [{ stopRequested: true }, { retainedNoiOwners: true }, { hasAccounts: false },
    { pendingTasks: true }, { reconciliationRequired: true }, { pauseRequested: true },
    { needsNoiTransport: true, noiTransportAvailable: false }]) {
    const caps = autoCreateCapabilities({ ...base, ...blocked });
    const controls = buttons(render(caps));
    assert.equal(controls.find(x => x.text === "Resume")?.disabled, true);
    assert.equal(controls.find(x => x.text === "Stop")?.disabled, false);
    assert.ok(resumeMessage(caps));
  }
  assert.equal(buttons(render(autoCreateCapabilities(base))).find(x => x.text === "Resume")?.disabled, false);
});

test("rendered Pause follows core and in-flight controls are disabled", () => {
  const caps = autoCreateCapabilities({ ...base, mode: "running" });
  assert.equal(buttons(render(caps, "running")).find(x => x.text === "Pause")?.disabled, false);
  const pending = buttons(render(caps, "running", true));
  assert.equal(pending.find(x => x.text === "Pause")?.disabled, true);
  assert.equal(pending.find(x => x.text === "Stop")?.disabled, false);
  assert.ok(buttons(renderToStaticMarkup(createElement(AutoCreateControls, {
    snapshot: { mode: "running", capabilities: caps } as AutoCreateSnapshot,
    busy: true, stopping: true, accountCount: 1, execute() {}
  }))).every(x => x.disabled));
  assert.ok(buttons(renderToStaticMarkup(createElement(AutoCreateControls, {
    snapshot: null, busy: false, accountCount: 1, execute() {}
  }))).every(x => x.disabled));
});

test("review table identifies closed profiles and the post-TOTP reason without credentials", () => {
  const html = renderToStaticMarkup(createElement(AutoCreateReviews, { records: [
    { profileIdSuffix: "abcdef123456", reason: "email_verification_after_totp", closeStatus: "confirmed_at_review", closedAt: "2026-01-01T00:00:00.000Z" },
    { profileIdSuffix: "fedcba654321", reason: "email_verification_after_totp", closeStatus: "confirmed_at_review", closedAt: "2026-01-02T00:00:00.000Z" }
  ] }));
  assert.match(html, /abcdef123456/);
  assert.match(html, /fedcba654321/);
  assert.match(html, /Email verification after 2FA/);
  assert.match(html, /Closed, confirmed at review/);
  assert.doesNotMatch(html, /password|totpSecret|accountReviewDigest/i);
  assert.equal(renderToStaticMarkup(createElement(AutoCreateReviews, { records: [] })), "");
});

test("detached owner warning identifies the prior slot and elapsed time safely", async () => {
  const { AutoCreateAdmissionHold } = await import("./pages/AutoCreate.js");
  const renderHold = (reason: NonNullable<AutoCreateSnapshot["admissionHold"]>["reason"]) =>
    renderToStaticMarkup(createElement(AutoCreateAdmissionHold, { hold: {slot:6, reason, blockedForSeconds:1216} }));
  assert.equal(renderToStaticMarkup(createElement(AutoCreateAdmissionHold, {})),"");
  assert.match(renderHold("IDENTITY_CONFLICT"),/6/);
  assert.match(renderHold("IDENTITY_CONFLICT"),/20:16/);
  assert.match(renderHold("IDENTITY_CONFLICT"),/IDENTITY_CONFLICT/);
  assert.match(renderHold("NATIVE_UNCONFIRMED"),/Native/);
  assert.doesNotMatch(renderHold("private-value" as never),/private-value/);
});
