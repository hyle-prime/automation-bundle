from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from chatgpt_registration.manager import RegistrationManager
from chatgpt_registration.models import (
    EmailLease,
    OtpReceipt,
    RegistrationConfig,
    RegistrationState,
)
from chatgpt_registration.result_store import ResultStore
from chatgpt_registration.state_detector import StateDetection


def detection(state: RegistrationState, reason: str) -> StateDetection:
    return StateDetection(state, "https://example.test/path", reason)


class FakeProvider:
    def __init__(self) -> None:
        self.create_calls = 0
        self.mark_seen_calls = 0
        self.wait_calls = 0
        self.cancel_calls = 0

    async def assert_service_supported(self, service_code: str) -> dict[str, object]:
        return {"code": service_code}

    async def create_email(self, *, service_code: str, run_id: str) -> EmailLease:
        self.create_calls += 1
        return EmailLease(
            run_id=run_id,
            order_id="order-1",
            email="a@example.com",
            order_created_at=datetime.now(timezone.utc).isoformat(),
            status="waiting_code",
        )

    async def mark_existing_otps_seen(self, lease: EmailLease) -> int:
        self.mark_seen_calls += 1
        return lease.last_seen_otp_count

    async def wait_for_new_otp(
        self,
        lease: EmailLease,
        *,
        timeout_seconds: float,
        not_before: datetime | None = None,
    ) -> OtpReceipt:
        self.wait_calls += 1
        return OtpReceipt(
            run_id=lease.run_id,
            order_id=lease.order_id,
            index=self.wait_calls - 1,
            code="654321",
            received_at=datetime.now(timezone.utc).isoformat(),
        )

    async def cancel_if_unused(self, lease: EmailLease) -> bool:
        self.cancel_calls += 1
        return True


class FakeBrowser:
    def __init__(
        self,
        password_result: RegistrationState = RegistrationState.WAITING_OTP,
        signup_result: RegistrationState = RegistrationState.SIGNUP_PAGE,
    ) -> None:
        self.password_result = password_result
        self.signup_result = signup_result
        self.calls: list[str] = []
        self.page = None

    async def connect(self) -> StateDetection:
        self.calls.append("connect")
        return detection(RegistrationState.UNKNOWN_PAGE, "blank_profile_tab")

    async def open_signup(self) -> StateDetection:
        self.calls.append("open_signup")
        return detection(self.signup_result, "signup")

    async def submit_email(self, email: str) -> StateDetection:
        self.calls.append("submit_email")
        return detection(RegistrationState.WAITING_OTP, "otp_default")

    async def select_password_signup(self) -> StateDetection:
        self.calls.append("select_password_signup")
        return detection(RegistrationState.PASSWORD_PAGE, "password_branch")

    async def submit_password(self, password: str) -> StateDetection:
        self.calls.append("submit_password")
        return detection(self.password_result, "after_password")

    async def submit_otp(self, otp: str) -> StateDetection:
        self.calls.append("submit_otp")
        return detection(RegistrationState.PROFILE_PAGE, "profile")

    async def resend_otp(self) -> StateDetection:
        self.calls.append("resend_otp")
        return detection(RegistrationState.WAITING_OTP, "resent")

    async def submit_profile(self, full_name: str, birthdate: str) -> StateDetection:
        self.calls.append("submit_profile")
        return detection(RegistrationState.AUTHENTICATED, "authenticated")

    async def wait_authenticated(self) -> StateDetection:
        self.calls.append("wait_authenticated")
        return detection(RegistrationState.AUTHENTICATED, "authenticated")

    async def capture_diagnostics(
        self,
        state: RegistrationState,
        category: str,
    ) -> tuple[str | None, str | None]:
        self.calls.append("capture_diagnostics")
        return None, None

    async def close(self) -> None:
        self.calls.append("close")


class RegistrationManagerTests(unittest.IsolatedAsyncioTestCase):
    def config(self, directory: str) -> RegistrationConfig:
        return RegistrationConfig(
            run_id="run-1",
            cdp_endpoint="http://127.0.0.1:45000",
            profile_name="registration-profile-1",
            password="Strong-password-123",
            full_name="Example User",
            birthdate="1990-01-02",
            service_code="openai",
            result_path=str(Path(directory) / "results.json"),
            screenshot_folder=str(Path(directory) / "screenshots"),
        )

    async def test_happy_path_submits_each_state_changing_form_once(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = self.config(directory)
            provider = FakeProvider()
            browser = FakeBrowser()
            events: list[dict[str, object]] = []
            manager = RegistrationManager(
                config,
                provider=provider,
                browser=browser,
                result_store=ResultStore(config.result_path),
                event_sink=events.append,
            )
            result = await manager.run()
            self.assertEqual(result.status, "success")
            self.assertEqual(result.state, RegistrationState.SUCCESS)
            self.assertEqual(browser.calls.count("submit_email"), 1)
            self.assertEqual(browser.calls.count("submit_password"), 1)
            self.assertEqual(browser.calls.count("submit_otp"), 1)
            self.assertEqual(browser.calls.count("submit_profile"), 1)
            self.assertEqual(provider.wait_calls, 1)
            self.assertEqual(provider.create_calls, 1)
            self.assertEqual(provider.cancel_calls, 0)
            self.assertEqual(config.password, "")
            serialized_events = json.dumps(events)
            self.assertNotIn("Strong-password-123", serialized_events)
            self.assertNotIn("654321", serialized_events)
            self.assertIn("a***@example.com", serialized_events)

    async def test_ambiguous_password_response_is_not_blindly_resubmitted(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = self.config(directory)
            provider = FakeProvider()
            browser = FakeBrowser(password_result=RegistrationState.UNKNOWN_PAGE)
            manager = RegistrationManager(
                config,
                provider=provider,
                browser=browser,
                result_store=ResultStore(config.result_path),
            )
            result = await manager.run()
            self.assertEqual(result.status, "failed")
            self.assertEqual(result.error_category, "UNKNOWN_PAGE")
            self.assertEqual(browser.calls.count("submit_password"), 1)
            self.assertEqual(browser.calls.count("submit_otp"), 0)
            self.assertEqual(provider.cancel_calls, 1)

    async def test_email_order_is_not_created_before_browser_signup_is_ready(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            config = self.config(directory)
            provider = FakeProvider()
            browser = FakeBrowser(signup_result=RegistrationState.HUMAN_CHECKPOINT)
            manager = RegistrationManager(
                config,
                provider=provider,
                browser=browser,
                result_store=ResultStore(config.result_path),
            )
            result = await manager.run()
            self.assertEqual(result.status, "failed")
            self.assertEqual(result.state, RegistrationState.HUMAN_CHECKPOINT)
            self.assertEqual(provider.create_calls, 0)
            self.assertEqual(provider.cancel_calls, 0)
