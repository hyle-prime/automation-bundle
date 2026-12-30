import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AutoCreatePendingCounts } from "./pages/AutoCreate.js";

const render = (closedNoiReviewCount?: number, pendingNoiWorkflowCount?: number) =>
  renderToStaticMarkup(createElement(AutoCreatePendingCounts, { closedNoiReviewCount, pendingNoiWorkflowCount }));

test("old snapshots and zero counts do not display pending work", () => {
  assert.equal(render(), "");
  assert.equal(render(0, 0), "");
});

test("closed reviews and detached results are separate from slot occupancy", () => {
  const html = render(1, 64);
  assert.match(html, /Closed profiles awaiting review: 1/);
  assert.match(html, /Detached workflows awaiting results: 64/);
  assert.doesNotMatch(html, /button|active|empty/);
  assert.doesNotMatch(render(0, 2), /Closed profiles/);
  assert.doesNotMatch(render(3, 0), /Detached workflows/);
});