import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { chromium, type Page } from "playwright";

const source = await readFile("extensions/chatgpt-login-helper/content.js", "utf8");
const executablePath = process.env.GLA_CANARY_CHROMIUM || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const install = source.replace("  main();", `
  const calls = [];
  activateElement = async (element) => { calls.push(element.textContent); element.click(); return true; };
  activateLoginPointer = async (element) => { calls.push(element.textContent); element.click(); return true; };
  sendState = async () => {};
  window.cookieFixture = { calls, observeLoginBootstrapState, loginStateWaitOptions, waitForState,
    loginButton, detectState, activateLoginHome, fillEmailStep,
    configureEmail: () => {
      requestAccount = async () => {
        if (loginCookieConsentDialogs().length) throw new Error("Credentials requested before consent closed");
        calls.push("email_account"); return { username: "fixture@example.invalid", password: "" };
      };
      fillInput = async (input, value) => { calls.push("email_fill"); input.value = value; return true; };
      authorizeUntilStoppedAction = async () => true;
      submitClaimedLoginStep = async () => { calls.push("email_submit"); return true; };
      sendAutomationSubmitReceipt = async () => true;
      waitForState = async () => "password_step";
    },
    setPointer: pointer => { activateLoginPointer = pointer; },
    config: { nonce: "fixture-only", mode: "login", loginExpiresAt: Date.now() + 60000 },
    recovery: { attempts: 0 } };
`);
const base = `<!doctype html><meta charset="utf-8"><header><button id="header-login">ลงชื่อเข้าใช้</button></header>
  <aside inert style="position:absolute;left:-273px"><button>ลงชื่อเข้าใช้</button></aside>
  <dialog><button>ลงชื่อเข้าใช้</button></dialog>
  <dialog data-cookie-consent><form method="dialog">
    <button>ยอมรับทั้งหมด</button><button id="reject">ปฏิเสธส่วนที่ไม่สำคัญ</button>
  </form></dialog>`;

async function fixture(run: (page: Page) => Promise<void>) {
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 391, height: 664 } });
    await page.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: base }));
    await page.goto("https://chatgpt.com/?promo_campaign=plus-1-month-free#pricing");
    await page.addScriptTag({ content: install });
    await run(page);
  } finally { await browser.close(); }
}

test("observed Thai header wins over hidden and off-canvas inert duplicates", { timeout: 30000 }, async () => {
  await fixture(async page => {
    assert.equal(await page.evaluate("cookieFixture.detectState()"), "logged_out_home");
    assert.equal(await page.evaluate("cookieFixture.loginButton()?.id"), "header-login");
    await page.evaluate(() => document.querySelector("header")!.append(document.querySelector("#header-login")!.cloneNode(true)));
    assert.equal(await page.evaluate("cookieFixture.loginButton()"), null, "duplicate visible header controls are ambiguous");
  });
});

test("active Login resolves known Thai consent before CTA and observes manually opened email", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      (document.querySelector("header") as HTMLElement).hidden = true;
      const dialog = document.querySelector<HTMLDialogElement>("dialog[data-cookie-consent]")!;
      dialog.addEventListener("close", () => { (document.querySelector("header") as HTMLElement).hidden = false; });
      dialog.showModal();
    });
    assert.equal(await page.evaluate("cookieFixture.loginButton()"), null);
    await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)");
    await page.waitForFunction(() =>
      !document.querySelector("dialog[data-cookie-consent]:modal")
      && !(document.querySelector("header") as HTMLElement | null)?.hidden
    );
    assert.equal(await page.evaluate("cookieFixture.detectState()"), "logged_out_home");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["ปฏิเสธส่วนที่ไม่สำคัญ"]);
    await page.evaluate(() => {
      const email = document.createElement("input"); email.type = "email"; email.name = "login_hint";
      document.body.replaceChildren(email);
    });
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "email_step");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["ปฏิเสธส่วนที่ไม่สำคัญ"]);
  });
});

test("consent does not act for idle, expired or registration context", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => document.querySelector<HTMLDialogElement>("dialog[data-cookie-consent]")!.showModal());
    for (const overrides of [{ nonce: "" }, { mode: "registration" }, { loginExpiresAt: 0 }]) {
      await page.evaluate(overrides => {
        const f = (window as any).cookieFixture;
        return f.observeLoginBootstrapState({ ...f.config, ...overrides }, f.recovery);
      }, overrides);
    }
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
    assert.equal(await page.locator("dialog[data-cookie-consent]:modal").count(), 1);
  });
});

