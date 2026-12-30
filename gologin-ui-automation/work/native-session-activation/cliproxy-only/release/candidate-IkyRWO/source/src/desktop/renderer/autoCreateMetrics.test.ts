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
  assert.match(render(true, 9, 11), /11<\/span>.*\/ 40.*width:27.5%/);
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
