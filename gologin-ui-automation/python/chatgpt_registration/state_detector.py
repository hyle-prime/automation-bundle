from __future__ import annotations

import asyncio
import re
import time
from dataclasses import dataclass
from typing import Any

from .models import RegistrationState, TERMINAL_STATES


EARLY_RETURN_STATES = TERMINAL_STATES - {RegistrationState.UNKNOWN_PAGE}


@dataclass(slots=True)
class DomSnapshot:
    url: str
    body_text: str
    error_text: str = ""
    signup_button_count: int = 0
    email_input_count: int = 0
    password_input_count: int = 0
    otp_input_count: int = 0
    profile_name_input_count: int = 0
    birthdate_input_count: int = 0
    logged_in_primary_count: int = 0
    logged_in_secondary_count: int = 0
    logged_out_negative_count: int = 0
    blocking_dialog_count: int = 0


@dataclass(slots=True)
class StateDetection:
    state: RegistrationState
    url: str
    reason: str
    elapsed_ms: int = 0


HUMAN_CHALLENGE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("human_verification", re.compile(r"captcha|cloudflare|verify you are human", re.I)),
    (
        "security_review",
        re.compile(
            r"suspicious activity|suspicious login|account locked|too many attempts|"
            r"unusual activity|help us protect your account",
            re.I,
        ),
    ),
    ("phone_verification", re.compile(r"phone verification|verify your phone", re.I)),
    (
        "payment_confirmation",
        re.compile(
            r"payment method|payment confirmation|billing address|checkout|"
            r"subscribe|confirm purchase|complete purchase",
            re.I,
        ),
    ),
)

ACCOUNT_EXISTS_PATTERN = re.compile(
    r"account already exists|email is already in use|email is already registered|"
    r"user already exists|existing account associated with (?:this|that) email",
    re.I,
)
OTP_INVALID_PATTERN = re.compile(
    r"invalid code|incorrect code|code is incorrect|code is invalid|verification code.*invalid",
    re.I,
)
OTP_EXPIRED_PATTERN = re.compile(
    r"code has expired|expired code|verification code.*expired|code expired",
    re.I,
)
INPUT_ERROR_PATTERN = re.compile(
    r"invalid email|enter a valid email|password must|password is too|invalid password|"
    r"invalid birth|date of birth.*invalid|name is required",
    re.I,
)
AUTH_FAILURE_PATTERN = re.compile(
    r"unable to sign in|authentication failed|could not sign in|login failed",
    re.I,
)


def classify_snapshot(snapshot: DomSnapshot) -> StateDetection:
    text = re.sub(r"\s+", " ", snapshot.body_text).strip()
    error_text = re.sub(r"\s+", " ", snapshot.error_text).strip()
    if snapshot.otp_input_count == 1 and OTP_EXPIRED_PATTERN.search(error_text):
        return StateDetection(RegistrationState.OTP_EXPIRED, snapshot.url, "otp_expired_message")
    if snapshot.otp_input_count == 1 and OTP_INVALID_PATTERN.search(error_text):
        return StateDetection(RegistrationState.OTP_INVALID, snapshot.url, "otp_invalid_message")
    for reason, pattern in HUMAN_CHALLENGE_PATTERNS:
        if pattern.search(text):
            return StateDetection(RegistrationState.HUMAN_CHECKPOINT, snapshot.url, reason)
    if ACCOUNT_EXISTS_PATTERN.search(error_text):
        return StateDetection(RegistrationState.ACCOUNT_EXISTS, snapshot.url, "account_exists_message")
    if INPUT_ERROR_PATTERN.search(error_text):
        return StateDetection(RegistrationState.INVALID_INPUT, snapshot.url, "input_validation_message")
    if AUTH_FAILURE_PATTERN.search(error_text):
        return StateDetection(RegistrationState.AUTH_FAILED, snapshot.url, "authentication_failure_message")
    if (
        snapshot.url.startswith("https://chatgpt.com")
        and snapshot.logged_in_primary_count == 1
        and snapshot.logged_in_secondary_count >= 1
        and snapshot.logged_out_negative_count == 0
        and snapshot.blocking_dialog_count == 0
    ):
        return StateDetection(
            RegistrationState.AUTHENTICATED,
            snapshot.url,
            "profile_control_and_authenticated_workspace_visible",
        )
    if snapshot.profile_name_input_count == 1 and snapshot.birthdate_input_count == 1:
        return StateDetection(
            RegistrationState.PROFILE_PAGE,
            snapshot.url,
            "unique_name_and_birthdate_inputs_visible",
        )
    if snapshot.otp_input_count == 1:
        return StateDetection(RegistrationState.WAITING_OTP, snapshot.url, "unique_otp_input_visible")
    if snapshot.password_input_count == 1:
        return StateDetection(
            RegistrationState.PASSWORD_PAGE,
            snapshot.url,
            "unique_new_password_input_visible",
        )
    if snapshot.email_input_count == 1:
        return StateDetection(RegistrationState.SIGNUP_PAGE, snapshot.url, "unique_email_input_visible")
    if snapshot.signup_button_count == 1:
        return StateDetection(RegistrationState.SIGNUP_PAGE, snapshot.url, "unique_signup_button_visible")
    ambiguous = {
        "signup": snapshot.signup_button_count,
        "email": snapshot.email_input_count,
        "password": snapshot.password_input_count,
        "otp": snapshot.otp_input_count,
        "profile_name": snapshot.profile_name_input_count,
        "birthdate": snapshot.birthdate_input_count,
    }
    if any(count > 1 for count in ambiguous.values()):
        return StateDetection(RegistrationState.UNKNOWN_PAGE, snapshot.url, "ambiguous_dom_signals")
    return StateDetection(RegistrationState.UNKNOWN_PAGE, snapshot.url, "no_known_dom_signal")


