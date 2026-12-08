import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium, type Browser, type Page } from "playwright";

const samplesPerCase = Math.max(3, Number(process.env.GLA_LOGIN_BENCH_SAMPLES) || 3);
const baselinePath = resolve("artifacts/login-speed-baseline-content.js");
const currentPath = resolve("extensions/chatgpt-login-helper/content.js");
const outputPath = resolve(process.env.GLA_LOGIN_BENCH_OUTPUT || "artifacts/login-speed-benchmark.json");
const values = {
  email: "fixture@example.invalid",
  password: "dummy-password-only",
  totp: "000000"
};

type Mode = "dom" | "browser";
type Version = "baseline" | "current";
type Sample = {
  version: Version;
  mode: Mode;
  sample: number;
  elapsedMs: number;
  values: typeof values;
  submitCount: number;
};

function between(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0, `Missing source marker: ${start}`);
  assert.ok(to > from, `Missing source marker after ${start}: ${end}`);
  return source.slice(from, to);
}

function median(input: number[]) {
  const sorted = [...input].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function summary(input: number[]) {
  return {
    unit: "ms",
    count: input.length,
    min: Math.min(...input),
    median: median(input),
    max: Math.max(...input),
    samples: input
  };
}

function executable() {
  const cache = join(process.env.LOCALAPPDATA || tmpdir(), "ms-playwright");
  const choices = [
    process.env.GLA_CANARY_EXTENSION_CHROMIUM,
    process.env.GLA_CANARY_CHROMIUM,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    chromium.executablePath()
  ].filter((entry): entry is string => Boolean(entry));
  const chosen = choices.find(existsSync);
  assert.ok(chosen, `Installed Chromium/Edge required (Playwright cache: ${cache})`);
  return chosen;
}

function extracted(source: string) {
  const input = between(source, "  async function waitForCommittedInputValue", "  async function activateLoginPointer");
  const submit = [
    between(source, "  function submitForInput", "  function loginSubmitCandidates"),
    between(source, "  function loginSubmitCandidates", "  async function dispatchEnter"),
    between(source, "  async function prepareLoginSubmitControl", "  async function submitClaimedLoginStep")
  ].join("\n");
  const state = between(source, "  async function waitForState", "  async function performTrustedInput");
  const visible = between(source, "  async function waitForVisible", "  function claimButtonEnabled");
  const update = source.includes("  function waitForLoginUpdate")
    ? between(source, "  function waitForLoginUpdate", "  function storedRegistrationSuccessBannerDeadline")
    : "";
  return { input, submit, state, visible, update };
}

async function install(page: Page, source: string) {
  const code = extracted(source);
  await page.evaluate(({ code }) => {
    const prelude = `globalThis.__loginBench=(()=>{
      const TIMEOUTS = { pollMs: 500 };
      const MARKER_ID = "gla-benchmark-marker";
      let automationOwnershipLost = false;
      let activeConfig = { mode: "login" };
      const sleep = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
      const sleepRandomDelay = sleep;
      const hasDelay = value => Array.isArray(value) ? value.some(Number) : Number(value) > 0;
      const randomDelayMs = value => Array.isArray(value) ? Number(value[0]) || 0 : Number(value) || 0;
      const rendered = element => { const r=element?.getBoundingClientRect?.(); return !!(element?.isConnected && r?.width && r?.height); };
      const visible = rendered;
      const firstVisible = selectors => selectors.map(selector => document.querySelector(selector)).find(visible) || null;
      const firstRendered = selectors => selectors.map(selector => document.querySelector(selector)).find(rendered) || null;
      const buttonByText = (pattern, root=document) => [...root.querySelectorAll("button,[role=button]")].find(button => rendered(button) && pattern.test(button.textContent || "")) || null;
      const SELECTORS = { submit: ["button[type=submit]"] };
      const interactable = element => {
        if (!rendered(element) || element.disabled || element.getAttribute("aria-disabled") === "true" || element.closest("[inert]")) return false;
        const r=element.getBoundingClientRect(), hit=document.elementFromPoint(r.left+r.width/2, r.top+r.height/2);
        return hit === element || element.contains(hit);
      };
      let transportMode = "dom";
      const performTrustedInput = async (element, action, parameters={}) => {
        if (transportMode === "dom") return { ok:false, fallbackAllowed:true, inputDispatched:false };
        if (action === "fill") {
          const proto=element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, "value").set.call(element, String(parameters.value || ""));
          element.dispatchEvent(new Event("input", { bubbles:true }));
          element.dispatchEvent(new Event("change", { bubbles:true }));
        } else element.click();
        return { ok:true, fallbackAllowed:false, inputDispatched:true };
      };
      let fixtureState = "pending";
      const detectState = () => fixtureState;
      ${code.update}
      ${code.input}
      ${code.submit}
      ${code.state}
      ${code.visible}
      return {
        fillInput, activateElement, activateTrustedElement, prepareLoginSubmitControl, waitForState, waitForVisible,
        setMode: mode => { transportMode=mode; }, setWorkflow: mode => { activeConfig={mode}; },
        setState: value => { fixtureState=value; }
      };
    })();
    `;
    (0, eval)(prelude);
  }, { code });
}

async function resetFixture(page: Page) {
  await page.setContent(`<!doctype html><style>
    body{margin:0;padding:24px;font:16px sans-serif} form{display:grid;gap:8px;width:320px}
    input,button{box-sizing:border-box;width:300px;height:40px}.cover{position:fixed;inset:0;z-index:5}
  </style><form id="auth"><input id="email" type="email"><input id="password" type="password"><input id="totp" inputmode="numeric"><button id="submit" type="submit">Continue</button></form>
  <script>window.submitCount=0;document.querySelector('form').addEventListener('submit',event=>{event.preventDefault();window.submitCount++})</script>`);
}

async function workflowSample(page: Page, version: Version, mode: Mode, sample: number) {
  await resetFixture(page);
  const result = await page.evaluate(async ({ version, mode, values }) => {
    const api = (globalThis as any).__loginBench;
    api.setMode(mode);
    const started = performance.now();
    for (const [id, value] of Object.entries(values)) {
      const ok = await api.fillInput(document.querySelector(`#${id}`), value,
        version === "current" ? { fieldSettleDelayMs: 0 } : {});
      if (!ok) throw new Error(`fill failed: ${id}`);
    }
    const button = document.querySelector("#submit");
    const activated = mode === "dom"
      ? await api.activateElement(button, version === "current" ? { immediate: true } : {})
      : await api.activateTrustedElement(button, "activate", 0, { loginInteraction: true });
    if (!activated) throw new Error("activation failed");
    const elapsedMs = performance.now() - started;
    return {
      elapsedMs,
      values: Object.fromEntries(Object.keys(values).map(id => [id, (document.querySelector(`#${id}`) as HTMLInputElement).value])),
      submitCount: (window as unknown as { submitCount: number }).submitCount
    };
  }, { version, mode, values });
  assert.deepEqual(result.values, values);
  assert.equal(result.submitCount, 1);
  return { version, mode, sample, ...result } as Sample;
}

async function waitSample(page: Page, version: Version, workflow: "login" | "registration", kind: "state" | "visible") {
  await resetFixture(page);
  return page.evaluate(async ({ workflow, kind }) => {
    const api = (globalThis as any).__loginBench;
    api.setWorkflow(workflow); api.setState("pending");
    const started = performance.now();
    if (kind === "state") {
      setTimeout(() => { api.setState("ready"); document.body.dataset.ready="true"; }, 25);
      const result = await api.waitForState(["ready"], 900);
      if (result !== "ready") throw new Error(`state wait failed: ${String(result)}`);
    } else {
      document.querySelector("#email")?.remove();
      setTimeout(() => { const input=document.createElement("input");input.id="email";document.querySelector("form")?.prepend(input); }, 25);
      const result = await api.waitForVisible(["#email"], 900);
      if (!(result instanceof Element) || result.id !== "email") throw new Error("visible wait failed");
    }
    return performance.now() - started;
  }, { workflow, kind });
}

async function guardChecks(page: Page, version: Version) {
  await resetFixture(page);
  return page.evaluate(async ({ version }) => {
    const api = (globalThis as any).__loginBench;
    api.setMode("dom");
    const submit = document.querySelector("#submit") as HTMLButtonElement;
    submit.disabled = true;
    const disabledActivation = await api.activateElement(submit, version === "current" ? { immediate: true } : {});
    const disabledPreparation = await api.prepareLoginSubmitControl(document.querySelector("#email"), 80);
    submit.disabled = false;
    const cover=document.createElement("div");cover.className="cover";document.body.append(cover);
    const overlayActivation = await api.activateElement(submit, version === "current" ? { immediate: true } : {});
    const overlayPreparation = await api.prepareLoginSubmitControl(document.querySelector("#email"), 80);
    cover.remove();
    const stale=document.querySelector("#password") as HTMLInputElement;
    stale.addEventListener("input", () => setTimeout(() => { stale.value="react-restored"; }, 0), { once:true });
    const staleFill = await api.fillInput(stale, "dummy-password-only", { fieldSettleDelayMs:0 });
    const originalEmail=document.querySelector("#email") as HTMLInputElement;
    submit.disabled=true;
    setTimeout(() => {
      const replacement=originalEmail.cloneNode() as HTMLInputElement;
      originalEmail.replaceWith(replacement);
      submit.disabled=false;
    }, 10);
    const stalePreparation = await api.prepareLoginSubmitControl(originalEmail, 80);
    return {
      disabledActivationRefused: disabledActivation === false,
      disabledPreparationRefused: disabledPreparation == null,
      overlayActivationRefused: overlayActivation === false,
      overlayPreparationRefused: overlayPreparation == null,
      staleFieldWriteRefused: staleFill === false,
      stalePreparationRefused: stalePreparation == null,
      submitCount: (window as unknown as { submitCount: number }).submitCount
    };
  }, { version });
}

async function readinessSample(page: Page, version: Version) {
  await resetFixture(page);
  return page.evaluate(async ({ version }) => {
    const api = (globalThis as any).__loginBench;
    const submit=document.querySelector("#submit") as HTMLButtonElement;
    submit.disabled=true;
    setTimeout(() => { submit.disabled=false; }, 25);
    const started=performance.now();
    const prepared=await api.prepareLoginSubmitControl(document.querySelector("#email"), 200);
    return { version, elapsedMs:performance.now()-started, prepared:prepared === submit };
  }, { version });
}

async function main() {
  const [baseline, current] = await Promise.all([readFile(baselinePath, "utf8"), readFile(currentPath, "utf8")]);
  assert.notEqual(baseline, current, "Current helper must differ from the captured baseline");
  for (const value of Object.values(values)) assert.ok(!baseline.includes(value) && !current.includes(value), "Dummy benchmark values must not be embedded in production helper");
  const browserPath = executable();
  const browser: Browser = await chromium.launch({ executablePath: browserPath, headless: true });
  const workflow: Sample[] = [];
  const waits: Record<string, ReturnType<typeof summary>> = {};
  const guards: Record<Version, Awaited<ReturnType<typeof guardChecks>>> = {} as never;
  const readiness: { version: Version; elapsedMs: number; prepared: boolean }[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 640, height: 480 } });
    for (const [version, source] of [["baseline", baseline], ["current", current]] as const) {
      await install(page, source);
      for (const mode of ["dom", "browser"] as const) {
        for (let sample = 1; sample <= samplesPerCase; sample++) workflow.push(await workflowSample(page, version, mode, sample));
      }
      for (const workflowMode of ["login", "registration"] as const) {
        for (const kind of ["state", "visible"] as const) {
          const measured: number[] = [];
          for (let sample = 0; sample < samplesPerCase; sample++) measured.push(await waitSample(page, version, workflowMode, kind));
          waits[`${version}.${workflowMode}.${kind}`] = summary(measured);
        }
      }
      guards[version] = await guardChecks(page, version);
      for (let sample = 0; sample < samplesPerCase; sample++) readiness.push(await readinessSample(page, version));
    }
  } finally { await browser.close(); }

  const workflows = Object.fromEntries((["baseline", "current"] as const).flatMap(version =>
    (["dom", "browser"] as const).map(mode => {
      const chosen = workflow.filter(item => item.version === version && item.mode === mode).map(item => item.elapsedMs);
      return [`${version}.${mode}`, summary(chosen)];
    })));
  const improvements = Object.fromEntries((["dom", "browser"] as const).map(mode => {
    const before = workflows[`baseline.${mode}`].median;
    const after = workflows[`current.${mode}`].median;
    return [mode, { unit: "percent", medianReduction: ((before - after) / before) * 100, medianSavedMs: before - after }];
  }));
  assert.equal(workflow.every(item => item.submitCount === 1), true);
  assert.equal(workflow.every(item => JSON.stringify(item.values) === JSON.stringify(values)), true);
  assert.deepEqual(guards.current, {
    disabledActivationRefused: true, disabledPreparationRefused: true,
    overlayActivationRefused: true, overlayPreparationRefused: true,
    staleFieldWriteRefused: true, stalePreparationRefused: true, submitCount: 0
  });
  assert.equal(readiness.filter(item => item.version === "baseline").every(item => !item.prepared), true);
  assert.equal(readiness.filter(item => item.version === "current").every(item => item.prepared), true);
  const sourceEvidence = {
    baselineSha256: createHash("sha256").update(baseline).digest("hex"),
    currentSha256: createHash("sha256").update(current).digest("hex"),
    currentLoginZeroSettleCalls: [
      /fillInput\(emailInput,\s*emailAccount\.username,\s*\{\s*fieldSettleDelayMs:\s*0\s*\}\)/s,
      /fillInput\(passwordInput,\s*expectedPassword,\s*\{\s*fieldSettleDelayMs:\s*0\s*\}\)/s,
      /fillInput\(totpInput,\s*code,\s*\{\s*fieldSettleDelayMs:\s*0\s*\}\)/s
    ].map(pattern => pattern.test(current)),
    currentImmediateDomSubmit: /activateElement\(submit,\s*\{\s*immediate:\s*true\s*\}\)/s.test(current),
    baselineHasLoginUpdateObserver: baseline.includes("function waitForLoginUpdate"),
    currentHasLoginUpdateObserver: current.includes("function waitForLoginUpdate")
  };
  assert.deepEqual(sourceEvidence.currentLoginZeroSettleCalls, [true, true, true]);
  assert.equal(sourceEvidence.currentImmediateDomSubmit, true);
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    environment: { browserPath, browserVersion: await chromium.launch({ executablePath: browserPath, headless: true }).then(async b => { try { return b.version(); } finally { await b.close(); } }), samplesPerCase },
    isolation: { fixtureOnly: true, realNetworkRequests: 0, accountRequests: 0, profileApiCalls: 0, proxyApiCalls: 0, nativeStateMutations: 0 },
    workload: { values, fieldsPerSample: 3, expectedSubmitsPerSample: 1, note: "Actual helpers extracted from baseline/current content.js; safe local DOM and trusted-input stub transports." },
    sourceEvidence,
    workflow: { summaries: workflows, improvements, samples: workflow },
    waits,
    readiness: {
      note: "Button starts disabled and becomes actionable after 25 ms; current helper waits on the DOM mutation, baseline returns without preparing.",
      baseline: readiness.filter(item => item.version === "baseline"),
      current: readiness.filter(item => item.version === "current")
    },
    guards,
    limitations: [
      "Local isolated fixture measures helper-side fixed waits and DOM mutation wake-up; it excludes public ChatGPT, network, extension messaging, CDP transport, and profile startup.",
      "The browser transport is a deterministic trusted-input stub inside the same browser; it validates helper behavior but not real debugger latency.",
      "Registration timing is measured only to confirm the existing 500 ms polling cadence remains unchanged."
    ]
  };
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify({ ok: true, outputPath, workflow: workflows, improvements, waits, guards }, null, 2));
}

await main();