test("consent never clicks behind unknown dialogs or real security challenges", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      document.querySelector<HTMLDialogElement>("dialog[data-cookie-consent]")!.showModal();
      const other = document.querySelector<HTMLDialogElement>("dialog:not([data-cookie-consent])")!;
      other.textContent = "Unrecognized overlay"; other.showModal();
    });
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "unknown");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
    await page.evaluate(() => { document.querySelector("dialog:not([data-cookie-consent])")!.textContent = "Verify you are human"; });
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "manual_action_required");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
  });
});

test("unknown modal alone waits without replaying the public Login CTA, then resumes a real form", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      const modal = document.querySelector<HTMLDialogElement>("dialog:not([data-cookie-consent])")!;
      modal.textContent = "Unrecognized overlay";
      modal.showModal();
    });
    assert.equal(await page.evaluate("cookieFixture.detectState()"), "logged_out_home");
    assert.equal(await page.evaluate(`cookieFixture.waitForState(["logged_out_home", "email_step"], 700,
      cookieFixture.loginStateWaitOptions(cookieFixture.config, cookieFixture.recovery, { returnLastOnTimeout: true }))`), "unknown");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
    await page.evaluate(() => {
      const email = document.createElement("input");
      email.type = "email"; email.name = "login_hint";
      document.querySelector("dialog:not([data-cookie-consent])")!.replaceChildren(email);
    });
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "email_step");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
  });
});

test("disabled or duplicate reject controls and nonclosing consent cannot cause repeated submits", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      document.querySelector<HTMLDialogElement>("dialog[data-cookie-consent]")!.showModal();
      document.querySelector<HTMLButtonElement>("#reject")!.disabled = true;
    });
    await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
    await page.evaluate(() => {
      const reject = document.querySelector<HTMLButtonElement>("#reject")!; reject.disabled = false;
      const duplicate = reject.cloneNode(true) as HTMLElement; duplicate.id = "duplicate"; reject.after(duplicate);
    });
    await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
    await page.evaluate(() => {
      document.querySelector("#duplicate")!.remove();
      document.querySelector("#reject")!.addEventListener("click", event => event.preventDefault());
    });
    for (let i = 0; i < 5; i++) {
      assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "unknown");
    }
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["ปฏิเสธส่วนที่ไม่สำคัญ"]);
    assert.equal(await page.evaluate("cookieFixture.recovery.attempts"), 1);
    assert.equal(await page.locator("dialog[data-cookie-consent]:modal").count(), 1);
  });
});

test("login polling handles late consent without requiring the old CTA selector", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>("header")!; header.hidden = true;
      const dialog = document.querySelector<HTMLDialogElement>("dialog[data-cookie-consent]")!;
      dialog.addEventListener("close", () => { header.hidden = false; });
      setTimeout(() => dialog.showModal(), 40);
    });
    assert.equal(await page.evaluate(`cookieFixture.waitForState(["logged_out_home"], 3000,
      cookieFixture.loginStateWaitOptions(cookieFixture.config, cookieFixture.recovery, { returnLastOnTimeout: true }))`), "logged_out_home");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["ปฏิเสธส่วนที่ไม่สำคัญ"]);
    assert.equal(await page.evaluate("cookieFixture.loginButton()?.id"), "header-login");
  });
});

const desktopBanner = `<header><button id="header-login" data-testid="login-button">Log in</button></header>
  <aside><button>Log in</button></aside><textarea placeholder="Ask anything"></textarea>
  <div id="cookie-banner" role="dialog" aria-modal="true" style="position:fixed;bottom:0;left:0;width:100%;background:gray;padding:20px">
    <div>We use cookies</div><p>Cookies help this site function, measure usage, and support marketing.</p>
    <button id="reject">Reject non-essential</button><button>Accept all</button>
  </div>`;

