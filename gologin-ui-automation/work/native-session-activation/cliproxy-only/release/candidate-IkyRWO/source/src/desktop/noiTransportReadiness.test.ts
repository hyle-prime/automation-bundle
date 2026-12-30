import assert from "node:assert/strict";
import test from "node:test";
import { isNoiTransportReady } from "./noiTransportReadiness.js";
import { assertAutoCreateTransport } from "../core/autoCreateTransport.js";

test("UR-010 packaged admission follows broker startup and exit on every read", () => {
  let running = false;
  const broker = { isReady: () => running };
  const admit = () => assertAutoCreateTransport("noi", isNoiTransportReady(true, broker, undefined, true));
  assert.throws(admit, /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
  running = true;
  assert.doesNotThrow(admit);
  running = false;
  assert.throws(admit, /AC_START_NOI_TRANSPORT_UNAVAILABLE/);
});

test("UR-010 unavailable runtime cannot borrow readiness from the other mode", () => {
  const ready = { isReady: () => true };
  assert.equal(isNoiTransportReady(true, undefined, ready, true), false);
  assert.equal(isNoiTransportReady(false, ready, undefined, true), false);
  assert.equal(isNoiTransportReady(false, undefined, ready, true), true);
  for (const extension of [undefined, false]) {
    assert.equal(isNoiTransportReady(true, ready, undefined, extension), false);
    assert.equal(isNoiTransportReady(false, undefined, ready, extension), false);
  }
});
