import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AutoCreateMetrics } from "./pages/AutoCreate.js";

test("original queue remains visible after input clears and unavailable values are explicit", () => {
  const render = (active: boolean, count: number | null, reached?: number) => renderToStaticMarkup(
    createElement(AutoCreateMetrics, { active, count, inputCount: active ? 0 : 18,
      progress: reached == null ? undefined : { reached, total: 40, bySlot: {} } }));
  assert.match(render(true, 1234, 11), /1\.234/);
  assert.match(render(true, 9, 11), /11<\/span>.*\/ 40.*style="width:27.5%"/);
  assert.match(render(false, 0, 11), /0<\/span>.*\/ 18/);
  assert.match(render(true, null), /Không đọc được tệp.*Không có hàng đợi gốc/);
});

test("queue percentage reports position independently of the success file", () => {
  const render = (reached: number, total: number) => renderToStaticMarkup(
    createElement(AutoCreateMetrics, { active: true, count: 0, inputCount: 0,
      progress: { reached, total, bySlot: {} } }));
  assert.match(render(11, 40), /aria-valuenow="27.5"/);
  assert.match(render(0, 0), /aria-valuenow="0"/);
  assert.match(render(8, 8), /aria-valuenow="100"/);
  assert.doesNotMatch(render(0, 0), /NaN|Infinity/);
});

test("large figures expose a dialog trigger and a progress bar even for empty or unknown lists", () => {
  const render = (count: number | null, total: number, reached: number) => renderToStaticMarkup(
    createElement(AutoCreateMetrics, { active: true, count, inputCount: 0, onView() {},
      progress: { reached, total, bySlot: {} } }));
  const large = render(123456, 987654, 123456);
  assert.match(large, /ac-success" data-size="wide".*123\.456.*aria-haspopup="dialog".*Xem danh sách/);
  assert.match(large, /ac-position" data-size="wide".*123\.456.*987\.654/);
  assert.match(render(null, 0, 0), /Không đọc được tệp.*Xem danh sách.*Chưa nhập danh sách.*aria-valuenow="0"/);
  assert.match(render(0, 40, 40), /style="width:100%"/);
});

test("the list position stays distinct from the saved count and an unknown queue has no numeric value", () => {
  const render = (known: boolean) => renderToStaticMarkup(createElement(AutoCreateMetrics, {
    active: true, count: 52, inputCount: 0, progress: known ? { reached: 9, total: 36, bySlot: {} } : undefined
  }));
  assert.match(render(true), /52<\/span>.*Tài khoản đã lưu.*9<\/span>.*\/ 36.*25%.*role="progressbar".*aria-valuenow="25".*width:25%/);
  assert.match(render(false), /Không có hàng đợi gốc.*role="progressbar"/);
  assert.doesNotMatch(render(false), /aria-valuenow|NaN|Infinity/);
});