test("observed English desktop consent closes before the header Login and email entry", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setContent(desktopBanner);
    await page.evaluate(() => {
      document.querySelector("#reject")!.addEventListener("click", () => document.querySelector("#cookie-banner")!.remove());
      document.querySelector("#header-login")!.addEventListener("click", () => {
        document.body.innerHTML = '<input type="email" name="login_hint">';
      });
    });
    assert.equal(await page.evaluate("cookieFixture.loginButton()"), null);
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "logged_out_home");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["Reject non-essential"]);
    assert.equal(await page.evaluate("cookieFixture.loginButton()?.id"), "header-login");
    assert.equal(await page.evaluate("cookieFixture.activateLoginHome(cookieFixture.config, cookieFixture.recovery)"), "email_step");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["Reject non-essential", "Log in"]);
  });
});

test("known desktop consent never dismisses or clicks through an independent unknown modal", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setContent(desktopBanner + '<div role="dialog" aria-modal="true"><h2>Security review</h2><button>Continue</button></div>');
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "unknown");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
    await page.evaluate(() => {
      const other = [...document.querySelectorAll('[role="dialog"]')].find(item => item.id !== "cookie-banner")!;
      other.textContent = "Verify you are human";
    });
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "manual_action_required");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
  });
});

test("desktop consent preserves its container guard when labels disappear after dispatch", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setContent(desktopBanner.replace('aria-modal="true"', 'aria-modal="false"'));
    await page.evaluate(() => document.querySelector("#reject")!.addEventListener("click", () => {
      document.querySelector("#cookie-banner")!.replaceChildren(document.createTextNode("Closing"));
    }));
    for (let index = 0; index < 3; index++) {
      assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "unknown");
    }
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["Reject non-essential"]);
    await page.evaluate(() => document.querySelector("#cookie-banner")!.remove());
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "logged_out_home");
  });
});

test("cookie-like auth fields, duplicate choices and nested unrelated modal containers are refused", { timeout: 30000 }, async () => {
  await fixture(async page => {
    for (const [html, expected] of [
      [desktopBanner.replace('<p>Cookies', '<input type="password"><p>Cookies'), "password_step"],
      [desktopBanner.replace('<button>Accept all</button>', '<button>Accept all</button><button>Accept all</button>'), "unknown"],
      [`<div role="dialog" aria-modal="true">${desktopBanner}</div>`, "unknown"]
    ]) {
      await page.setContent(html);
      assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), expected);
      assert.deepEqual(await page.evaluate("cookieFixture.calls"), []);
    }
  });
});

test("proven pre-dispatch consent failure releases pending ownership without resetting retry budget", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setContent(desktopBanner);
    await page.evaluate(() => {
      const f=(window as any).cookieFixture;
      f.setPointer(async (element: HTMLElement, capture: (result: unknown)=>void) => {
        f.calls.push("pre_dispatch"); capture({ok:false,inputDispatched:false,reason:"target_occluded"}); return false;
      });
    });
    await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config,cookieFixture.recovery)");
    assert.equal(await page.evaluate("Boolean(cookieFixture.recovery.pendingDialog)"), false);
    assert.equal(await page.evaluate("cookieFixture.recovery.attempts"), 1);
    await page.evaluate(() => {
      const f=(window as any).cookieFixture;
      f.setPointer(async (element: HTMLElement, capture: (result:unknown)=>void) => {
        f.calls.push("dispatched"); capture({ok:true,inputDispatched:true}); element.closest('[role="dialog"]')!.remove(); return true;
      });
    });
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config,cookieFixture.recovery)"), "logged_out_home");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["pre_dispatch","dispatched"]);
    assert.equal(await page.evaluate("cookieFixture.recovery.attempts"), 2);
  });
});

test("ambiguous consent response never replays while same container remains active", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setContent(desktopBanner);
    await page.evaluate(() => {
      const f=(window as any).cookieFixture;
      f.setPointer(async (_element: HTMLElement,capture:(result:unknown)=>void) => {
        f.calls.push("ambiguous");capture({ok:false,inputDispatched:true});return true;
      });
    });
    for(let index=0;index<3;index++) await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config,cookieFixture.recovery)");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"),["ambiguous"]);
    assert.equal(await page.evaluate("cookieFixture.recovery.attempts"),1);
  });
});

