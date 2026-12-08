from __future__ import annotations

import json
import os
import re
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse
from uuid import uuid4

from .models import RegistrationState
from .state_detector import StateDetection, StateDetector


EMAIL_PATTERN = re.compile(
    r"\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b",
    re.I,
)


def sanitize_diagnostic_value(value: object) -> object:
    """Mask email identities recursively before diagnostic persistence."""
    if isinstance(value, dict):
        return {str(key): sanitize_diagnostic_value(item) for key, item in value.items()}
    if isinstance(value, list):
        return [sanitize_diagnostic_value(item) for item in value]
    if isinstance(value, str):
        return EMAIL_PATTERN.sub(r"\1***@\2", value)
    return value


class BrowserAutomationError(RuntimeError):
    def __init__(
        self,
        message: str,
        *,
        state: RegistrationState,
        category: str,
        retryable: bool = False,
    ) -> None:
        super().__init__(message)
        self.state = state
        self.category = category
        self.retryable = retryable


class BrowserWorker:
    def __init__(
        self,
        *,
        cdp_endpoint: str,
        dom_timeout_ms: int,
        auth_timeout_ms: int,
        screenshot_folder: str,
        run_id: str,
        detector: StateDetector | None = None,
    ) -> None:
        parsed = urlparse(cdp_endpoint)
        if parsed.scheme not in {"http", "ws"} or parsed.hostname != "127.0.0.1":
            raise BrowserAutomationError(
                "Registration CDP endpoint must be bound to 127.0.0.1.",
                state=RegistrationState.INVALID_INPUT,
                category="UNSAFE_CDP_ENDPOINT",
            )
        if parsed.port is None or parsed.port < 1024 or parsed.port > 65535:
            raise BrowserAutomationError(
                "Registration CDP endpoint must include a valid non-privileged port.",
                state=RegistrationState.INVALID_INPUT,
                category="INVALID_CDP_PORT",
            )
        self.cdp_endpoint = cdp_endpoint
        self.dom_timeout_ms = dom_timeout_ms
        self.auth_timeout_ms = auth_timeout_ms
        self.screenshot_folder = Path(screenshot_folder).resolve()
        self.run_id = run_id
        self.detector = detector or StateDetector()
        self._playwright: Any = None
        self._browser: Any = None
        self._context: Any = None
        self.page: Any = None

    async def connect(self) -> StateDetection:
        try:
            from playwright.async_api import async_playwright
        except ImportError as error:
            raise BrowserAutomationError(
                "Python Playwright is not installed in the registration worker environment.",
                state=RegistrationState.FAILED,
                category="PLAYWRIGHT_NOT_INSTALLED",
            ) from error
        self._playwright = await async_playwright().start()
        try:
            self._browser = await self._playwright.chromium.connect_over_cdp(
                self.cdp_endpoint,
                timeout=self.dom_timeout_ms,
            )
        except Exception as error:
            await self._playwright.stop()
            self._playwright = None
            raise BrowserAutomationError(
                "Playwright could not connect to the GoLogin profile CDP endpoint.",
                state=RegistrationState.NETWORK_ERROR,
                category="CDP_CONNECT_FAILED",
                retryable=True,
            ) from error
        contexts = list(self._browser.contexts)
        if len(contexts) != 1:
            await self.close()
            raise BrowserAutomationError(
                f"Expected one GoLogin BrowserContext, observed {len(contexts)}.",
                state=RegistrationState.UNKNOWN_PAGE,
                category="AMBIGUOUS_BROWSER_CONTEXT",
            )
        self._context = contexts[0]
        candidate_pages = [
            page
            for page in self._context.pages
            if page.url.startswith("https://chatgpt.com")
            or page.url.startswith("https://auth.openai.com")
        ]
        if len(candidate_pages) > 1:
            await self.close()
            raise BrowserAutomationError(
                "Multiple ChatGPT/Auth tabs are open in the registration profile.",
                state=RegistrationState.UNKNOWN_PAGE,
                category="AMBIGUOUS_AUTH_TAB",
            )
        if candidate_pages:
            self.page = candidate_pages[0]
        else:
            blank_pages = [page for page in self._context.pages if page.url in {"about:blank", ""}]
            if len(blank_pages) == 1:
                self.page = blank_pages[0]
            elif not self._context.pages:
                self.page = await self._context.new_page()
            else:
                self.page = await self._context.new_page()
        self.page.set_default_timeout(self.dom_timeout_ms)
        return await self.detector.detect(self.page)

    async def _unique_visible(self, locator: Any, description: str) -> Any:
        count = await locator.count()
        if count != 1:
            raise BrowserAutomationError(
                f"{description} must resolve to exactly one element; observed {count}.",
                state=RegistrationState.UNKNOWN_PAGE,
                category="AMBIGUOUS_LOCATOR",
            )
        if not await locator.is_visible():
            raise BrowserAutomationError(
                f"{description} is not visible.",
                state=RegistrationState.UNKNOWN_PAGE,
                category="CONTROL_NOT_VISIBLE",
            )
        return locator

    async def _close_cookie_banner(self) -> None:
        reject = self.page.get_by_role("button", name="Reject non-essential", exact=True)
        count = await reject.count()
        if count == 0:
            return
        if count != 1 or not await reject.is_visible():
            raise BrowserAutomationError(
                "Cookie banner control is ambiguous.",
                state=RegistrationState.UNKNOWN_PAGE,
                category="AMBIGUOUS_COOKIE_BANNER",
            )
        await reject.click()
        await reject.wait_for(state="hidden", timeout=self.dom_timeout_ms)

    async def open_signup(self) -> StateDetection:
        if self.page is None:
            raise BrowserAutomationError(
                "BrowserWorker is not connected.",
                state=RegistrationState.FAILED,
                category="BROWSER_NOT_CONNECTED",
            )
        current = await self.detector.detect(self.page)
        if current.state == RegistrationState.AUTHENTICATED:
            raise BrowserAutomationError(
                "The selected GoLogin profile is already authenticated.",
                state=RegistrationState.AUTH_FAILED,
                category="PROFILE_NOT_FRESH",
            )
        if current.state != RegistrationState.SIGNUP_PAGE:
            try:
                await self.page.goto(
                    "https://chatgpt.com/",
                    wait_until="domcontentloaded",
                    timeout=self.dom_timeout_ms,
                )
            except Exception as error:
                current = await self.detector.detect(self.page)
                if current.state != RegistrationState.SIGNUP_PAGE:
                    raise BrowserAutomationError(
                        "ChatGPT landing page did not load.",
                        state=RegistrationState.NETWORK_ERROR,
                        category="LANDING_NAVIGATION_FAILED",
                        retryable=True,
                    ) from error
            current = await self.detector.wait_for(
                self.page,
                {RegistrationState.SIGNUP_PAGE, RegistrationState.AUTHENTICATED},
                self.dom_timeout_ms,
            )
        if current.state == RegistrationState.AUTHENTICATED:
            raise BrowserAutomationError(
                "The selected GoLogin profile became authenticated before registration.",
                state=RegistrationState.AUTH_FAILED,
                category="PROFILE_NOT_FRESH",
            )
        if current.state != RegistrationState.SIGNUP_PAGE:
            return current
        email_input = self.page.locator('input[name="login_hint"]')
        if await email_input.count() == 1 and await email_input.is_visible():
            return await self.detector.detect(self.page)
        await self._close_cookie_banner()
        signup = await self._unique_visible(
            self.page.get_by_role("button", name="Sign up for free", exact=True),
            "Sign up for free button",
        )
        await signup.click()
        return await self.detector.wait_for(
            self.page,
            {RegistrationState.SIGNUP_PAGE},
            self.dom_timeout_ms,
        )

    async def submit_email(self, email: str) -> StateDetection:
        email_input = await self._unique_visible(
            self.page.locator('input[name="login_hint"]'),
            "signup email input",
        )
        form = self.page.locator("form").filter(has=email_input)
        form = await self._unique_visible(form, "signup email form")
        submit = await self._unique_visible(
            form.get_by_role("button", name="Continue", exact=True),
            "signup email Continue button",
        )
        await email_input.fill(email)
        await submit.click()
        return await self.detector.wait_for(
            self.page,
            {
                RegistrationState.PASSWORD_PAGE,
                RegistrationState.WAITING_OTP,
            },
            self.dom_timeout_ms,
        )

    async def select_password_signup(self) -> StateDetection:
        branch = await self._unique_visible(
            self.page.get_by_role("link", name="Continue with password", exact=True),
            "Continue with password link",
        )
        await branch.click()
        return await self.detector.wait_for(
            self.page,
            {RegistrationState.PASSWORD_PAGE},
            self.dom_timeout_ms,
        )

    async def submit_password(self, password: str) -> StateDetection:
        password_input = await self._unique_visible(
            self.page.locator('input[name="new-password"]'),
            "new password input",
        )
        form = self.page.locator("form").filter(has=password_input)
        form = await self._unique_visible(form, "new password form")
        submit = await self._unique_visible(
            form.get_by_role("button", name="Continue", exact=True),
            "new password Continue button",
        )
        await password_input.fill(password)
        await submit.click()
        return await self.detector.wait_for(
            self.page,
            {RegistrationState.WAITING_OTP},
            self.dom_timeout_ms,
        )

    async def submit_otp(self, otp: str) -> StateDetection:
        otp_input = await self._unique_visible(
            self.page.locator('input[name="code"][autocomplete="one-time-code"]'),
            "email OTP input",
        )
        form = self.page.locator("form").filter(has=otp_input)
        form = await self._unique_visible(form, "email OTP form")
        submit = await self._unique_visible(
            form.get_by_role("button", name="Continue", exact=True),
            "email OTP Continue button",
        )
        await otp_input.fill(otp)
        await submit.click()
        return await self.detector.wait_for(
            self.page,
            {
                RegistrationState.PROFILE_PAGE,
                RegistrationState.WAITING_AUTH,
                RegistrationState.AUTHENTICATED,
                RegistrationState.OTP_INVALID,
                RegistrationState.OTP_EXPIRED,
            },
            self.dom_timeout_ms,
        )

    async def resend_otp(self) -> StateDetection:
        resend = await self._unique_visible(
            self.page.get_by_role("button", name="Resend email", exact=True),
            "Resend email button",
        )
        await resend.click()
        return await self.detector.wait_for(
            self.page,
            {RegistrationState.WAITING_OTP},
            self.dom_timeout_ms,
        )

    async def _profile_input(self, kind: str) -> Any:
        if kind == "name":
            css = self.page.locator('input[name="name"], input[name="full_name"]')
            if await css.count() == 1 and await css.is_visible():
                return css
            label = self.page.get_by_label(re.compile(r"^(full )?name$", re.I))
            return await self._unique_visible(label, "profile name input")
        css = self.page.locator('input[name="birthday"], input[name="birthdate"]')
        if await css.count() == 1 and await css.is_visible():
            return css
        label = self.page.get_by_label(re.compile(r"birthday|birth date|date of birth", re.I))
        return await self._unique_visible(label, "profile birthdate input")

    async def submit_profile(self, full_name: str, birthdate: str) -> StateDetection:
        name_input = await self._profile_input("name")
        birthdate_input = await self._profile_input("birthdate")
        await name_input.fill(full_name)
        parsed = date.fromisoformat(birthdate)
        input_type = (await birthdate_input.get_attribute("type") or "").casefold()
        placeholder = (await birthdate_input.get_attribute("placeholder") or "").casefold()
        if input_type == "date":
            formatted_birthdate = parsed.isoformat()
        elif "mm" in placeholder and "dd" in placeholder:
            formatted_birthdate = parsed.strftime("%m/%d/%Y")
        elif "dd" in placeholder and "mm" in placeholder:
            formatted_birthdate = parsed.strftime("%d/%m/%Y")
        else:
            formatted_birthdate = parsed.isoformat()
        await birthdate_input.fill(formatted_birthdate)
        form = self.page.locator("form").filter(has=name_input)
        form = await self._unique_visible(form, "profile form")
        submit = await self._unique_visible(
            form.get_by_role("button", name="Continue", exact=True),
            "profile Continue button",
        )
        await submit.click()
        return await self.detector.wait_for(
            self.page,
            {RegistrationState.WAITING_AUTH, RegistrationState.AUTHENTICATED},
            self.dom_timeout_ms,
        )

    async def wait_authenticated(self) -> StateDetection:
        return await self.detector.wait_for(
            self.page,
            {RegistrationState.AUTHENTICATED},
            self.auth_timeout_ms,
        )

    async def capture_diagnostics(
        self,
        state: RegistrationState,
        category: str,
    ) -> tuple[str | None, str | None]:
        if self.page is None:
            return None, None
        self.screenshot_folder.mkdir(parents=True, exist_ok=True)
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
        safe_run = re.sub(r"[^a-zA-Z0-9_-]+", "-", self.run_id)[:80] or "run"
        safe_category = re.sub(r"[^a-zA-Z0-9_-]+", "-", category)[:80] or "failure"
        base = f"{stamp}-{safe_run}-{state.value}-{safe_category}"
        screenshot_path = self.screenshot_folder / f"{base}.png"
        snapshot_path = self.screenshot_folder / f"{base}.json"
        restore_key = f"__codex_registration_capture_{uuid4().hex}"
        try:
            await self.page.evaluate(
                r"""
                key => {
                  const values = [];
                  for (const input of document.querySelectorAll('input, textarea')) {
                    values.push([input, input.value]);
                    input.value = '';
                  }
                  const texts = [];
                  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
                  let node;
                  while ((node = walker.nextNode())) {
                    const original = node.nodeValue || '';
                    const masked = original.replace(
                      /\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi,
                      '$1***@$2'
                    );
                    if (masked !== original) {
                      texts.push([node, original]);
                      node.nodeValue = masked;
                    }
                  }
                  window[key] = { values, texts };
                }
                """,
                restore_key,
            )
            await self.page.screenshot(
                path=str(screenshot_path),
                animations="disabled",
                timeout=min(15_000, self.dom_timeout_ms),
            )
        except Exception:
            screenshot_path = None
        finally:
            try:
                await self.page.evaluate(
                    """
                    key => {
                      const saved = window[key];
                      if (!saved) return;
                      for (const [input, value] of saved.values) input.value = value;
                      for (const [node, value] of saved.texts) node.nodeValue = value;
                      delete window[key];
                    }
                    """,
                    restore_key,
                )
            except Exception:
                pass
        try:
            snapshot = await self.page.evaluate(
                r"""
                () => {
                  const mask = value => typeof value === 'string'
                    ? value.replace(
                        /\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b/gi,
                        '$1***@$2'
                      )
                    : value;
                  return {
                    url: location.origin + location.pathname,
                    title: mask(document.title),
                    headings: [...document.querySelectorAll('h1,h2,h3,h4')]
                      .filter(element => {
                        const rect = element.getBoundingClientRect();
                        return rect.width > 0 && rect.height > 0;
                      })
                      .map(element => mask((element.textContent || '').trim()).slice(0, 200))
                      .filter(Boolean)
                      .slice(0, 50),
                    controls: [...document.querySelectorAll('button,a,input,textarea,[role=button]')]
                      .filter(element => {
                        const rect = element.getBoundingClientRect();
                        return rect.width > 0 && rect.height > 0;
                      })
                      .slice(0, 200)
                      .map(element => ({
                        tag: element.tagName,
                        role: element.getAttribute('role'),
                        text: ['INPUT', 'TEXTAREA'].includes(element.tagName)
                          ? ''
                          : mask((element.textContent || '').trim()).slice(0, 200),
                        ariaLabel: mask(element.getAttribute('aria-label')),
                        name: element.getAttribute('name'),
                        type: element.getAttribute('type'),
                        autocomplete: element.getAttribute('autocomplete'),
                        placeholder: mask(element.getAttribute('placeholder')),
                        testId: element.getAttribute('data-testid')
                      }))
                  };
                }
                """
            )
            snapshot = sanitize_diagnostic_value(snapshot)
            if not isinstance(snapshot, dict):
                raise RuntimeError("Diagnostic snapshot must be an object.")
            snapshot["capturedAt"] = datetime.now(timezone.utc).isoformat()
            snapshot["runId"] = self.run_id
            snapshot["state"] = state.value
            snapshot["errorCategory"] = category
            temporary = snapshot_path.with_name(f"{snapshot_path.name}.{uuid4().hex}.tmp")
            temporary.write_text(
                json.dumps(snapshot, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
            os.replace(temporary, snapshot_path)
        except Exception:
            snapshot_path = None
        return (
            str(screenshot_path) if screenshot_path is not None else None,
            str(snapshot_path) if snapshot_path is not None else None,
        )

    async def close(self) -> None:
        browser = self._browser
        playwright = self._playwright
        self._browser = None
        self._context = None
        self.page = None
        self._playwright = None
        if browser is not None:
            try:
                await browser.close()
            except Exception:
                pass
        if playwright is not None:
            try:
                await playwright.stop()
            except Exception:
                pass