async def _visible_count(locator: Any) -> int:
    try:
        return int(
            await locator.evaluate_all(
                """
                elements => elements.filter(element => {
                  const rect = element.getBoundingClientRect();
                  const style = getComputedStyle(element);
                  return rect.width > 0 && rect.height > 0
                    && style.visibility !== 'hidden'
                    && style.display !== 'none';
                }).length
                """
            )
        )
    except Exception:
        return 0


async def _safe_body_text(page: Any) -> str:
    try:
        return str(await page.locator("body").inner_text(timeout=1_500))[:30_000]
    except Exception:
        return ""


async def _safe_error_text(page: Any) -> str:
    try:
        values = await page.locator(
            '[role="alert"], [aria-live="assertive"], [data-error], [data-testid*="error"]'
        ).evaluate_all(
            """
            elements => elements.filter(element => {
              const rect = element.getBoundingClientRect();
              const style = getComputedStyle(element);
              return rect.width > 0 && rect.height > 0
                && style.visibility !== 'hidden'
                && style.display !== 'none';
            }).map(element => (element.textContent || '').trim()).filter(Boolean).slice(0, 20)
            """
        )
        return " ".join(str(value) for value in values)[:10_000]
    except Exception:
        return ""


class StateDetector:
    async def snapshot(self, page: Any) -> DomSnapshot:
        counts = await asyncio.gather(
            _visible_count(page.get_by_role("button", name="Sign up for free", exact=True)),
            _visible_count(page.locator('input[name="login_hint"]')),
            _visible_count(page.locator('input[name="new-password"]')),
            _visible_count(page.locator('input[name="code"][autocomplete="one-time-code"]')),
            _visible_count(page.locator('input[name="name"], input[name="full_name"]')),
            _visible_count(page.locator('input[name="birthday"], input[name="birthdate"]')),
            _visible_count(page.locator('[data-testid="accounts-profile-button"]')),
            _visible_count(
                page.locator(
                    '#prompt-textarea, [role="textbox"][aria-label="Chat with ChatGPT"], '
                    '[data-testid="create-new-chat-button"], '
                    '[data-testid="model-switcher-dropdown-button"]'
                )
            ),
            _visible_count(
                page.locator(
                    'button.wm-app-loginButton, button.wm-sidebar-loginButton, '
                    '[data-testid="login-button"], [data-testid="signup-button"]'
                )
            ),
            _visible_count(page.locator('[role="dialog"], [aria-modal="true"]')),
        )
        return DomSnapshot(
            url=str(page.url),
            body_text=await _safe_body_text(page),
            error_text=await _safe_error_text(page),
            signup_button_count=counts[0],
            email_input_count=counts[1],
            password_input_count=counts[2],
            otp_input_count=counts[3],
            profile_name_input_count=counts[4],
            birthdate_input_count=counts[5],
            logged_in_primary_count=counts[6],
            logged_in_secondary_count=counts[7],
            logged_out_negative_count=counts[8],
            blocking_dialog_count=counts[9],
        )

    async def detect(self, page: Any) -> StateDetection:
        return classify_snapshot(await self.snapshot(page))

    async def wait_for(
        self,
        page: Any,
        allowed_states: set[RegistrationState],
        timeout_ms: int,
    ) -> StateDetection:
        started = time.monotonic()
        deadline = started + timeout_ms / 1000
        last = await self.detect(page)
        while True:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            last.elapsed_ms = elapsed_ms
            if last.state in allowed_states or last.state in EARLY_RETURN_STATES:
                return last
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return StateDetection(
                    RegistrationState.UNKNOWN_PAGE,
                    str(page.url),
                    f"state_timeout_after_{last.reason}",
                    elapsed_ms=elapsed_ms,
                )
            await self._wait_for_dom_change(page, min(1.0, remaining))
            last = await self.detect(page)

    @staticmethod
    async def _wait_for_dom_change(page: Any, timeout_seconds: float) -> None:
        timeout_ms = max(1, int(timeout_seconds * 1000))
        try:
            await page.evaluate(
                """
                timeout => new Promise(resolve => {
                  const target = document.documentElement || document.body;
                  if (!target) {
                    resolve('no-document');
                    return;
                  }
                  let settled = false;
                  const finish = reason => {
                    if (settled) return;
                    settled = true;
                    observer.disconnect();
                    clearTimeout(timer);
                    resolve(reason);
                  };
                  const observer = new MutationObserver(() => finish('mutation'));
                  observer.observe(target, {
                    subtree: true,
                    childList: true,
                    attributes: true,
                    characterData: true
                  });
                  const timer = setTimeout(() => finish('bounded-recheck'), timeout);
                })
                """,
                timeout_ms,
            )
        except Exception:
            await asyncio.sleep(min(0.1, timeout_seconds))
