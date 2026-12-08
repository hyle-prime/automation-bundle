from __future__ import annotations

import asyncio
import re
from collections.abc import Callable
from datetime import datetime, timezone
from typing import Any
from urllib.parse import urlparse

from .browser_worker import BrowserAutomationError, BrowserWorker
from .email_provider import OtpGmailProvider, OtpTimeoutError, ProviderError
from .models import (
    EmailLease,
    RegistrationConfig,
    RegistrationResult,
    RegistrationState,
    StateMachine,
    StateTransitionError,
)
from .result_store import ResultStore
from .state_detector import StateDetection


EventSink = Callable[[dict[str, object]], None]


def _mask_email(value: str | None) -> str | None:
    if not value or "@" not in value:
        return value
    local, domain = value.split("@", 1)
    return f"{local[:1]}***@{domain}"


def _safe_url(value: str | None) -> str | None:
    if not value:
        return value
    parsed = urlparse(value)
    if not parsed.scheme or not parsed.netloc:
        return None
    return f"{parsed.scheme}://{parsed.netloc}{parsed.path}"


def _sanitize(value: object, key: str = "") -> object:
    normalized_key = re.sub(r"[-_]", "", key).casefold()
    if (
        re.search(r"password|api.?key|token|secret|cookie|authorization|session", key, re.I)
        or normalized_key in {"otp", "otpcode", "code"}
    ):
        return "***"
    if isinstance(value, dict):
        return {str(child): _sanitize(item, str(child)) for child, item in value.items()}
    if isinstance(value, list):
        return [_sanitize(item) for item in value]
    if isinstance(value, str):
        return re.sub(
            r"\b([a-z0-9])[a-z0-9._%+-]*@([a-z0-9.-]+\.[a-z]{2,})\b",
            r"\1***@\2",
            value,
            flags=re.I,
        )
    return value


