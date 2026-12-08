from __future__ import annotations

import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

from chatgpt_registration import cli
from chatgpt_registration.email_provider import ProviderError


class TerminalProvider:
    async def wait_for_new_otp(self, lease, *, timeout_seconds, not_before, progress_sink):
        lease.status = "cancelled"
        progress_sink(
            {
                "phase": "waiting_otp",
                "providerStatus": "waiting_code",
                "observedOtpCount": 0,
                "lastSuccessfulPollAt": "2026-09-06T00:00:00+00:00",
                "nextPollInMs": 3000,
            }
        )
        error = ProviderError(
            "Order is no longer active.",
            code="PROVIDER_ORDER_TERMINAL",
            retryable=False,
            status_code=200,
        )
        error.last_successful_poll_at = "2026-09-06T00:00:01+00:00"
        error.poll_elapsed_ms = 1250
        raise error


class EmailWaitCliJsonLinesTests(unittest.TestCase):
    def test_service_summary_keeps_current_otpgmail_stock(self) -> None:
        summary = cli._service_summary({
            "code": "dr", "name": "OpenAI ChatGPT", "stock": 0, "offers": []
        })
        self.assertEqual(summary["code"], "dr")
        self.assertEqual(summary["stock"], 0)
        self.assertIsNone(summary["status"])

    def test_terminal_error_returns_progress_and_latest_lease_checkpoint(self) -> None:
        request = {
            "mode": "email-wait",
            "profileName": "TH-fixture",
            "timeoutSeconds": 60,
            "lease": {
                "runId": "run-fixture",
                "orderId": "order-fixture",
                "email": "fixture@example.invalid",
                "orderCreatedAt": "2026-09-06T00:00:00+00:00",
                "status": "waiting_code",
                "lastSeenOtpCount": 0,
                "usedOtpIndexes": [],
            },
        }
        output = io.StringIO()
        with (
            patch.object(cli, "_read_request", return_value=request),
            patch.object(cli, "OtpGmailProvider", return_value=TerminalProvider()),
            redirect_stdout(output),
        ):
            exit_code = cli.main()

        messages = [json.loads(line) for line in output.getvalue().splitlines() if line]
        self.assertEqual(exit_code, 2)
        self.assertEqual(messages[0]["type"], "event")
        self.assertEqual(messages[0]["profileName"], "TH-fixture")
        self.assertEqual(messages[1]["type"], "error")
        self.assertEqual(messages[1]["category"], "PROVIDER_ORDER_TERMINAL")
        self.assertEqual(messages[1]["lease"]["orderId"], "order-fixture")
        self.assertEqual(messages[1]["lease"]["status"], "cancelled")
        self.assertEqual(messages[1]["lastSuccessfulPollAt"], "2026-09-06T00:00:01+00:00")
        self.assertEqual(messages[1]["pollElapsedMs"], 1250)
        self.assertNotIn("code", messages[1]["lease"])


if __name__ == "__main__":
    unittest.main()