test("observed native cookie modal without data-cookie-consent closes before login at arranged viewport", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setViewportSize({ width: 624, height: 365 });
    await page.evaluate(() => {
      document.body.innerHTML = '<header><button id="header-login">Log in</button></header><dialog aria-modal="true" style="padding:12px;max-height:calc(100dvh - 8px);overflow:auto"><h2>We use cookies</h2><p>Cookies help this site function.</p><button aria-label="Close">X</button><button id="accept">Accept all</button><button id="reject">Reject non-essential</button></dialog>';
      const dialog = document.querySelector('dialog')!;
      document.querySelector('#reject')!.addEventListener('click', () => dialog.close());
      dialog.showModal();
    });
    assert.equal(await page.locator('dialog[data-cookie-consent]').count(), 0);
    assert.equal(await page.locator('dialog:modal').count(), 1);
    await page.evaluate('cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)');
    assert.deepEqual(await page.evaluate('cookieFixture.calls'), ['Reject non-essential']);
    assert.equal(await page.locator('dialog:modal').count(), 0);
    assert.equal(await page.evaluate('cookieFixture.detectState()'), 'logged_out_home');
  });
});

test("the observed Thai full-screen cookie dialog closes before email in a 150 by 180 viewport", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setViewportSize({ width: 150, height: 180 });
    await page.evaluate(() => {
      document.body.innerHTML = `<input name="login_hint" type="email">
        <dialog data-cookie-consent aria-modal="true" style="position:fixed;inset:0;margin:0;width:100vw;height:100vh;max-width:none;max-height:none;padding:0;overflow:auto">
          <form method="dialog"><div role="group" style="padding:16px">
            <h2>เราใช้คุกกี้</h2><div style="height:360px">Cookie information</div>
            <button id="reject" style="display:block">ปฏิเสธส่วนที่ไม่สำคัญ</button>
            <button>ยอมรับทั้งหมด</button>
          </div></form>
        </dialog>`;
      const dialog = document.querySelector<HTMLDialogElement>("dialog")!;
      dialog.showModal();
      dialog.scrollTop = 0;
    });
    assert.equal(await page.evaluate("cookieFixture.detectState()"), "email_step");
    const notReady = await page.locator("#reject").evaluate(button => {
      const rect = button.getBoundingClientRect();
      return rect.top >= innerHeight;
    });
    assert.equal(notReady, true);
    await page.evaluate(`cookieFixture.setPointer(async element => {
      const rect = element.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      if (hit !== element && !element.contains(hit)) throw new Error("Cookie reject was not brought into view");
      cookieFixture.calls.push(element.textContent); element.click(); return true;
    }); cookieFixture.configureEmail();`);
    assert.equal(await page.evaluate("cookieFixture.fillEmailStep(cookieFixture.config, cookieFixture.recovery)"), "password_step");
    assert.equal(await page.locator("dialog:modal").count(), 0);
    assert.equal(await page.locator('input[name="login_hint"]').inputValue(), "fixture@example.invalid");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["ปฏิเสธส่วนที่ไม่สำคัญ", "email_account", "email_fill", "email_submit"]);
  });
});

test("the bootstrap observer dismisses consent even with a rendered email field underneath", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.evaluate(() => {
      const email = document.createElement("input"); email.type = "email"; email.name = "login_hint";
      document.body.append(email);
      document.querySelector<HTMLDialogElement>("dialog[data-cookie-consent]")!.showModal();
    });
    assert.equal(await page.evaluate("cookieFixture.detectState()"), "email_step");
    assert.equal(await page.evaluate("cookieFixture.observeLoginBootstrapState(cookieFixture.config, cookieFixture.recovery)"), "email_step");
    assert.equal(await page.locator("dialog:modal").count(), 0);
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["ปฏิเสธส่วนที่ไม่สำคัญ"]);
  });
});

test("email remains untouched while a consent overlay finishes its closing animation", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setContent(desktopBanner + '<input type="email" name="login_hint">');
    await page.evaluate(() => {
      document.querySelector("#reject")!.addEventListener("click", () => document.querySelector("#cookie-banner")!.replaceChildren(document.createTextNode("Closing")));
    });
    await page.evaluate("cookieFixture.configureEmail()");
    assert.equal(await page.evaluate("cookieFixture.fillEmailStep(cookieFixture.config, cookieFixture.recovery)"), "unknown");
    assert.equal(await page.evaluate("cookieFixture.fillEmailStep(cookieFixture.config, cookieFixture.recovery)"), "unknown");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["Reject non-essential"]);
    assert.equal(await page.locator('input[type="email"]').inputValue(), "");
    await page.locator("#cookie-banner").evaluate(element => element.remove());
    assert.equal(await page.evaluate("cookieFixture.fillEmailStep(cookieFixture.config, cookieFixture.recovery)"), "password_step");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["Reject non-essential", "email_account", "email_fill", "email_submit"]);
  });
});