class RegistrationManager:
    def __init__(
        self,
        config: RegistrationConfig,
        *,
        event_sink: EventSink | None = None,
        provider: OtpGmailProvider | None = None,
        browser: BrowserWorker | None = None,
        result_store: ResultStore | None = None,
    ) -> None:
        self.config = config
        self.event_sink = event_sink
        self.provider = provider or OtpGmailProvider()
        self.browser = browser or BrowserWorker(
            cdp_endpoint=config.cdp_endpoint,
            dom_timeout_ms=config.dom_timeout_ms,
            auth_timeout_ms=config.auth_timeout_ms,
            screenshot_folder=config.screenshot_folder,
            run_id=config.run_id,
        )
        self.result_store = result_store or ResultStore(config.result_path)
        self.state_machine = StateMachine()
        self.retry_count = 0

    def _emit(
        self,
        category: str,
        message: str,
        *,
        details: dict[str, object] | None = None,
    ) -> None:
        if self.event_sink is None:
            return
        event: dict[str, object] = {
            "type": "event",
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "runId": self.config.run_id,
            "profileName": self.config.profile_name,
            "state": self.state_machine.current_state.value,
            "category": category,
            "message": message,
        }
        if details:
            event["details"] = _sanitize(details)
        self.event_sink(event)

    def _transition(self, state: RegistrationState, reason: str) -> None:
        self.state_machine.transition(state, reason)
        self._emit("state_transition", f"State changed to {state.value}.", details={"reason": reason})

    @staticmethod
    def _raise_for_detection(
        detection: StateDetection,
        *,
        expected: set[RegistrationState],
        operation: str,
    ) -> None:
        if detection.state in expected:
            return
        mapping = {
            RegistrationState.HUMAN_CHECKPOINT: "HUMAN_CHECKPOINT",
            RegistrationState.ACCOUNT_EXISTS: "ACCOUNT_EXISTS",
            RegistrationState.INVALID_INPUT: "INVALID_INPUT",
            RegistrationState.OTP_INVALID: "OTP_INVALID",
            RegistrationState.OTP_EXPIRED: "OTP_EXPIRED",
            RegistrationState.AUTH_FAILED: "AUTH_FAILED",
            RegistrationState.NETWORK_ERROR: "NETWORK_ERROR",
        }
        category = mapping.get(detection.state, "UNKNOWN_PAGE")
        state = detection.state if detection.state in mapping else RegistrationState.UNKNOWN_PAGE
        raise BrowserAutomationError(
            f"{operation} ended in {detection.state.value}: {detection.reason}",
            state=state,
            category=category,
        )

    async def _wait_for_otp(
        self,
        lease: EmailLease,
        not_before: datetime,
    ) -> str:
        self._transition(RegistrationState.WAITING_OTP, "browser_ready_for_email_otp")
        self._emit(
            "otp_wait_started",
            "Waiting for a new provider OTP.",
            details={
                "orderId": lease.order_id,
                "lastSeenOtpCount": lease.last_seen_otp_count,
                "email": _mask_email(lease.email),
            },
        )
        receipt = await self.provider.wait_for_new_otp(
            lease,
            timeout_seconds=self.config.otp_timeout_ms / 1000,
            not_before=not_before,
        )
        self._transition(RegistrationState.OTP_RECEIVED, "new_provider_otp_observed")
        self._emit(
            "otp_received",
            "A new OTP was matched to this registration run.",
            details={
                "orderId": receipt.order_id,
                "otpIndex": receipt.index,
                "receivedAt": receipt.received_at,
                "observedAt": receipt.observed_at,
            },
        )
        return receipt.code

    async def _submit_otp_with_recovery(
        self,
        lease: EmailLease,
        initial_code: str,
    ) -> StateDetection:
        code = initial_code
        for attempt in range(self.config.max_retries + 1):
            detection = await self.browser.submit_otp(code)
            code = ""
            self._transition(RegistrationState.OTP_SUBMITTED, "otp_form_submitted_once")
            if detection.state not in {
                RegistrationState.OTP_INVALID,
                RegistrationState.OTP_EXPIRED,
            }:
                self._raise_for_detection(
                    detection,
                    expected={
                        RegistrationState.PROFILE_PAGE,
                        RegistrationState.WAITING_AUTH,
                        RegistrationState.AUTHENTICATED,
                    },
                    operation="OTP submission",
                )
                return detection
            self._transition(detection.state, detection.reason)
            if attempt >= self.config.max_retries:
                raise BrowserAutomationError(
                    "OTP retries were exhausted without reusing a previous code.",
                    state=RegistrationState.FAILED,
                    category=detection.state.value,
                )
            self.retry_count += 1
            await self.provider.mark_existing_otps_seen(lease)
            resend_started_at = datetime.now(timezone.utc)
            resend_state = await self.browser.resend_otp()
            self._raise_for_detection(
                resend_state,
                expected={RegistrationState.WAITING_OTP},
                operation="OTP resend",
            )
            code = await self._wait_for_otp(lease, resend_started_at)
        raise BrowserAutomationError(
            "OTP recovery loop ended unexpectedly.",
            state=RegistrationState.FAILED,
            category="OTP_RECOVERY_FAILED",
        )

    async def _prepare_browser(self) -> None:
        connected = await self.browser.connect()
        self._transition(RegistrationState.BROWSER_READY, "playwright_connected_to_profile_cdp")
        self._emit(
            "browser_connected",
            "Playwright connected to one GoLogin BrowserContext.",
            details={"currentUrl": _safe_url(connected.url)},
        )

        signup = await self.browser.open_signup()
        self._raise_for_detection(
            signup,
            expected={RegistrationState.SIGNUP_PAGE},
            operation="Open signup",
        )
        self._transition(RegistrationState.SIGNUP_PAGE, signup.reason)

    async def _execute(self, lease: EmailLease) -> None:

        after_email = await self.browser.submit_email(lease.email)
        self._transition(RegistrationState.EMAIL_SUBMITTED, "email_form_submitted_once")
        self._raise_for_detection(
            after_email,
            expected={RegistrationState.PASSWORD_PAGE, RegistrationState.WAITING_OTP},
            operation="Email submission",
        )

        if after_email.state == RegistrationState.WAITING_OTP:
            self._transition(RegistrationState.WAITING_OTP, after_email.reason)
            await self.provider.mark_existing_otps_seen(lease)
            password_page = await self.browser.select_password_signup()
            self._raise_for_detection(
                password_page,
                expected={RegistrationState.PASSWORD_PAGE},
                operation="Select password signup",
            )
            self._transition(RegistrationState.PASSWORD_PAGE, password_page.reason)
        else:
            self._transition(RegistrationState.PASSWORD_PAGE, after_email.reason)

        await self.provider.mark_existing_otps_seen(lease)
        password_submitted_at = datetime.now(timezone.utc)
        after_password = await self.browser.submit_password(self.config.password)
        self._raise_for_detection(
            after_password,
            expected={RegistrationState.WAITING_OTP},
            operation="Password submission",
        )
        self._transition(RegistrationState.PASSWORD_SUBMITTED, "password_form_submitted_once")
        otp_code = await self._wait_for_otp(lease, password_submitted_at)

        after_otp = await self._submit_otp_with_recovery(lease, otp_code)
        if after_otp.state == RegistrationState.PROFILE_PAGE:
            self._transition(RegistrationState.PROFILE_PAGE, after_otp.reason)
            after_profile = await self.browser.submit_profile(
                self.config.full_name,
                self.config.birthdate,
            )
            self._transition(RegistrationState.PROFILE_SUBMITTED, "profile_form_submitted_once")
            self._raise_for_detection(
                after_profile,
                expected={RegistrationState.WAITING_AUTH, RegistrationState.AUTHENTICATED},
                operation="Profile submission",
            )
            if after_profile.state == RegistrationState.WAITING_AUTH:
                self._transition(RegistrationState.WAITING_AUTH, after_profile.reason)
        elif after_otp.state == RegistrationState.WAITING_AUTH:
            self._transition(RegistrationState.WAITING_AUTH, after_otp.reason)

        authenticated = await self.browser.wait_authenticated()
        self._raise_for_detection(
            authenticated,
            expected={RegistrationState.AUTHENTICATED},
            operation="Final authentication verification",
        )
        if self.state_machine.current_state != RegistrationState.AUTHENTICATED:
            self._transition(RegistrationState.AUTHENTICATED, authenticated.reason)
        self._transition(RegistrationState.SUCCESS, "authenticated_dom_confirmed")

    def _record_failure(self, state: RegistrationState, reason: str) -> None:
        target = state
        if target not in {
            RegistrationState.INVALID_INPUT,
            RegistrationState.ACCOUNT_EXISTS,
            RegistrationState.OTP_TIMEOUT,
            RegistrationState.NETWORK_ERROR,
            RegistrationState.UNKNOWN_PAGE,
            RegistrationState.AUTH_FAILED,
            RegistrationState.HUMAN_CHECKPOINT,
            RegistrationState.PROVIDER_ERROR,
            RegistrationState.FAILED,
        }:
            target = RegistrationState.FAILED
        try:
            self.state_machine.fail(target, reason)
        except StateTransitionError:
            if self.state_machine.current_state not in {
                RegistrationState.SUCCESS,
                RegistrationState.INVALID_INPUT,
                RegistrationState.ACCOUNT_EXISTS,
                RegistrationState.OTP_TIMEOUT,
                RegistrationState.NETWORK_ERROR,
                RegistrationState.UNKNOWN_PAGE,
                RegistrationState.AUTH_FAILED,
                RegistrationState.HUMAN_CHECKPOINT,
                RegistrationState.PROVIDER_ERROR,
                RegistrationState.FAILED,
            }:
                try:
                    self.state_machine.fail(RegistrationState.FAILED, reason)
                except StateTransitionError:
                    pass

    async def run(self) -> RegistrationResult:
        started_at = datetime.now(timezone.utc).isoformat()
        lease: EmailLease | None = None
        error_category: str | None = None
        message: str | None = None
        current_url: str | None = None
        screenshot_path: str | None = None
        diagnostic_path: str | None = None
        status = "failed"
        self._emit("registration_started", "Registration run started.")
        try:
            await self.provider.assert_service_supported(self.config.service_code)
            self._emit(
                "provider_service_verified",
                "Configured service code exists in GET /v1/services.",
                details={"serviceCode": self.config.service_code},
            )
            await self._prepare_browser()
            lease = await self.provider.create_email(
                service_code=self.config.service_code,
                run_id=self.config.run_id,
            )
            self._emit(
                "email_allocated",
                "Email provider allocated one address for this run.",
                details={
                    "orderId": lease.order_id,
                    "email": _mask_email(lease.email),
                    "status": lease.status,
                    "orderCreatedAt": lease.order_created_at,
                    "lastSeenOtpCount": lease.last_seen_otp_count,
                },
            )
            await self._execute(lease)
            status = "success"
            message = "Registration completed and authenticated DOM state was confirmed."
        except OtpTimeoutError as error:
            error_category = error.code
            message = str(error)
            self._record_failure(RegistrationState.OTP_TIMEOUT, error.code)
        except ProviderError as error:
            error_category = error.code
            message = str(error)
            self._record_failure(RegistrationState.PROVIDER_ERROR, error.code)
        except BrowserAutomationError as error:
            error_category = error.category
            message = str(error)
            self._record_failure(error.state, error.category)
        except ValueError as error:
            error_category = "INVALID_INPUT"
            message = str(error)
            self._record_failure(RegistrationState.INVALID_INPUT, error_category)
        except asyncio.CancelledError:
            error_category = "CANCELLED"
            message = "Registration run was cancelled."
            self._record_failure(RegistrationState.FAILED, error_category)
            raise
        except Exception as error:
            error_category = "UNEXPECTED_ERROR"
            message = str(error)[:500]
            self._record_failure(RegistrationState.FAILED, error_category)
        finally:
            if self.browser.page is not None:
                current_url = _safe_url(str(self.browser.page.url))
            if status != "success" and self.browser.page is not None:
                screenshot_path, diagnostic_path = await self.browser.capture_diagnostics(
                    self.state_machine.current_state,
                    error_category or "UNKNOWN_ERROR",
                )
                self._emit(
                    "diagnostics_captured",
                    "Failure diagnostics were captured with form values redacted.",
                    details={
                        "screenshotPath": screenshot_path,
                        "snapshotPath": diagnostic_path,
                        "currentUrl": current_url,
                    },
                )
            await self.browser.close()
            self.config.password = ""
            if status != "success" and lease is not None:
                try:
                    cancelled = await self.provider.cancel_if_unused(lease)
                    self._emit(
                        "provider_cleanup",
                        "Unused provider order cleanup was evaluated.",
                        details={"orderId": lease.order_id, "cancelled": cancelled},
                    )
                except ProviderError as cleanup_error:
                    self._emit(
                        "provider_cleanup_failed",
                        "Provider cleanup could not be confirmed.",
                        details={"errorCode": cleanup_error.code, "orderId": lease.order_id},
                    )

        result = RegistrationResult(
            run_id=self.config.run_id,
            profile_name=self.config.profile_name,
            status=status,
            state=self.state_machine.current_state,
            started_at=started_at,
            finished_at=datetime.now(timezone.utc).isoformat(),
            email=lease.email if lease else None,
            provider_order_id=lease.order_id if lease else None,
            error_category=error_category,
            message=message,
            current_url=current_url,
            screenshot_path=screenshot_path,
            diagnostic_path=diagnostic_path,
            retry_count=self.retry_count,
            history=list(self.state_machine.history),
        )
        try:
            self.result_store.save(result)
        except Exception as store_error:
            result.status = "partial" if status == "success" else "failed"
            result.error_category = result.error_category or "RESULT_STORE_FAILED"
            result.message = (
                f"{result.message or 'Registration finished.'} "
                f"Result persistence failed: {str(store_error)[:300]}"
            )
        self._emit(
            "registration_finished",
            "Registration run reached a terminal result.",
            details={
                "status": result.status,
                "terminalState": result.state.value,
                "errorCategory": result.error_category,
                "retryCount": result.retry_count,
            },
        )
        return result