test("the observed new Thai cookie dialog releases its focus trap before email in the 150 by 193 login page", { timeout: 30000 }, async () => {
  await fixture(async page => {
    await page.setViewportSize({ width: 150, height: 193 });
    await page.evaluate(() => history.replaceState(null, "", "/auth/login"));
    await page.evaluate(() => {
      document.body.innerHTML = `<form><input name="username" type="email" autocomplete="email"><button type="submit">ดำเนินการต่อ</button></form>
        <div role="dialog" aria-modal="true" style="position:fixed;left:6px;top:16px;width:138px;height:161px;overflow:auto;background:white;z-index:1000">
          <button type="button" id="cookie-close" aria-label="ปิด">ปิด</button>
          <h2>เราใช้คุกกี้</h2><div style="height:180px">Cookie information</div><button type="button">จัดการ</button>
          <a href="/policies/cookies">นโยบายคุกกี้</a>
          <button type="button" id="accept">ยอมรับทั้งหมด</button>
          <button type="button" id="reject">ปฏิเสธคุกกี้ที่ไม่จำเป็น</button>
        </div>`;
      const close = document.querySelector<HTMLButtonElement>("#cookie-close")!;
      document.addEventListener("focusin", event => {
        const dialog = document.querySelector('[role="dialog"]');
        if (dialog && !dialog.contains(event.target as Node)) close.focus();
      });
      document.querySelector("#reject")!.addEventListener("click", event => {
        document.body.dataset.rejectTrusted = String(event.isTrusted);
        document.querySelector('[role="dialog"]')!.remove();
      });
      document.querySelector("#accept")!.addEventListener("click", () => { throw new Error("Unexpected accept action"); });
    });
    assert.equal(await page.locator("#reject").evaluate(element => element.getBoundingClientRect().top >= innerHeight), true);
    assert.equal(await page.locator('input[type="email"]').evaluate(input => { (input as HTMLElement).focus(); return document.activeElement === input; }), false);
    await page.exposeFunction("fixtureTrustedCookieClick", async () => {
      await page.locator("#reject").click();
      return true;
    });
    await page.evaluate(`cookieFixture.setPointer(async (element, capture) => {
      cookieFixture.calls.push(element.textContent);
      const ok = await window.fixtureTrustedCookieClick();
      capture({ ok, inputDispatched: ok }); return ok;
    }); cookieFixture.configureEmail();`);
    assert.equal(await page.evaluate("cookieFixture.fillEmailStep(cookieFixture.config,cookieFixture.recovery)"), "password_step");
    assert.equal(await page.locator('[role="dialog"]').count(), 0);
    assert.equal(await page.locator("body").getAttribute("data-reject-trusted"), "true");
    assert.equal(await page.locator('input[type="email"]').inputValue(), "fixture@example.invalid");
    assert.deepEqual(await page.evaluate("cookieFixture.calls"), ["ปฏิเสธคุกกี้ที่ไม่จำเป็น", "email_account", "email_fill", "email_submit"]);
  });
});

test("Thai auth/login in a short window detects a delayed email below provider buttons", async () => {
  await fixture(async page => {
    await page.setViewportSize({ width: 620, height: 250 });
    await page.evaluate(() => {
      history.replaceState(null, "", "/auth/login?next=%2F");
      document.body.innerHTML = '<h1>ลงชื่อเข้าใช้หรือสร้างบัญชี</h1><button>Continue with Google</button><div style="height:520px"></div>';
    });
    assert.notEqual(await page.evaluate("cookieFixture.detectState()"), "logged_in");
    await page.evaluate(() => document.body.insertAdjacentHTML("beforeend", '<input type="email" autocomplete="email"><button>ดำเนินการต่อ</button>'));
    assert.equal(await page.evaluate("cookieFixture.detectState()"), "email_step");
    await page.evaluate("cookieFixture.configureEmail(); cookieFixture.fillEmailStep(cookieFixture.config)");
    assert.equal(await page.locator('input').inputValue(), "fixture@example.invalid");
    assert.equal(await page.evaluate("cookieFixture.calls.filter(x => x === 'email_submit').length"), 1);
  });
});
